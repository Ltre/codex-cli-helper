//go:build windows

package main

import (
	"context"
	"fmt"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/toolbox/v2/uti"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/drag"
	"github.com/richardwilkes/unison/enums/mod"
)

func TestLogoutBeforeSavedAccountsFinishRestoring(t *testing.T) {
	server := fakeDesktopAPI(t)
	defer server.Close()
	alice, err := loginWeb(context.Background(), server.URL, "alice", "fixture")
	if err != nil {
		t.Fatal(err)
	}
	bob, err := loginWeb(context.Background(), server.URL, "bob", "fixture")
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	legacy, endpoint := filepath.Join(root, "sessions.dat"), filepath.Join(root, "endpoint.dat")
	if err := saveSessions(legacy, []*webClient{alice, bob}); err != nil {
		t.Fatal(err)
	}
	if err := removeSavedSession(endpoint, legacy, alice); err != nil {
		t.Fatal(err)
	}
	var remaining []string
	if !readSessions(endpoint, server.URL, func(client *webClient) { remaining = append(remaining, client.account.Username) }) || len(remaining) != 1 || remaining[0] != "bob" {
		t.Fatalf("pending account should still restore after restarting: %v", remaining)
	}
	if err := removeSavedSession(endpoint, legacy, bob); err != nil {
		t.Fatal(err)
	}
	if !readSessions(endpoint, server.URL, func(*webClient) { t.Error("legacy fallback resurrected a logged-out session") }) {
		t.Fatal("the empty endpoint session store should still be readable")
	}
}

func clickDesktopButton(t *testing.T, screen *unison.HeadlessScreen, button *unison.Button) {
	t.Helper()
	screen.Sync()
	var point geom.Point
	screen.Do(func() {
		bounds := button.RectToRoot(button.ContentRect(false))
		origin := button.Window().ContentRect()
		point = geom.NewPoint(origin.X+bounds.X+bounds.Width/2, origin.Y+bounds.Y+bounds.Height/2)
	})
	screen.Click(point)
	screen.Sync()
}

func TestDesktopRestoresSelectedEnvironmentAndLocalDirectory(t *testing.T) {
	configureRendering()
	if url := os.Getenv("DESKTOP_RESTART_FIXTURE"); url != "" {
		desktopStateDirectory = os.Getenv("DESKTOP_RESTART_STATE")
		checkRestartedUI(t, url, os.Getenv("DESKTOP_RESTART_DIRECTORY"))
		return
	}
	t.Setenv("APPDATA", t.TempDir())
	t.Setenv("USERPROFILE", t.TempDir())
	server := fakeDesktopAPI(t, true)
	defer server.Close()
	var clients []*webClient
	for _, name := range []string{"alice", "bob"} {
		client, err := loginWeb(context.Background(), server.URL, name, "fixture")
		if err != nil {
			t.Fatal(err)
		}
		clients = append(clients, client)
	}
	root := t.TempDir()
	old := desktopStateDirectory
	desktopStateDirectory = "codexch_" + filepath.Base(root)
	defer func() { desktopStateDirectory = old }()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	data := filepath.Join(os.Getenv("USERPROFILE"), "."+desktopStateDirectory)
	if err := saveSessions(endpointSessionFile(data, server.URL), clients); err != nil {
		t.Fatal(err)
	}
	var ui *desktopUI
	var startup error
	start := func() {
		ui, startup = startUI(server.URL)
		if startup == nil {
			ui.window.Show()
		}
	}
	screen, err := unison.StartHeadless(unison.HeadlessConfig{Width: 1440, Height: 900}, unison.StartupFinishedCallback(start))
	if err != nil {
		t.Fatal(err)
	}
	defer screen.Stop()
	wait := func(label string, ready func() bool) {
		t.Helper()
		for i := 0; i < 160; i++ {
			var done bool
			screen.Do(func() {
				done = startup == nil && !ui.checking && ui.current != nil && ready()
			})
			if done {
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatalf("did not restore %s: %v", label, startup)
	}
	wait("two accounts", func() bool { return len(ui.accounts) == 2 && ui.local.loaded })
	closeControl := func() *unison.Button {
		t.Helper()
		var button *unison.Button
		screen.Sync()
		screen.Do(func() {
			header := ui.header
			if ui.loginHeader.Parent() != nil {
				header = ui.loginHeader
			}
			children := header.Children()
			controls := children[len(children)-1].Children()
			button = controls[len(controls)-1].Self.(*unison.Button)
			rect := button.RectToRoot(button.ContentRect(false))
			if !button.Enabled() || rect.Width <= 0 || rect.Height <= 0 || rect.X < 0 ||
				rect.Right() > ui.window.ContentRect().Width || rect.Bottom() > header.FrameRect().Bottom() {
				t.Errorf("close button clipped in native title bar: %v", rect)
			}
		})
		return button
	}
	closeControl()
	screen.Do(func() { ui.signingIn = true; ui.display() })
	closeControl()
	screen.Do(func() { ui.signingIn = false; ui.display() })
	var help *unison.Button
	screen.Do(func() { help = ui.accountBar.Children()[2].Self.(*unison.Button) })
	clickDesktopButton(t, screen, help)
	screen.Do(func() {
		if ui.dialog == nil {
			t.Error("title bar help did not open")
		} else {
			found := false
			for _, child := range ui.dialog.Children() {
				if caption, ok := child.Self.(*unison.Label); ok && caption.Text.String() == "编译版本号 "+desktopBuild {
					found = true
				}
			}
			if !found {
				t.Error("help dialog did not show the build number")
			}
			ui.closeDialog()
		}
		if ui.dataDir != data || ui.config != endpointSessionFile(data, server.URL) {
			t.Error("unexpected profile data directory")
		}
	})
	selectAccount := func(name string) {
		var control, option *unison.Button
		screen.Do(func() { control = ui.accountToggle })
		clickDesktopButton(t, screen, control)
		screen.Do(func() {
			for i, account := range ui.accounts {
				if account.client.account.Username == name && ui.accountPopup != nil {
					option = ui.accountPopup.Children()[i].Self.(*unison.Button)
					break
				}
			}
		})
		if option == nil {
			t.Fatal("account menu did not open")
		}
		clickDesktopButton(t, screen, option)
		wait(name, func() bool { return ui.current.client.account.Username == name })
		closeControl()
	}
	selectEnv := func(index int) {
		var control, option *unison.Button
		screen.Do(func() {
			control = ui.environmentToggle
			envBounds := control.RectToRoot(control.ContentRect(false))
			userBounds := ui.accountToggle.RectToRoot(ui.accountToggle.ContentRect(false))
			if ui.titleSelectors.Parent() != ui.accountBar || userBounds.X-envBounds.Right() != titleAccountGap {
				t.Errorf("environment selector is not next to the account in the title bar: %v vs %v", envBounds, userBounds)
			}
		})
		clickDesktopButton(t, screen, control)
		screen.Do(func() {
			if ui.accountPopup != nil {
				option = ui.accountPopup.Children()[index].Self.(*unison.Button)
			}
		})
		if option == nil {
			t.Fatal("click on the title-bar environment selector did not open the menu")
		}
		clickDesktopButton(t, screen, option)
		wait("environment", func() bool {
			return ui.current.selected.ID == ui.current.environments()[index].ID && ui.remotePane(ui.current).loaded && ui.local.loaded
		})
	}
	screen.Do(func() {
		heading := ui.remotePane(ui.current).panel.Children()[0]
		if len(heading.Children()) != 1 {
			t.Error("server directory still contains extra header controls")
		}
	})
	folders := make(map[string]string)
	for _, name := range []string{"alice", "bob"} {
		selectAccount(name)
		for index := range 2 {
			selectEnv(index)
			dir := t.TempDir()
			screen.Do(func() {
				folders[ui.current.selected.ID] = dir
				ui.loadPane(ui.local, nil, environment{}, dir, false)
			})
			wait(dir, func() bool { return ui.local.loaded && ui.local.directory == dir })
		}
	}
	var tab *unison.Button
	screen.Do(func() { tab = ui.workspaceTab })
	clickDesktopButton(t, screen, tab)
	var stable *unison.Panel
	wait("session workspace", func() bool {
		if ui.workspace == nil || ui.workspace.revision != "first" {
			return false
		}
		stable = ui.workspace.pane.entryViews["stable.txt"].panel
		return stable != nil
	})
	closeControl()
	wait("incremental workspace refresh", func() bool {
		if ui.workspace.revision != "second" {
			return false
		}
		views := ui.workspace.pane.entryViews
		if views["stable.txt"].panel != stable || views["new.txt"].panel == nil {
			t.Error("inserting a file rebuilt an unchanged row or omitted the new entry")
		}
		ui.workspace.browse("sub", false)
		return true
	})
	wait("workspace child", func() bool { return ui.workspace.pane.entryViews["sub/child.txt"].panel != nil })
	var envPicker, firstEnv *unison.Button
	screen.Do(func() { envPicker = ui.environmentToggle })
	clickDesktopButton(t, screen, envPicker)
	screen.Do(func() {
		if ui.accountPopup != nil && ui.popupButton == envPicker {
			firstEnv = ui.accountPopup.Children()[0].Self.(*unison.Button)
		}
	})
	if firstEnv == nil {
		t.Fatal("workspace did not expose the global environment menu")
	}
	clickDesktopButton(t, screen, firstEnv)
	wait("workspace in the newly selected environment", func() bool {
		return ui.workspace != nil && ui.workspace.environment == "env-bob" && ui.current.selected.ID == "env-bob" &&
			ui.workspace.pane.entryViews["first-environment.txt"].panel != nil
	})
	screen.Do(func() { tab = ui.fileTab })
	clickDesktopButton(t, screen, tab)
	wait("first environment after workspace", func() bool {
		return ui.workspace == nil && ui.remotePane(ui.current).loaded && ui.local.loaded && ui.local.directory == folders["env-bob"]
	})
	selectEnv(1)
	wait("transfer pane after workspace", func() bool {
		return ui.workspace == nil && ui.remotePane(ui.current).loaded && ui.local.directory == folders["second-bob"]
	})
	screen.Do(func() { tab = ui.taskTab })
	clickDesktopButton(t, screen, tab)
	wait("queue", func() bool { return ui.showingQueue })
	clickDesktopButton(t, screen, closeControl())
	screen.Do(func() {
		if ui.window.IsValid() {
			t.Error("clicking the close button did not close the native window")
		}
	})
	// Simulate a newly downloaded executable in a different folder with no adjacent data.
	next := filepath.Join(t.TempDir(), "CodexCH.exe")
	binary, err := os.ReadFile(executable)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(next, binary, 0700); err != nil {
		t.Fatal(err)
	}
	restart := exec.Command(next, "-test.run=^TestDesktopRestoresSelectedEnvironmentAndLocalDirectory$")
	restart.Env = append(os.Environ(), "DESKTOP_RESTART_FIXTURE="+server.URL, "DESKTOP_RESTART_STATE="+desktopStateDirectory,
		"DESKTOP_RESTART_DIRECTORY="+folders["second-bob"])
	if output, err := restart.CombinedOutput(); err != nil {
		t.Fatalf("restarted process: %v %s", err, output)
	}
}

func checkRestartedUI(t *testing.T, url, directory string) {
	t.Helper()
	var ui *desktopUI
	var startup error
	screen, err := unison.StartHeadless(unison.HeadlessConfig{Width: 1440, Height: 900}, unison.StartupFinishedCallback(func() {
		ui, startup = startUI(url)
		if startup == nil {
			ui.window.Show()
		}
	}))
	if err != nil {
		t.Fatal(err)
	}
	defer screen.Stop()
	if startup != nil {
		t.Fatal(startup)
	}
	for i := 0; i < 160; i++ {
		var ready bool
		screen.Do(func() {
			ready = !ui.checking && ui.current != nil && ui.current.client.account.Username == "bob" &&
				ui.current.selected.ID == "second-bob" && ui.remotePane(ui.current).loaded && ui.local.loaded && ui.local.directory == directory
		})
		if ready {
			var control *unison.Button
			var title, account string
			screen.Do(func() {
				control = ui.environmentToggle
				title = strings.TrimSpace(control.Text.String())
				account = strings.TrimSpace(ui.accountToggle.Text.String())
				if entry := ui.remotePane(ui.current).entries[1]; entry.Version != "second-bob" {
					t.Errorf("server file list was requested for %q", entry.Version)
				}
			})
			if title != "second bob" || account != "bob" {
				t.Fatalf("visible selectors: account=%q environment=%q", account, title)
			}
			clickDesktopButton(t, screen, control)
			var selected bool
			screen.Do(func() {
				if ui.accountPopup != nil {
					items := ui.accountPopup.Children()
					selected = items[1].Self.(*unison.Button).BackgroundInk == selectionColor &&
						items[0].Self.(*unison.Button).BackgroundInk != selectionColor
				}
			})
			if !selected {
				t.Fatal("environment menu did not highlight the second item")
			}
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal("restarted process did not restore bob, second environment and local directory")
}

func TestNativeTransferAccountsAndSessionRestore(t *testing.T) {
	configureRendering()
	t.Setenv("APPDATA", t.TempDir())
	t.Setenv("USERPROFILE", t.TempDir())
	server := fakeDesktopAPI(t)
	defer server.Close()
	alice, err := loginWeb(context.Background(), server.URL, "alice", "fixture")
	if err != nil {
		t.Fatal(err)
	}
	bob, err := loginWeb(context.Background(), server.URL, "bob", "fixture")
	if err != nil {
		t.Fatal(err)
	}
	filename := filepath.Join(t.TempDir(), "sessions.dat")
	if err := saveSessions(filename, []*webClient{alice, bob}); err != nil {
		t.Fatal(err)
	}
	var restored []*webClient
	checked := readSessions(filename, server.URL, func(client *webClient) { restored = append(restored, client) })
	if !checked || len(restored) != 2 || restored[0].account.Username == restored[1].account.Username {
		t.Fatal("independent encrypted sessions did not restore")
	}
	if restored[0].account.Username == "bob" {
		restored[0], restored[1] = restored[1], restored[0]
	}
	var ui *desktopUI
	var startup error
	screen, err := unison.StartHeadless(unison.HeadlessConfig{Width: 1440, Height: 900}, unison.StartupFinishedCallback(func() {
		ui, startup = startUI(server.URL)
		if startup == nil {
			ui.window.Show()
		}
	}))
	if err != nil {
		t.Fatal(err)
	}
	defer screen.Stop()
	if startup != nil {
		t.Fatal(startup)
	}
	if len(ui.header.Children()) != 0 || len(ui.body.Children()) != 1 {
		t.Fatal("initial screen is not the centered login")
	}
	controls := ui.loginHeader.Children()[5].Children()
	if len(controls) != 4 {
		t.Fatal("login title bar is missing window controls")
	}
	save := func(name string) {
		dir := os.Getenv("CODEX_DESKTOP_EVIDENCE")
		if dir == "" {
			return
		}
		bitmap := screen.CaptureWindow(ui.window)
		if bitmap == nil {
			t.Fatal("native window did not render")
		}
		file, err := os.Create(filepath.Join(dir, name+".png"))
		if err != nil {
			t.Fatal(err)
		}
		err = png.Encode(file, bitmap)
		file.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
	save("UI-1-login")
	var failure error
	screen.Do(func() {
		ui.checking = false
		if !ui.password.KeyDownCallback(unison.KeyReturn, mod.None, false) || !strings.Contains(ui.loginNote.Text.String(), "请输入") {
			failure = fmt.Errorf("Enter key did not run login validation")
		}
	})
	if failure != nil {
		t.Fatal(failure)
	}
	screen.Do(func() {
		ui.addAccount(restored[0])
		a := ui.current
		first := ui.remotePane(a)
		first.loaded = true
		ui.addAccount(restored[1])
		second := ui.remotePane(ui.current)
		second.loaded = true
		ui.restoreLocalFolder()
		ui.local.loaded = true
		ui.local.directory = `C:\Projects\my-app`
		entries := func(dirs, files []string, prefix string) (result []fileInfo) {
			for _, name := range dirs {
				result = append(result, fileInfo{Name: name, Path: prefix + name, Directory: true, Modified: "2026-12-07 14:02"})
			}
			for index, name := range files {
				result = append(result, fileInfo{Name: name, Path: prefix + name, Size: int64(831 * (index + 1)), Modified: "2026-12-07 13:58"})
			}
			return result
		}
		ui.local.entries = entries([]string{".git", "src", "public", "docs", "scripts"}, []string{"README.md", "package.json", "pnpm-lock.yaml", "tsconfig.json"}, "")
		second.entries = entries([]string{"dist", "logs", "config", "uploads", "backup"}, []string{"docker-compose.yml", ".env", "nginx.conf", "app.log"}, "aaa/bbb/ccc/")
		second.directory = "aaa/bbb/ccc"
		ui.local.marked["src"] = true
		ui.tasks = []*queuedTask{
			{transferTask: transferTask{client: bob, upload: true, entry: fileInfo{Name: "dist.zip"}, local: `C:\Projects\my-app`, remote: "aaa/bbb/ccc"}, progress: transferProgress{files: 1, totalFiles: 1, bytes: 168300000, totalBytes: 397600000}, state: "传输中", started: time.Now().Add(-13 * time.Second)},
		}
		ui.drawPane(ui.local, nil, environment{})
		for _, grid := range []bool{false, true} {
			ui.local.grid = grid
			ui.drawPane(ui.local, nil, environment{})
			before := ui.local.entryViews["public"].panel
			newEntries := append([]fileInfo(nil), ui.local.entries...)
			for i := range newEntries {
				if newEntries[i].Path == "README.md" {
					newEntries[i].Size++
				}
			}
			ui.local.updateEntries(newEntries)
			ui.drawPane(ui.local, nil, environment{})
			if ui.local.entryViews["public"].panel != before {
				failure = fmt.Errorf("directory refresh replaced an unchanged tile or row in grid=%t", grid)
				return
			}
		}
		ui.local.grid = false
		ui.drawPane(ui.local, nil, environment{})
		ui.clearSelection(ui.local, nil, environment{})
		ui.selectFile(ui.local, nil, environment{}, ui.local.entries[0], false)
		ui.selectFile(ui.local, nil, environment{}, ui.local.entries[2], true)
		if len(ui.local.selectedEntries()) != 3 || ui.local.deselect.Parent() == nil {
			failure = fmt.Errorf("Shift selection did not include both ends")
		}
		ui.local.rows.KeyDownCallback(unison.KeyA, mod.Control, false)
		if len(ui.local.selectedEntries()) != len(ui.local.entries) {
			failure = fmt.Errorf("Ctrl+A did not select the focused pane")
		}
		ui.clearSelection(ui.local, nil, environment{})
		if ui.local.deselect.Parent() != nil {
			failure = fmt.Errorf("cancel selection control remained visible")
		}
		ui.local.marked["src"] = true
		ui.drawPane(ui.local, nil, environment{})
		ui.drawPane(second, ui.current, ui.current.selected)
		ui.display()
		ui.openAccountPopup()
		if first == second || ui.remotePane(a) != first || len(ui.header.Children()) < 4 {
			failure = fmt.Errorf("account-specific directory panels were not retained")
		}
	})
	if failure != nil {
		t.Fatal(failure)
	}
	save("UI-2-file-panes")
	screen.Do(func() { ui.closeAccountPopup(); ui.setQueueCollapsed(true) })
	save("UI-2-file-panes-clean")
	frame := ui.window.FrameRect()
	screen.Do(func() {
		remote := ui.remotePane(ui.current)
		remote.marked[remote.entries[0].Path] = true
		ui.drawPane(remote, ui.current, ui.current.selected)
		ui.window.SetFrameRect(geom.NewRect(frame.X, frame.Y, 1236, 696))
	})
	save("UI-2-file-panes-minimum")
	var originalUser, originalLabel string
	screen.Do(func() {
		originalUser, originalLabel = ui.current.client.account.Username, ui.current.selected.Label
		ui.current.client.account.Username = "很长的测试用户名用于检查顶栏截断"
		ui.current.selected.Label = "很长的运行环境名称用于检查顶栏空间"
		ui.update.prompt = button("检测到更新！", nil)
		ui.update.stage = "fixture"
		ui.display()
		ui.contents.ValidateLayout()
		var previousEnd float32
		for _, control := range []*unison.Button{
			ui.fileTab, ui.workspaceTab, ui.taskTab, ui.receiverTab, ui.settingsTab, ui.update.prompt, ui.environmentToggle, ui.accountToggle,
		} {
			bounds := control.RectToRoot(control.ContentRect(false))
			_, preferred, _ := control.Sizes(geom.Size{})
			if bounds.X < previousEnd || bounds.Width <= 0 ||
				control != ui.environmentToggle && control != ui.accountToggle && bounds.Width < preferred.Width {
				failure = fmt.Errorf("top-bar control was clipped or overlapped: %s (%v)", control.Text.String(), bounds)
			}
			previousEnd = bounds.Right()
		}
	})
	save("UI-2-top-bar-long")
	screen.Do(func() {
		ui.current.client.account.Username, ui.current.selected.Label = originalUser, originalLabel
		ui.update.prompt.RemoveFromParent()
		ui.update.prompt, ui.update.stage = nil, ""
		ui.display()
		for _, pane := range []*filePane{ui.local, ui.remotePane(ui.current)} {
			toolbar := pane.selectAll.Parent()
			buttons := toolbar.Children()
			leading := 3
			if pane == ui.local {
				leading = 4
			}
			if buttons[0].FrameRect().X != toolbar.ContentRect(false).X || buttons[len(buttons)-1].FrameRect().Right() != toolbar.ContentRect(false).Right() || buttons[leading].FrameRect().X-buttons[leading-1].FrameRect().Right() < 20 {
				failure = fmt.Errorf("toolbar actions did not stay at their respective edges")
			}
			for index, control := range buttons {
				_, preferred, _ := control.Sizes(geom.Size{})
				if control.FrameRect().Width != preferred.Width || index > 0 && index != leading && control.FrameRect().X-buttons[index-1].FrameRect().Right() != 4 {
					failure = fmt.Errorf("toolbar button had clipped content or excess spacing")
				}
			}
		}
		ui.clearSelection(ui.remotePane(ui.current), ui.current, ui.current.selected)
		ui.window.SetFrameRect(frame)
	})
	if failure != nil {
		t.Fatal(failure)
	}
	screen.Do(func() { ui.setQueueCollapsed(false) })
	screen.Do(func() {
		ui.accountToggle.ClickCallback()
		if ui.accountPopup != nil {
			menu := ui.accountPopup.Children()
			if control, ok := menu[len(menu)-1].Self.(*unison.Button); ok {
				control.ClickCallback()
			}
		}
		if !ui.signingIn {
			failure = fmt.Errorf("the workspace menu did not open additional account login")
		}
	})
	if failure != nil {
		t.Fatal(failure)
	}
	save("UI-3-add-account")
	screen.Do(func() {
		ui.contents.ValidateLayout()
		toggle := ui.accountToggle
		if toggle == nil || toggle.Parent() != ui.titleSelectors || ui.titleSelectors.Parent() != ui.loginAccount ||
			ui.environmentToggle.Parent() != ui.titleSelectors || toggle.Window() != ui.window ||
			toggle.FrameRect().Width < 60 || ui.loginAccount.FrameRect().Width < 140 || ui.loginAccount.FrameRect().Height < 24 {
			failure = fmt.Errorf("additional account login did not display the account switcher: header=%v slot=%v toggle=%v",
				ui.loginHeader.FrameRect(), ui.loginAccount.FrameRect(), toggle)
			return
		}
		toggle.ClickCallback()
		ui.contents.ValidateLayout()
		if ui.accountPopup == nil ||
			ui.accountPopup.FrameRect().Width < 200 || ui.accountPopup.Window() != ui.window {
			failure = fmt.Errorf("additional account login did not reuse the modern account menu")
		}
	})
	save("UI-3-account-menu")
	screen.Do(func() {
		ui.promptLoginTotp(&totpChallenge{}, "")
		ui.contents.ValidateLayout()
		width := float32(0)
		for _, panel := range ui.dialog.Children() {
			if _, ok := panel.Self.(*unison.Field); ok {
				width = panel.FrameRect().Width
			}
		}
		if width < 240 || width < ui.dialog.ContentRect(false).Width*.8 {
			failure = fmt.Errorf("TOTP field width %.0f is too narrow in its dialog", width)
		}
	})
	save("UI-3-totp")
	if failure != nil {
		t.Fatal(failure)
	}
	screen.Do(func() {
		ui.closeDialog()
		ui.signingIn = false
		ui.tasks = []*queuedTask{
			{transferTask: transferTask{client: bob, upload: true, entry: fileInfo{Name: "src", Directory: true}, local: `C:\Projects\my-app`, remote: "aaa/bbb/ccc"}, progress: transferProgress{files: 428, totalFiles: 632, directories: 12, totalDirectories: 18, bytes: 168300000, totalBytes: 245700000}, state: "传输中"},
			{transferTask: transferTask{client: bob, entry: fileInfo{Name: "dist", Directory: true}, local: `C:\Projects\my-app`, remote: "aaa/bbb/ccc"}, progress: transferProgress{files: 256, totalFiles: 610, directories: 8, totalDirectories: 20, bytes: 397600000, totalBytes: 952400000}, state: "传输中"},
			{transferTask: transferTask{client: bob, upload: true, entry: fileInfo{Name: "backup.zip"}, local: `C:\Projects\my-app`, remote: "aaa/bbb/ccc"}, progress: transferProgress{files: 1, totalFiles: 1, bytes: 12400000, totalBytes: 98300000}, state: "传输中"},
		}
		ui.display()
	})
	save("UI-4-A-below-panes")
	screen.Do(func() {
		ui.window.SetContentRect(geom.NewRect(65, 55, 1236, 696))
		ui.contents.ValidateLayout()
		if ui.queueCard.FrameRect().Height > 696*.35 {
			failure = fmt.Errorf("queue exceeded 35%% of viewport")
		}
		ui.setQueueCollapsed(true)
		ui.contents.ValidateLayout()
		if ui.queueCard.FrameRect().Height > 42 || len(ui.queueCard.Children()) != 1 {
			failure = fmt.Errorf("queue did not collapse to one row")
		}
		ui.local.grid = true
		ui.drawPane(ui.local, nil, environment{})
		ui.contents.ValidateLayout()
		for _, pane := range []*filePane{ui.local, ui.remotePane(ui.current)} {
			toolbar := pane.refresh.Parent()
			pathBox := toolbar.Children()[3].FrameRect()
			refresh := pane.refresh.FrameRect()
			picker := pane.pickFolder.FrameRect()
			if pathBox.Right() >= refresh.X || refresh.Right() >= picker.X || picker.Right() != toolbar.ContentRect(false).Right() ||
				refresh.Width != 35 || picker.Width != 35 {
				failure = fmt.Errorf("path toolbar did not preserve its two visible icon actions")
			}
		}
		area := ui.local.rows.ContentRect(false)
		items := ui.local.rows.Children()
		columns := gridColumns(area.Width)
		if len(items) < columns || items[columns-1].FrameRect().Right() != area.Right() {
			failure = fmt.Errorf("icon grid does not reach its container's right edge")
		}
		for _, item := range items {
			if item.FrameRect().Right() > area.Right() {
				failure = fmt.Errorf("icon grid clips an item at the right edge")
			}
		}
	})
	save("UI-2-minimum-grid-collapsed")
	screen.Do(func() {
		ui.remotePane(ui.current).pickFolder.ClickCallback()
		ui.contents.ValidateLayout()
		if ui.dialog == nil || ui.dialog.Window() != ui.window || len(ui.dialog.Children()) < 4 {
			failure = fmt.Errorf("remote folder picker is unavailable inside the main window")
		}
	})
	save("UI-2-remote-folder-picker")
	screen.Do(func() {
		ui.openDialog("确认上传", "确定将 src 上传 到 /aaa/bbb/ccc 吗？", nil, "上传", func() {})
		ui.contents.ValidateLayout()
		if ui.overlay == nil || ui.overlay.Window() != ui.window {
			failure = fmt.Errorf("dialog is not in the main window")
		}
	})
	save("UI-2-in-window-dialog")
	screen.Do(func() { ui.closeDialog(); ui.setQueueCollapsed(false) })
	screen.Do(func() {
		ui.tasks[2].state = "已完成"
		ui.tasks[2].progress.bytes = ui.tasks[2].progress.totalBytes
		ui.showingQueue = true
		ui.display()
	})
	save("UI-4-B-task-list")
	fixtures := t.TempDir()
	droppedFile := filepath.Join(fixtures, "document.txt")
	droppedFolder := filepath.Join(fixtures, "docs")
	if err := os.WriteFile(droppedFile, []byte("drop fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(droppedFolder, 0700); err != nil {
		t.Fatal(err)
	}
	var at geom.Point
	screen.Do(func() {
		ui.showingQueue = false
		ui.display()
		ui.contents.ValidateLayout()
		remote := ui.remotePane(ui.current)
		for index, entry := range remote.entries {
			if entry.Name == "dist" {
				cell := remote.rows.Children()[index+1].Children()[1]
				at = cell.PointToRoot(geom.NewPoint(12, 12)).Add(ui.window.ContentRect().Point)
				break
			}
		}
		ui.pausedAccounts[bob.key()] = true
	})
	result := screen.BeginExternalDrag(at, drag.Copy, drag.Data{Type: uti.FileURL, Data: []byte(droppedFile + "\n" + droppedFolder)}).Drop()
	if !result.Handled {
		t.Fatal("remote folder did not accept multiple dropped items")
	}
	screen.Do(func() {
		ui.dialog.KeyDownCallback(unison.KeyReturn, mod.None, false)
		task := ui.tasks[len(ui.tasks)-1]
		if !task.upload || task.remote != "aaa/bbb/ccc/dist" || len(task.selection) != 2 || task.state != "排队" {
			failure = fmt.Errorf("drop did not queue both items for the selected remote folder")
		}
	})
	screen.Do(func() {
		ui.setQueueCollapsed(true)
		ui.contents.ValidateLayout()
		viewport := ui.remotePane(ui.current).viewport
		point := geom.NewPoint(180, viewport.ContentRect(false).Bottom()-12)
		at = viewport.PointToRoot(point).Add(ui.window.ContentRect().Point)
	})
	blank := screen.BeginExternalDrag(at, drag.Copy, drag.Data{Type: uti.FileURL, Data: []byte(droppedFile)}).Drop()
	if !blank.Handled {
		t.Fatal("remote blank area did not accept a drop")
	}
	screen.Do(func() {
		ui.dialog.KeyDownCallback(unison.KeyReturn, mod.None, false)
		if task := ui.tasks[len(ui.tasks)-1]; task.remote != "aaa/bbb/ccc" || len(task.selection) != 1 {
			failure = fmt.Errorf("dropping in the blank area did not target the current folder")
		}
	})
	screen.Do(func() {
		controls[1].Self.(*unison.Button).ClickCallback()
		minimized := ui.window.IsMinimized()
		controls[1].Self.(*unison.Button).ClickCallback()
		before := ui.window.FrameRect()
		controls[2].Self.(*unison.Button).ClickCallback()
		maximized := ui.restoreFrame != nil && ui.window.FrameRect().Width >= before.Width
		controls[2].Self.(*unison.Button).ClickCallback()
		restored := ui.restoreFrame == nil && ui.window.FrameRect() == before
		controls[3].Self.(*unison.Button).ClickCallback()
		if !minimized || !maximized || !restored || ui.window.IsValid() {
			failure = fmt.Errorf("window controls did not minimize, maximize and close")
		}
	})
	if failure != nil {
		t.Fatal(failure)
	}
}
