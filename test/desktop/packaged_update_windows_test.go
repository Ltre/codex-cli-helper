//go:build windows

package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"sync/atomic"
	"testing"
	"time"
)

// Opt in with two successive build.ps1 outputs of the same isolated profile.
func TestPackagedDesktopUpdate(t *testing.T) {
	old, next := os.Getenv("CODEXCH_TEST_OLD_EXE"), os.Getenv("CODEXCH_TEST_NEW_EXE")
	if old == "" || next == "" {
		t.Skip("complete Windows EXE builds not supplied")
	}
	t.Run("downloaded", func(t *testing.T) { testPackagedDesktopUpdate(t, old, next, false) })
	t.Run("publisher replaces running output", func(t *testing.T) { testPackagedDesktopUpdate(t, old, next, true) })
}

func testPackagedDesktopUpdate(t *testing.T, old, next string, publisher bool) {
	readRelease := func(exe string) desktopRelease {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(filepath.Dir(exe), updateManifestFile))
		if err != nil {
			t.Fatal(err)
		}
		var release desktopRelease
		if err := json.Unmarshal(data, &release); err != nil {
			t.Fatal(err)
		}
		return release
	}
	before, after := readRelease(old), readRelease(next)
	if before.Profile != "UPDATE_TEST" || before.Profile != after.Profile || before.Build >= after.Build {
		t.Fatal("need two ordered releases of the UPDATE_TEST profile")
	}
	install, err := os.MkdirTemp(filepath.Dir(old), "installed-")
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(install, "CodexCH.exe")
	t.Cleanup(func() { _ = os.Remove(install) })
	t.Cleanup(func() { _ = os.Remove(target) })
	if err := copyDesktopFile(old, target); err != nil {
		t.Fatal(err)
	}
	var identityReads atomic.Int32
	releaseReady := make(chan struct{})
	if !publisher {
		close(releaseReady)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if cookie, err := r.Cookie("session"); err != nil || cookie.Value != "update-fixture" {
			http.Error(w, "login required", 401)
			return
		}
		switch r.URL.Path {
		case "/api/me":
			identityReads.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"csrf": "fixture", "account": customer{ID: 1, Username: "fixture"}})
		case "/api/desktop/update":
			select {
			case <-r.Context().Done():
			case <-releaseReady:
				_ = json.NewEncoder(w).Encode(after)
			}
		case "/api/desktop/download":
			if r.URL.Query().Get("sha256") != after.SHA256 {
				w.WriteHeader(409)
				return
			}
			http.ServeFile(w, r, next)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	home := t.TempDir()
	profile := filepath.Join(home, ".codexch_"+before.Profile)
	if err := writeProtected(endpointSessionFile(profile, server.URL), []storedSession{{Origin: server.URL, Cookie: "update-fixture"}}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Second)
	defer cancel()
	client := updateCommand(target, server.URL)
	client.Env = append(os.Environ(), "USERPROFILE="+home)
	if err := client.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Process.Kill() })
	exited := make(chan error, 1)
	go func() { exited <- client.Wait() }()
	defer func() { _, _ = desktopTestWindow(context.Background(), target, 0, "close", "") }()
	wait := func(label string, ready func() bool) {
		t.Helper()
		for !ready() {
			select {
			case <-ctx.Done():
				t.Fatal("did not observe " + label)
			case <-time.After(100 * time.Millisecond):
			}
		}
	}
	if publisher {
		defer func() {
			select {
			case <-releaseReady:
			default:
				close(releaseReady)
			}
		}()
		wait("running original executable", func() bool { return identityReads.Load() > 0 })
		replacement := filepath.Join(install, "build.exe")
		t.Cleanup(func() { _ = os.Remove(replacement) })
		if err := copyDesktopFile(next, replacement); err != nil {
			t.Fatal(err)
		}
		replace := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
			"$ErrorActionPreference='Stop'; [IO.File]::Replace($env:CODEXCH_TEST_BUILD_FILE, $env:CODEXCH_TEST_PUBLISH_OUTPUT, [NullString]::Value)")
		replace.Env = append(os.Environ(), "CODEXCH_TEST_BUILD_FILE="+replacement, "CODEXCH_TEST_PUBLISH_OUTPUT="+target)
		if output, err := replace.CombinedOutput(); err != nil {
			t.Fatalf("republish the running executable: %v %s", err, output)
		}
		retired, _ := filepath.Glob(target + "~RF*.TMP")
		if len(retired) != 1 {
			t.Fatalf("Windows did not leave one mapped original: %v", retired)
		}
		originalHash, err := desktopFileHash(old)
		if err != nil {
			t.Fatal(err)
		}
		mappedHash, err := desktopFileHash(retired[0])
		if err != nil || !slices.Equal(mappedHash, originalHash) {
			t.Fatalf("temporary file is not the original mapped build: %v", err)
		}
		close(releaseReady)
	}
	wait("verified update", func() bool {
		matches, _ := filepath.Glob(filepath.Join(profile, updateFolderPrefix+"*", updateManifestFile))
		if len(matches) != 1 {
			return false
		}
		info, err := os.Stat(filepath.Join(filepath.Dir(matches[0]), updateExe))
		return err == nil && info.Size() == after.Size
	})
	if message, err := desktopTestWindow(ctx, target, client.Process.Pid, "help", before.Build); err != nil {
		t.Fatalf("original EXE build dialog: %v %s", err, message)
	}
	if message, err := desktopTestWindow(ctx, target, client.Process.Pid, "update", ""); err != nil {
		t.Fatalf("update button: %v %s", err, message)
	}
	select {
	case err := <-exited:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("original EXE did not exit")
	}
	updatedDigest, err := desktopFileHash(next)
	if err != nil {
		t.Fatal(err)
	}
	wait("replacement, new session restore and updater exit", func() bool {
		stages, _ := filepath.Glob(filepath.Join(profile, updateFolderPrefix+"*"))
		hash, _ := desktopFileHash(target)
		return identityReads.Load() >= 2 && len(stages) == 0 && slices.Equal(hash, updatedDigest)
	})
	if message, err := desktopTestWindow(ctx, target, 0, "help", after.Build); err != nil {
		t.Fatalf("restarted EXE build dialog: %v %s", err, message)
	}
	t.Logf("installed CodexCH.exe %s -> %s, EXE volume %s, profile volume %s",
		before.Build, after.Build, filepath.VolumeName(target), filepath.VolumeName(home))
}

func desktopTestWindow(ctx context.Context, target string, pid int, action, build string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 14*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-Command", `
$ErrorActionPreference = 'Stop'
$exe = $env:CODEXCH_TEST_EXE
$processes = @(Get-Process -Name CodexCH -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe })
if ($env:CODEXCH_TEST_PID -ne '0') { $processes = @($processes | Where-Object Id -EQ ([int]$env:CODEXCH_TEST_PID)) }
if ($env:CODEXCH_TEST_ACTION -eq 'close') {
    foreach ($process in $processes) {
        if (!$process.CloseMainWindow() -or !$process.WaitForExit(3000)) { $process.Kill(); $process.WaitForExit(3000) }
    }
    exit
}
if ($processes.Count -ne 1 -or !$processes[0].MainWindowHandle) { throw 'Test EXE window is missing' }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$window = [Windows.Automation.AutomationElement]::FromHandle($processes[0].MainWindowHandle)
function Find-Control([string]$label) {
    $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $label)
    for ($i = 0; $i -lt 30; $i++) {
        $element = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
        if ($element) { return $element }
        Start-Sleep -Milliseconds 100
    }
    throw ('Missing control: ' + $label)
}
function Invoke-Control([string]$label) {
    (Find-Control $label).GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
}
if ($env:CODEXCH_TEST_ACTION -eq 'help') {
    Invoke-Control '帮助'
    $null = Find-Control ('编译版本号 ' + $env:CODEXCH_TEST_BUILD)
    Invoke-Control '关闭'
} else { Invoke-Control '检测到更新！' }
`)
	cmd.Env = append(os.Environ(), "CODEXCH_TEST_EXE="+target, "CODEXCH_TEST_PID="+strconv.Itoa(pid),
		"CODEXCH_TEST_ACTION="+action, "CODEXCH_TEST_BUILD="+build)
	return cmd.CombinedOutput()
}
