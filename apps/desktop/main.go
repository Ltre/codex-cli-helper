package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
	"github.com/richardwilkes/unison/enums/behavior"
)

type desktopUI struct {
	window                     *unison.Window
	server, username, password *unison.Field
	note, currentPath          *unison.Label
	navigation                 *unison.Panel
	env                        *unison.PopupMenu[environment]
	folders                    *unison.PopupMenu[string]
	rows                       *unison.Panel
	add, sync, back            *unison.Button
	client                     *webClient
	mounts                     []mount
	listing                    map[string]map[string]syncRow
	busy                       map[string]context.CancelFunc
	nextMount                  int
	browse                     string
	config                     string
	web                        workbenchView
	redrawQueued               bool
}

func button(name string, action func()) *unison.Button {
	b := unison.NewButton()
	b.SetTitle(name)
	b.ClickCallback = action
	return b
}

func label(name string) *unison.Label {
	l := unison.NewLabel()
	l.SetTitle(name)
	return l
}

func row(columns int) *unison.Panel {
	p := unison.NewPanel()
	p.SetLayout(&unison.FlexLayout{Columns: columns, HSpacing: 9, VSpacing: 8})
	return p
}

func field() *unison.Field {
	f := unison.NewField()
	f.SetLayoutData(&unison.FlexLayoutData{HAlign: align.Fill, HGrab: true})
	return f
}

func statePath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "CodexDesktop", "directories.json"), nil
}

func main() {
	var address string
	flag.StringVar(&address, "url", "http://127.0.0.1:13577/", "Codex Web 前台地址")
	flag.Parse()
	configureRendering()
	unison.Start(unison.StartupFinishedCallback(func() {
		ui, err := startUI(address)
		if err != nil {
			log.Print(err)
			unison.ErrorDialogWithError("无法打开 Codex 桌面端", err)
			return
		}
		ui.window.ToFront()
	}))
}

func configureRendering() {
	// Keep the lightweight native controls usable on Windows displays without a stable OpenGL context.
	if _, selected := os.LookupEnv(unison.CPURenderingEnvKey); runtime.GOOS == "windows" && !selected {
		_ = os.Setenv(unison.CPURenderingEnvKey, "true")
	}
}

func startUI(address string) (*desktopUI, error) {
	cfg, err := statePath()
	if err != nil {
		return nil, err
	}
	window, err := unison.NewWindow("Codex 桌面")
	if err != nil {
		return nil, err
	}
	ui := &desktopUI{window: window, config: cfg, listing: make(map[string]map[string]syncRow), busy: make(map[string]context.CancelFunc)}
	window.WillCloseCallback = ui.cancelTransfers
	contents := row(1)
	contents.SetBorder(unison.NewEmptyBorder(geom.NewUniformInsets(12)))
	window.SetContent(contents)
	ui.server, ui.username, ui.password = field(), field(), field()
	ui.server.SetText(address)
	ui.password.ObscurementRune = '•'
	nav := row(4)
	ui.navigation = nav
	nav.SetLayoutData(&unison.FlexLayoutData{HAlign: align.Fill, HGrab: true})
	nav.AddChild(label("Web 前台"))
	nav.AddChild(ui.server)
	nav.AddChild(button("Codex 工作台", ui.showWeb))
	nav.AddChild(button("目录管理", ui.showDirectories))
	contents.AddChild(nav)

	form := row(7)
	form.SetLayoutData(&unison.FlexLayoutData{HAlign: align.Fill, HGrab: true})
	form.AddChild(label("Web 账号"))
	form.AddChild(ui.username)
	form.AddChild(label("密码"))
	form.AddChild(ui.password)
	form.AddChild(button("连接目录", ui.login))
	ui.env = unison.NewPopupMenu[environment]()
	ui.env.SelectionChangedCallback = func(*unison.PopupMenu[environment]) { ui.populateFolders() }
	form.AddChild(label("切换运行环境"))
	form.AddChild(ui.env)
	contents.AddChild(form)

	bar := row(5)
	bar.SetLayoutData(&unison.FlexLayoutData{HAlign: align.Fill, HGrab: true})
	ui.folders = unison.NewPopupMenu[string]()
	ui.folders.SelectionChangedCallback = func(*unison.PopupMenu[string]) { ui.browse = ""; ui.renderRows() }
	ui.add = button("添加本地目录", ui.addDirectory)
	ui.sync = button("立即同步", ui.syncDirectory)
	ui.back = button("上级", func() {
		ui.browse = path.Dir(ui.browse)
		if ui.browse == "." {
			ui.browse = ""
		}
		ui.renderRows()
	})
	bar.AddChild(ui.folders)
	bar.AddChild(ui.add)
	bar.AddChild(ui.sync)
	bar.AddChild(ui.back)
	bar.AddChild(label("目录管理"))
	contents.AddChild(bar)
	ui.currentPath, ui.note = label(""), label("请登录前台客户账号以管理挂载目录。")
	contents.AddChild(ui.currentPath)
	contents.AddChild(ui.note)

	ui.rows = row(1)
	scroll := unison.NewScrollPanel()
	scroll.SetContent(ui.rows, behavior.Fill, behavior.Unmodified)
	scroll.SetLayoutData(&unison.FlexLayoutData{HAlign: align.Fill, VAlign: align.Fill, HGrab: true, VGrab: true})
	contents.AddChild(scroll)
	if data, err := os.ReadFile(cfg); err == nil {
		err = json.Unmarshal(data, &ui.mounts)
		if err != nil {
			ui.note.SetTitle("本地目录配置无法读取，请先核对配置文件。")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		ui.note.SetTitle(err.Error())
	}
	ui.renderRows()
	window.SetContentRect(geom.NewRect(100, 90, 950, 650))
	var tick func()
	tick = func() {
		if !window.IsValid() {
			return
		}
		ui.syncNextDirectory()
		unison.InvokeTaskAfter(tick, 15*time.Second)
	}
	unison.InvokeTaskAfter(tick, 15*time.Second)
	return ui, nil
}

func (ui *desktopUI) showWeb() {
	address, err := workbenchURL(ui.server.Text())
	if err != nil {
		ui.note.SetTitle(err.Error())
		return
	}
	if err := ui.web.show(ui.window, ui.navigation, address.String()); err != nil {
		ui.note.SetTitle(err.Error())
	}
}

func (ui *desktopUI) showDirectories() {
	ui.web.hide()
	ui.renderRows()
}

func (ui *desktopUI) login() {
	address, username, password := ui.server.Text(), ui.username.Text(), ui.password.Text()
	ui.password.SetText("")
	ui.note.SetTitle("正在连接前台…")
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		client, err := loginWeb(ctx, address, username, password)
		unison.InvokeTask(func() {
			if err != nil {
				ui.note.SetTitle(err.Error())
				return
			}
			ui.cancelTransfers()
			ui.client = client
			ui.env.RemoveAllItems()
			for _, env := range client.account.Environments {
				ui.env.AddItem(env)
			}
			if len(client.account.Environments) > 0 {
				ui.env.SelectIndex(0)
				ui.note.SetTitle("选择运行环境和挂载目录。")
			} else {
				ui.note.SetTitle("该客户账号暂无可用运行环境。")
			}
			ui.populateFolders()
		})
	}()
}

func (ui *desktopUI) selection() (environment, bool) {
	return ui.env.Selected()
}

func (ui *desktopUI) populateFolders() {
	ui.browse = ""
	ui.folders.RemoveAllItems()
	if env, ok := ui.selection(); ok && ui.client != nil {
		for _, item := range ui.mounts {
			if item.Environment == env.ID && item.Origin == ui.client.origin.String() && item.Account == ui.client.account.ID {
				ui.folders.AddItem(item.Name + " · " + item.Folder)
			}
		}
		ui.folders.SelectIndex(0)
	}
	ui.renderRows()
}

func (ui *desktopUI) selectedMount() (int, bool) {
	name, found := ui.folders.Selected()
	env, selected := ui.selection()
	if !found || !selected || ui.client == nil {
		return 0, false
	}
	for i, item := range ui.mounts {
		if item.Environment == env.ID && item.Origin == ui.client.origin.String() && item.Account == ui.client.account.ID && item.Name+" · "+item.Folder == name {
			return i, true
		}
	}
	return 0, false
}

func (ui *desktopUI) addDirectory() {
	env, ok := ui.selection()
	if !ok || ui.client == nil {
		return
	}
	dialog := unison.NewOpenDialog()
	dialog.SetCanChooseFiles(false)
	dialog.SetCanChooseDirectories(true)
	if !dialog.RunModal() || len(dialog.Paths()) != 1 {
		return
	}
	local := filepath.Clean(dialog.Paths()[0])
	for _, item := range ui.mounts {
		if item.Environment == env.ID && item.Local == local && item.Origin == ui.client.origin.String() && item.Account == ui.client.account.ID {
			ui.note.SetTitle("这个目录已经添加。")
			return
		}
	}
	name := filepath.Base(local)
	alias := name
	if !portable(name) || len(name) > 210 || strings.Contains(name, "/") {
		alias = "directory"
	}
	item := mount{Account: ui.client.account.ID, Origin: ui.client.origin.String(), Environment: env.ID, Local: local, Name: name, Folder: alias + "-" + strings.ToLower(rand.Text()[:12])}
	ui.mounts = append(ui.mounts, item)
	ui.save()
	ui.populateFolders()
	ui.folders.Select(item.Name + " · " + item.Folder)
	ui.syncDirectory()
}

func (ui *desktopUI) save() {
	data, err := json.MarshalIndent(ui.mounts, "", "  ")
	if err == nil {
		err = os.MkdirAll(filepath.Dir(ui.config), 0700)
	}
	if err == nil {
		temp := ui.config + "." + rand.Text() + ".tmp"
		err = os.WriteFile(temp, data, 0600)
		if err == nil {
			err = os.Rename(temp, ui.config)
		}
		_ = os.Remove(temp)
	}
	if err != nil {
		ui.note.SetTitle("无法保存目录配置：" + err.Error())
	}
}

func (ui *desktopUI) syncDirectory() {
	i, ok := ui.selectedMount()
	if ok {
		ui.startSync(i)
	}
}

func (ui *desktopUI) cancelTransfers() {
	for _, cancel := range ui.busy {
		cancel()
	}
}

func (ui *desktopUI) syncNextDirectory() {
	if ui.client == nil || len(ui.busy) >= 2 {
		return
	}
	for range len(ui.mounts) {
		i := ui.nextMount % len(ui.mounts)
		ui.nextMount = i + 1
		m := ui.mounts[i]
		if m.Origin != ui.client.origin.String() || m.Account != ui.client.account.ID || ui.busy[m.Folder] != nil {
			continue
		}
		if slices.ContainsFunc(ui.client.account.Environments, func(env environment) bool { return env.ID == m.Environment }) {
			ui.startSync(i)
			return
		}
	}
}

func (ui *desktopUI) startSync(i int) {
	m := ui.mounts[i]
	if ui.busy[m.Folder] != nil || len(ui.busy) >= 2 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	ui.busy[m.Folder] = cancel
	ui.listing[m.Folder] = make(map[string]syncRow)
	if index, ok := ui.selectedMount(); ok && index == i {
		ui.note.SetTitle("正在核对本地与云端文件…")
		ui.renderRows()
	}
	client := ui.client
	go func() {
		defer cancel()
		result, err := synchronize(ctx, client, m, func(progress syncRow) {
			unison.InvokeTask(func() {
				ui.listing[m.Folder][progress.Path] = progress
				if index, ok := ui.selectedMount(); ok && ui.mounts[index].Folder == m.Folder {
					ui.queueRedraw()
				}
			})
		})
		unison.InvokeTask(func() {
			delete(ui.busy, m.Folder)
			ui.mounts[i] = result
			ui.save()
			if index, ok := ui.selectedMount(); ok && ui.mounts[index].Folder == m.Folder {
				if err != nil {
					ui.note.SetTitle(err.Error())
				} else {
					ui.note.SetTitle("同步已检查。存在冲突的文件会保留两端版本。")
				}
				ui.renderRows()
			}
		})
	}()
}

func (ui *desktopUI) queueRedraw() {
	if ui.redrawQueued {
		return
	}
	ui.redrawQueued = true
	unison.InvokeTaskAfter(func() {
		ui.redrawQueued = false
		if ui.window.IsValid() {
			ui.renderRows()
		}
	}, 100*time.Millisecond)
}

func (ui *desktopUI) renderRows() {
	i, ok := ui.selectedMount()
	ui.rows.RemoveAllChildren()
	ui.add.SetEnabled(ui.client != nil && ui.env.SelectedIndex() >= 0)
	ui.back.SetEnabled(ok && ui.browse != "")
	ui.sync.SetEnabled(ok && ui.busy[ui.mounts[i].Folder] == nil && len(ui.busy) < 2)
	if !ok {
		ui.currentPath.SetTitle("")
		ui.rows.MarkForLayoutAndRedraw()
		return
	}
	item := ui.mounts[i]
	current := item.Local
	if item.RemotePath != "" {
		current += "  →  " + item.RemotePath
	}
	if ui.browse != "" {
		current += "  /  " + ui.browse
	}
	ui.currentPath.SetTitle(current)
	data := ui.listing[item.Folder]
	keys := make([]string, 0, len(data))
	prefix := ui.browse + "/"
	if ui.browse == "" {
		prefix = ""
	}
	for file := range data {
		if strings.HasPrefix(file, prefix) && !strings.Contains(strings.TrimPrefix(file, prefix), "/") {
			keys = append(keys, file)
		}
	}
	slices.Sort(keys)
	for _, file := range keys {
		progress := data[file]
		entry := row(3)
		entry.SetLayoutData(&unison.FlexLayoutData{HAlign: align.Fill, HGrab: true})
		if progress.Directory {
			entry.AddChild(button(path.Base(file)+"/", func() { ui.browse = file; ui.renderRows() }))
		} else {
			entry.AddChild(label(path.Base(file)))
		}
		state := progress.State
		if progress.State == "上传中" || progress.State == "下载中" {
			meter := unison.NewProgressBar(100)
			meter.SetCurrent(float32(progress.Percent))
			if progress.State == "上传中" {
				meter.FillInk = unison.RGB(204, 52, 64)
			} else {
				meter.FillInk = unison.RGB(37, 148, 87)
			}
			entry.AddChild(meter)
			state = fmt.Sprintf("%s %d%%", state, progress.Percent)
		}
		if progress.Problem != "" {
			state += " · " + progress.Problem
		}
		entry.AddChild(label(state))
		ui.rows.AddChild(entry)
	}
	ui.rows.MarkForLayoutAndRedraw()
}
