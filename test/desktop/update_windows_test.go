//go:build windows

package main

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/richardwilkes/unison"
)

const testBuild = "20261227.120000.001"

func signUpdate(t *testing.T, key *rsa.PrivateKey, image []byte, build string) desktopRelease {
	t.Helper()
	r := desktopRelease{Profile: "fixture", Build: build, Size: int64(len(image)), SHA256: fmt.Sprintf("%x", sha256.Sum256(image))}
	hash := sha256.Sum256([]byte(fmt.Sprintf("%s\n%s\n%d\n%s", r.Profile, r.Build, r.Size, r.SHA256)))
	signature, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, hash[:])
	if err != nil {
		t.Fatal(err)
	}
	r.Signature = base64.StdEncoding.EncodeToString(signature)
	return r
}

func TestDownloadRequiresCompleteSignedNewerBuild(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 3072)
	if err != nil {
		t.Fatal(err)
	}
	oldKey, oldBuild, oldDir := desktopUpdateKey, desktopBuild, desktopStateDirectory
	defer func() { desktopUpdateKey, desktopBuild, desktopStateDirectory = oldKey, oldBuild, oldDir }()
	desktopUpdateKey, desktopBuild, desktopStateDirectory = base64.StdEncoding.EncodeToString(key.N.Bytes()), testBuild, "codexch_fixture"
	image := []byte("test payload")
	release := signUpdate(t, key, image, "20261227.120000.002")
	for _, failure := range []string{"profile", "older", "signature", "wrong digest", "short", "oversized", "redirect"} {
		t.Run(failure, func(t *testing.T) {
			manifest, data := release, image
			switch failure {
			case "profile":
				manifest.Profile = "other"
			case "older":
				manifest.Build = "20261226.120000.002"
			case "signature":
				manifest.Signature = base64.StdEncoding.EncodeToString(make([]byte, 384))
			case "wrong digest":
				data = []byte("bad! payload")
			case "short":
				data = image[:3]
			case "oversized":
				data = append(image, 0)
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if req.URL.Path == "/api/desktop/update" {
					_ = json.NewEncoder(w).Encode(manifest)
					return
				}
				if failure == "redirect" {
					http.Redirect(w, req, "/bad", 302)
					return
				}
				_, _ = w.Write(data)
			}))
			defer server.Close()
			client, err := newWebClient(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			dir := t.TempDir()
			if stage, err := client.downloadUpdate(context.Background(), dir, ""); err == nil || stage != "" {
				t.Fatal("invalid update accepted")
			}
			if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
				t.Fatal("incomplete download left visible files")
			}
		})
	}
}

// Test subprocesses use the same updater, Windows handles and readiness
// handshake as the application. The only target is a copy of this test binary.
func TestMain(m *testing.M) {
	root := os.Getenv("CODEXCH_UPDATE_TEST_HOME")
	if root != "" {
		desktopUpdateKey = os.Getenv("CODEXCH_UPDATE_TEST_PUBLIC")
		desktopBuild, desktopStateDirectory = testBuild, "codexch_fixture"
		for _, arg := range os.Args[1:] {
			if strings.HasPrefix(arg, "-apply-update=") {
				main()
				return
			}
			if strings.HasPrefix(arg, "-update-ready=") {
				args := flag.NewFlagSet("restart", flag.ExitOnError)
				ready := args.Uint64("update-ready", 0, "")
				helper := args.Uint64("update-helper", 0, "")
				address := args.String("url", "", "")
				_ = args.Parse(os.Args[1:])
				if *address != os.Getenv("CODEXCH_UPDATE_TEST_URL") {
					os.Exit(1)
				}
				confirmDesktopStartup(*ready, *helper)
				for i := 0; i < 150; i++ {
					stages, _ := filepath.Glob(filepath.Join(root, ".codexch_fixture", updateFolderPrefix+"*"))
					if len(stages) == 0 {
						_ = os.WriteFile(filepath.Join(root, "restarted"), []byte("ok"), 0600)
						return
					}
					time.Sleep(20 * time.Millisecond)
				}
				os.Exit(1)
			}
		}
	}
	os.Exit(m.Run())
}

func TestDesktopUpdateProcesses(t *testing.T) {
	if os.Getenv("CODEXCH_UPDATE_TEST_HOME") != "" {
		runUpdateClient(t)
		return
	}
	key, err := rsa.GenerateKey(rand.Reader, 3072)
	if err != nil {
		t.Fatal(err)
	}
	source, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(source)
	if err != nil {
		t.Fatal(err)
	}
	for _, trigger := range []string{"click", "close", "idle", "rollback", "fail-click-close", "fail-close", "later-build", "close-during-refresh"} {
		t.Run(trigger, func(t *testing.T) {
			root := t.TempDir()
			target := filepath.Join(t.TempDir(), "CodexCH.exe")
			if err = os.WriteFile(target, original, 0700); err != nil {
				t.Fatal(err)
			}
			image := append(bytes.Clone(original), []byte("updated test image")...)
			if trigger == "rollback" {
				image = []byte("invalid executable fixture")
			}
			release := signUpdate(t, key, image, "20261227.120000.002")
			var laterImage []byte
			var laterRelease desktopRelease
			if trigger == "later-build" || trigger == "close-during-refresh" {
				laterImage = append(bytes.Clone(original), []byte("latest test image")...)
				laterRelease = signUpdate(t, key, laterImage, "20261227.120000.003")
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				current, content := release, image
				if _, err := os.Stat(filepath.Join(root, "later-build")); err == nil {
					current, content = laterRelease, laterImage
				}
				switch req.URL.Path {
				case "/api/desktop/update":
					_ = json.NewEncoder(w).Encode(current)
				case "/api/desktop/download":
					if req.URL.Query().Get("sha256") != current.SHA256 {
						w.WriteHeader(409)
						return
					}
					if trigger == "close-during-refresh" && current == laterRelease {
						w.Header().Set("Content-Length", fmt.Sprint(current.Size))
						w.WriteHeader(http.StatusOK)
						w.(http.Flusher).Flush()
						select {
						case <-req.Context().Done():
						case <-time.After(10 * time.Second):
						}
						return
					}
					_, _ = w.Write(content)
				case "/api/me":
					_ = json.NewEncoder(w).Encode(map[string]any{"csrf": "test", "account": customer{ID: 1, Username: "fixture"}})
				default:
					http.NotFound(w, req)
				}
			}))
			defer server.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, target, "-test.run=^TestDesktopUpdateProcesses$")
			cmd.Env = append(os.Environ(), "USERPROFILE="+root, "CODEXCH_UPDATE_TEST_HOME="+root,
				"CODEXCH_UPDATE_TEST_PUBLIC="+base64.StdEncoding.EncodeToString(key.N.Bytes()),
				"CODEXCH_UPDATE_TEST_URL="+server.URL, "CODEXCH_UPDATE_TRIGGER="+trigger)
			if output, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("client: %v %s", err, output)
			}
			if strings.HasPrefix(trigger, "fail-") {
				actual, err := os.ReadFile(target)
				stages, _ := filepath.Glob(filepath.Join(root, ".codexch_fixture", updateFolderPrefix+"*"))
				if err != nil || !bytes.Equal(actual, original) || len(stages) != 0 {
					t.Fatal("failed update did not close cleanly with the original EXE")
				}
				return
			}
			for i := 0; i < 300; i++ {
				if _, err := os.Stat(filepath.Join(root, "restarted")); err == nil {
					actual, err := os.ReadFile(target)
					expected := image
					if trigger == "later-build" {
						expected = laterImage
					}
					if trigger == "rollback" {
						expected = original
						dir := filepath.Join(root, ".codexch_fixture")
						failed, err := os.ReadFile(filepath.Join(dir, failedUpdateFile))
						if err != nil || string(failed) != release.SHA256 {
							t.Fatal("rollback did not remember the failed build")
						}
						oldKey, oldBuild, oldDir := desktopUpdateKey, desktopBuild, desktopStateDirectory
						desktopUpdateKey, desktopBuild, desktopStateDirectory = base64.StdEncoding.EncodeToString(key.N.Bytes()), testBuild, "codexch_fixture"
						t.Cleanup(func() { desktopUpdateKey, desktopBuild, desktopStateDirectory = oldKey, oldBuild, oldDir })
						client, err := newWebClient(server.URL)
						if err != nil {
							t.Fatal(err)
						}
						stage, err := client.downloadUpdate(ctx, dir, "")
						if err != nil || stage != "" {
							t.Fatalf("failed build was offered again: %q %v", stage, err)
						}
					}
					if err != nil || !bytes.Equal(actual, expected) {
						t.Fatal("wrong installed executable")
					}
					return
				}
				time.Sleep(25 * time.Millisecond)
			}
			t.Fatal("new client did not acknowledge startup and clean up its updater")
		})
	}
}

func runUpdateClient(t *testing.T) {
	configureRendering()
	address := os.Getenv("CODEXCH_UPDATE_TEST_URL")
	dir, err := desktopDataPath()
	if err != nil {
		t.Fatal(err)
	}
	if err = writeProtected(endpointSessionFile(dir, address), []storedSession{{Origin: address, Cookie: "fixture"}}); err != nil {
		t.Fatal(err)
	}
	var ui *desktopUI
	screen, err := unison.StartHeadless(unison.HeadlessConfig{Width: 1440, Height: 900}, unison.StartupFinishedCallback(func() {
		ui, err = startUI(address)
		if err == nil {
			ui.window.Show()
		}
	}))
	if err != nil {
		t.Fatal(err)
	}
	defer screen.Stop()
	var prompt *unison.Button
	for i := 0; i < 300 && prompt == nil; i++ {
		screen.Do(func() {
			if ui != nil && ui.update.stage != "" && ui.update.prompt.Parent() != nil {
				prompt = ui.update.prompt
				if prompt.Text.String() != "检测到更新！" {
					t.Error("update prompt missing")
				}
			}
		})
		time.Sleep(20 * time.Millisecond)
	}
	if prompt == nil {
		t.Fatal("download did not complete")
	}
	trigger := os.Getenv("CODEXCH_UPDATE_TRIGGER")
	if strings.HasPrefix(trigger, "fail-") {
		// The downloaded package disappears after validation, before the helper
		// can open it. The old process must remain usable until it is closed.
		var stage string
		closed := make(chan struct{})
		screen.Do(func() {
			stage = ui.update.stage
			previous := ui.window.WillCloseCallback
			ui.window.WillCloseCallback = func() { previous(); close(closed) }
		})
		if err := os.Remove(filepath.Join(stage, updateExe)); err != nil {
			t.Fatal(err)
		}
		if trigger == "fail-close" {
			screen.Do(func() { ui.window.AttemptClose() })
		} else {
			clickDesktopButton(t, screen, prompt)
		}
		for i := 0; i < 250; i++ {
			if trigger == "fail-click-close" {
				screen.Do(func() {
					if ui.window.IsValid() && ui.update.failed {
						ui.window.AttemptClose()
					}
				})
			}
			select {
			case <-closed:
				return
			case <-time.After(20 * time.Millisecond):
			}
		}
		t.Fatal("client could not close after the helper failed")
	}
	switch trigger {
	case "click", "rollback":
		clickDesktopButton(t, screen, prompt)
	case "later-build", "close-during-refresh":
		if err := os.WriteFile(filepath.Join(os.Getenv("CODEXCH_UPDATE_TEST_HOME"), "later-build"), nil, 0600); err != nil {
			t.Fatal(err)
		}
		var previous, next string
		screen.Do(func() {
			previous = ui.update.stage
			ui.checkForUpdate(ui.update.nextCheck)
		})
		if trigger == "close-during-refresh" {
			var downloading bool
			for i := 0; i < 250; i++ {
				stages, _ := filepath.Glob(filepath.Join(dir, updateFolderPrefix+"*", updateExe))
				if len(stages) == 2 {
					downloading = true
					break
				}
				time.Sleep(20 * time.Millisecond)
			}
			if !downloading {
				t.Fatal("the newer release did not start downloading")
			}
			screen.Do(func() { ui.window.AttemptClose() })
			break
		}
		for i := 0; i < 250; i++ {
			screen.Do(func() { next = ui.update.stage })
			if next != "" && next != previous {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		if next == "" || next == previous {
			t.Fatal("newer release did not replace the pending package")
		}
		if _, err := os.Stat(previous); !os.IsNotExist(err) {
			t.Fatalf("previous update directory was not removed: %v", err)
		}
		clickDesktopButton(t, screen, prompt)
	case "close":
		screen.Do(func() { ui.window.AttemptClose() })
	case "idle":
		screen.Do(func() {
			now := time.Now()
			ui.update.lastInput = now.Add(-updateIdleTime)
			ui.update.readyAt = now
			ui.checkForUpdate(now)
			if ui.update.installing {
				t.Error("installed before five minutes had elapsed")
			}
			ui.checkForUpdate(now.Add(time.Second))
			if ui.update.installing {
				t.Error("idle installation hid the freshly displayed update prompt")
			}
			ui.checkForUpdate(now.Add(updatePromptGrace))
		})
	}
	for i := 0; i < 250; i++ {
		var failed bool
		screen.Do(func() { failed = !ui.update.installing && !ui.update.installRequested })
		if failed {
			t.Fatal("updater did not start or rejected the update")
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("original process did not exit")
}
