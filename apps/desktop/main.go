package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io/fs"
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
	"github.com/richardwilkes/unison/enums/check"
	"github.com/richardwilkes/unison/enums/mod"
	"github.com/richardwilkes/unison/enums/paintstyle"
)

type accountView struct {
	client   *webClient
	selected environment
	panes    map[string]*filePane
}

type filePane struct {
	panel, rows     *unison.Panel
	address         *unison.Field
	directory       string
	entries         []fileInfo
	marked          map[string]bool
	previous, next  []string
	loading, loaded bool
}

type queuedTask struct {
	transferTask
	progress       transferProgress
	state, problem string
	cancel         context.CancelFunc
	manualPause    bool
	started        time.Time
}

type desktopUI struct {
	window                                                                                      *unison.Window
	address, config                                                                             string
	contents, header, body, loginForm, fileView, queueView, remoteSlot, queueRows, queueSummary *unison.Panel
	username, password                                                                          *unison.Field
	loginNote, notice                                                                           *unison.Label
	loginHeading                                                                                *unison.Label
	loginButton                                                                                 *unison.Button
	accounts                                                                                    []*accountView
	current                                                                                     *accountView
	local                                                                                       *filePane
	tasks                                                                                       []*queuedTask
	busy, paused, showingQueue, signingIn, checking, updating                                   bool
	queueFilter                                                                                 string
	accountMenu                                                                                 *unison.PopupMenu[string]
	accountOptions                                                                              []string
	selectingAccount                                                                            bool
	shownBody                                                                                   *unison.Panel
	fileTab, taskTab, settingsTab                                                               *unison.Button
	loginHeader, loginAccount, accountBar, loginUserRow, loginPassRow                           *unison.Panel
	passwordToggle                                                                              *unison.Button
	accountToggle, queueCaption                                                                 *unison.Button
	accountPopup, queueToolbar, compactToolbar                                                  *unison.Panel
}

var desktopBackground = unison.RGB(255, 255, 255)
var desktopCard = unison.RGB(255, 255, 255)
var desktopText = unison.RGB(17, 24, 39)
var desktopLine = unison.RGB(224, 230, 239)
var desktopAccent = unison.RGB(8, 97, 255)
var desktopStrip = unison.RGB(241, 245, 251)
var selectionColor = unison.RGB(232, 239, 252)

func surface(panel *unison.Panel, color unison.Color, radius float32) {
	panel.DrawCallback = func(canvas *unison.Canvas, rect geom.Rect) {
		canvas.DrawRoundedRect(rect, geom.NewUniformSize(radius), color.Paint(canvas, rect, paintstyle.Fill))
	}
}

func button(name string, action func()) *unison.Button {
	b := unison.NewButton()
	b.BackgroundInk, b.OnBackgroundInk, b.EdgeInk = desktopCard, desktopText, desktopLine
	b.Font = unison.SystemFont.Face().Font(14)
	b.CornerRadius = geom.NewUniformSize(6)
	b.HMargin, b.VMargin = 10, 5
	b.SetTitle(name)
	b.ClickCallback = action
	return b
}

func label(name string) *unison.Label {
	value := unison.NewLabel()
	value.OnBackgroundInk = desktopText
	value.Font = unison.SystemFont.Face().Font(14)
	value.SetTitle(name)
	return value
}

func tableText(name string) *unison.Label {
	value := label(name)
	value.Font = unison.SystemFont.Face().Font(12)
	value.SetTitle(name)
	return value
}

func row(columns int) *unison.Panel {
	panel := unison.NewPanel()
	panel.SetLayout(&unison.FlexLayout{Columns: columns, HSpacing: 8, VSpacing: 8})
	return panel
}

func fill(panel unison.Paneler, vertical bool) {
	panel.AsPanel().SetLayoutData(&unison.FlexLayoutData{HAlign: align.Fill, HGrab: true, VAlign: align.Fill, VGrab: vertical})
}

func field() *unison.Field {
	value := unison.NewField()
	value.EditableInk, value.OnEditableInk = desktopCard, desktopText
	value.Font = unison.SystemFont.Face().Font(14)
	fill(value, false)
	return value
}

func scroll(panel *unison.Panel) *unison.ScrollPanel {
	view := unison.NewScrollPanel()
	view.BackgroundInk = desktopCard
	for _, horizontal := range []bool{true, false} {
		bar := view.Bar(horizontal)
		bar.MinimumThickness = 7
		bar.ThumbInk, bar.EdgeInk = unison.RGB(198, 210, 225), unison.RGB(198, 210, 225)
	}
	view.SetContent(panel, behavior.Fill, behavior.Unmodified)
	fill(view, true)
	return view
}

func main() {
	address := flag.String("url", "http://127.0.0.1:13577/", "Codex Web 前台根地址")
	flag.Parse()
	configureRendering()
	unison.Start(unison.StartupFinishedCallback(func() {
		ui, err := startUI(*address)
		if err != nil {
			log.Print(err)
			unison.ErrorDialogWithError("无法打开文件传输工具", err)
			return
		}
		ui.window.ToFront()
	}))
}

func configureRendering() {
	if _, selected := os.LookupEnv(unison.CPURenderingEnvKey); runtime.GOOS == "windows" && !selected {
		_ = os.Setenv(unison.CPURenderingEnvKey, "true")
	}
}

func startUI(address string) (*desktopUI, error) {
	endpoint, err := workbenchURL(address)
	if err != nil {
		return nil, err
	}
	config, err := os.UserConfigDir()
	if err != nil {
		return nil, err
	}
	window, err := unison.NewWindow("Codex CLI Web · 文件传输", unison.UndecoratedWindowOption())
	if err != nil {
		return nil, err
	}
	ui := &desktopUI{window: window, address: endpoint.String(), config: filepath.Join(config, "CodexDesktop", "sessions.dat"), checking: true}
	ui.contents, ui.header, ui.body = row(1), row(6), row(1)
	ui.contents.SetBorder(unison.NewEmptyBorder(geom.NewUniformInsets(16)))
	surface(ui.contents, desktopBackground, 0)
	ui.header.SetBorder(unison.NewEmptyBorder(geom.Insets{Left: 29, Right: 7}))
	ui.header.SetLayout(&unison.FlexLayout{Columns: 6, HSpacing: 16, VAlign: align.Middle})
	fill(ui.header, false)
	fill(ui.body, true)
	ui.loginHeader = row(6)
	ui.loginHeader.SetBorder(unison.NewEmptyBorder(geom.Insets{Left: 27, Right: 7}))
	ui.loginHeader.SetLayout(&unison.FlexLayout{Columns: 6, HSpacing: 13, VAlign: align.Middle})
	surface(ui.loginHeader, unison.RGB(248, 249, 252), 0)
	brand := caption("Codex CLI Web", "")
	brand.Font = unison.EmphasizedSystemFont.Face().Font(13)
	brand.Drawable = brandMark()
	brand.SetTitle("Codex CLI Web")
	ui.loginHeader.AddChild(brand)
	loginHeaderSpacer := row(1)
	fill(loginHeaderSpacer, false)
	ui.enableTitleDrag(loginHeaderSpacer)
	ui.loginHeader.AddChild(loginHeaderSpacer)
	ui.loginAccount = row(1)
	ui.loginHeader.AddChild(ui.loginAccount)
	ui.loginHeader.AddChild(flatButton("", iconGear, ui.showSettings))
	ui.loginHeader.AddChild(flatButton("", iconHelp, ui.showHelp))
	ui.loginHeader.AddChild(ui.windowControls())
	ui.contents.AddChild(ui.header)
	ui.contents.AddChild(ui.body)
	window.SetContent(ui.contents)
	window.MouseDownCallback = func(where geom.Point, _, _ int, _ mod.Modifiers) bool {
		if ui.accountPopup != nil && !where.In(ui.accountPopup.RectToRoot(ui.accountPopup.ContentRect(false))) &&
			!where.In(ui.accountToggle.RectToRoot(ui.accountToggle.ContentRect(false))) {
			ui.closeAccountPopup()
		}
		return false
	}
	window.WillCloseCallback = func() {
		for _, task := range ui.tasks {
			if task.cancel != nil {
				task.cancel()
			}
		}
	}
	ui.loginForm = row(1)
	ui.loginForm.SetLayout(&unison.FlexLayout{Columns: 1, VSpacing: 14})
	ui.loginForm.SetBorder(unison.NewCompoundBorder(unison.NewLineBorder(desktopLine, geom.NewUniformSize(12), geom.NewUniformInsets(1), false), unison.NewEmptyBorder(geom.NewUniformInsets(36))))
	surface(ui.loginForm, desktopCard, 12)
	ui.username, ui.password = field(), field()
	ui.username.MinimumTextWidth, ui.password.MinimumTextWidth = 405, 405
	ui.username.Watermark, ui.password.Watermark = "账号", "密码"
	for _, input := range []*unison.Field{ui.username, ui.password} {
		input.SetLayoutData(&unison.FlexLayoutData{HAlign: align.Fill, HGrab: true, MinSize: geom.NewSize(405, 48)})
	}
	ui.password.ObscurementRune = '•'
	ui.loginNote, ui.notice = label("正在检查登录状态…"), label("")
	ui.loginHeading = caption("登录其它账号", "")
	ui.loginHeading.HAlign = align.Middle
	fill(ui.loginHeading, false)
	ui.loginButton = button("登录", ui.login)
	loginBlue := unison.RGB(35, 100, 237)
	ui.loginButton.BackgroundInk, ui.loginButton.OnBackgroundInk, ui.loginButton.EdgeInk = loginBlue, desktopCard, loginBlue
	ui.loginButton.Font = unison.EmphasizedSystemFont.Face().Font(17)
	ui.loginButton.VMargin = 9
	ui.loginButton.SetTitle("登录")
	fill(ui.loginButton, false)
	ui.loginUserRow, ui.loginPassRow = loginInput(ui.username, iconUser), loginInput(ui.password, iconLock)
	ui.passwordToggle = flatButton("", iconEyeOff, func() {
		if ui.password.ObscurementRune == 0 {
			ui.password.ObscurementRune = '•'
		} else {
			ui.password.ObscurementRune = 0
		}
		ui.password.MarkForRedraw()
	})
	for _, p := range []unison.Paneler{ui.loginUserRow, ui.loginPassRow, ui.loginButton, ui.loginNote} {
		ui.loginForm.AddChild(p)
	}
	ui.loginButton.SetEnabled(false)
	home, err := os.UserHomeDir()
	if err != nil {
		home = "."
	}
	ui.local = ui.newPane(nil, environment{})
	ui.local.directory = home
	ui.remoteSlot, ui.fileView = row(1), row(1)
	ui.fileView.SetLayout(transferLayout{taskCount: func() int { return len(ui.tasks) }})
	fill(ui.remoteSlot, true)
	fill(ui.fileView, true)
	panes := unison.NewPanel()
	panes.SetLayout(columnsLayout{widths: []float32{.478, .044, .478}, height: 448, gap: 4})
	fill(panes, true)
	panes.AddChild(ui.local.panel)
	arrows := row(1)
	spacer := row(1)
	fill(spacer, true)
	arrows.AddChild(spacer)
	for _, upward := range []bool{true, false} {
		arrow := "←"
		if upward {
			arrow = "→"
		}
		key := button(arrow, func() { ui.enqueueSelected(upward) })
		key.BackgroundInk, key.OnBackgroundInk = selectionColor, desktopAccent
		key.SetTitle(arrow)
		fill(key, false)
		arrows.AddChild(key)
	}
	spacer = row(1)
	fill(spacer, true)
	arrows.AddChild(spacer)
	panes.AddChild(arrows)
	panes.AddChild(ui.remoteSlot)
	ui.fileView.AddChild(panes)
	ui.fileView.AddChild(ui.notice)
	queueHeading := row(5)
	queueHeaderSpacer := row(1)
	fill(queueHeaderSpacer, false)
	queueHeading.SetBorder(unison.NewEmptyBorder(geom.Insets{Top: 7, Left: 13, Right: 13, Bottom: 7}))
	surface(queueHeading, desktopStrip, 8)
	fill(queueHeading, false)
	for index, tab := range []string{"传输队列", "已完成", "失败"} {
		key := flatButton(tab, []string{iconDownload, iconDone, iconAlert}[index], func() { ui.queueFilter = tab; ui.showingQueue = true; ui.display() })
		if index == 0 {
			activeTab(key, true)
			ui.queueCaption = key
		}
		queueHeading.AddChild(key)
	}
	queueHeading.AddChild(queueHeaderSpacer)
	ui.compactToolbar = row(4)
	queueHeading.AddChild(ui.compactToolbar)
	ui.compactToolbar.AddChild(button("＋ 新建传输", ui.enqueueFromToolbar))
	ui.compactToolbar.AddChild(button("Ⅱ 全部暂停", func() { ui.setQueuePaused(true) }))
	ui.compactToolbar.AddChild(button("▷ 全部继续", func() { ui.setQueuePaused(false) }))
	ui.compactToolbar.AddChild(button("清空已完成", ui.clearFinished))
	ui.queueSummary = row(1)
	summaryCard := row(1)
	summaryCard.SetBorder(unison.NewLineBorder(desktopLine, geom.NewUniformSize(8), geom.NewUniformInsets(1), false))
	surface(summaryCard, desktopCard, 8)
	summaryCard.AddChild(queueHeading)
	summaryCard.AddChild(scroll(ui.queueSummary))
	ui.fileView.AddChild(summaryCard)
	ui.queueView, ui.queueRows = row(1), row(1)
	fill(ui.queueView, true)
	ui.queueToolbar = row(5)
	fill(ui.queueToolbar, false)
	ui.queueView.AddChild(caption("传输任务", iconClock))
	ui.queueView.AddChild(ui.queueToolbar)
	ui.queueView.AddChild(scroll(ui.queueRows))
	window.SetContentRect(geom.NewRect(65, 55, 1350, 760))
	ui.display()
	go func() {
		clients, checked := readSessions(ui.config, ui.address)
		unison.InvokeTask(func() {
			if !window.IsValid() {
				return
			}
			ui.checking = false
			ui.loginButton.SetEnabled(true)
			ui.loginNote.SetTitle("")
			if !checked {
				ui.loginNote.SetTitle("有会话暂时无法验证，请检查前台地址或重新登录。")
			}
			for _, client := range clients {
				ui.addAccount(client)
			}
			ui.display()
		})
	}()
	return ui, nil
}

func (ui *desktopUI) display() {
	ui.closeAccountPopup()
	if ui.current == nil && ui.accountMenu != nil {
		ui.header.RemoveAllChildren()
		ui.accountMenu, ui.accountOptions = nil, nil
		surface(ui.header, desktopCard, 0)
	}
	if ui.current != nil && ui.accountMenu == nil {
		brand := caption("Codex CLI Web", "")
		brand.Drawable = brandMark()
		ui.header.AddChild(brand)
		ui.fileTab = flatButton("文件传输", iconFolder, func() { ui.showingQueue, ui.signingIn = false, false; ui.display() })
		ui.taskTab = flatButton("传输任务", iconClock, func() { ui.showingQueue, ui.signingIn = true, false; ui.display() })
		ui.settingsTab = flatButton("设置", iconGear, ui.showSettings)
		ui.header.AddChild(ui.fileTab)
		ui.header.AddChild(ui.taskTab)
		ui.header.AddChild(ui.settingsTab)
		spacer := row(1)
		fill(spacer, false)
		ui.enableTitleDrag(spacer)
		ui.header.AddChild(spacer)
		selectAccount := unison.NewPopupMenu[string]()
		selectAccount.BackgroundInk, selectAccount.OnBackgroundInk, selectAccount.EdgeInk = desktopCard, desktopText, desktopLine
		selectAccount.CornerRadius = geom.NewUniformSize(7)
		selectAccount.VMargin = 5
		ui.accountMenu = selectAccount
		selectAccount.SelectionChangedCallback = func(menu *unison.PopupMenu[string]) {
			if ui.selectingAccount {
				return
			}
			name, ok := menu.Selected()
			if !ok {
				return
			}
			if name == "登录其它账号" {
				ui.signingIn = true
				ui.loginNote.SetTitle("")
				ui.display()
				return
			}
			for _, account := range ui.accounts {
				if account.client.account.Username == name {
					ui.current = account
					ui.signingIn = false
					ui.display()
					break
				}
			}
		}
		ui.accountBar = row(4)
		ui.accountToggle = button("账号", ui.openAccountPopup)
		ui.accountToggle.Drawable = graphic(iconUser, "#111827", 17)
		ui.accountToggle.CornerRadius = geom.NewUniformSize(9)
		ui.accountBar.AddChild(ui.accountToggle)
		ui.accountBar.AddChild(flatButton("", iconGear, ui.showSettings))
		ui.accountBar.AddChild(flatButton("", iconHelp, ui.showHelp))
		ui.accountBar.AddChild(ui.windowControls())
		ui.header.AddChild(ui.accountBar)
	}
	if ui.current != nil {
		surface(ui.header, unison.RGB(247, 249, 252), 0)
		activeTab(ui.fileTab, !ui.signingIn && !ui.showingQueue)
		activeTab(ui.taskTab, !ui.signingIn && ui.showingQueue)
		var choices []string
		selection := ui.current.client.account.Username
		if ui.signingIn {
			selection = "正在登录其它账号"
			choices = append(choices, selection)
		}
		for _, account := range ui.accounts {
			choices = append(choices, account.client.account.Username)
		}
		choices = append(choices, "登录其它账号")
		ui.selectingAccount = true
		if !slices.Equal(ui.accountOptions, choices) {
			ui.accountMenu.RemoveAllItems()
			for _, name := range choices {
				ui.accountMenu.AddItem(name)
			}
			ui.accountOptions = choices
		}
		ui.accountMenu.Select(selection)
		ui.selectingAccount = false
		ui.accountToggle.SetTitle(ui.current.client.account.Username + "  ⌄")
	}
	swapBody := func(view *unison.Panel) {
		if ui.shownBody == view {
			return
		}
		ui.body.RemoveAllChildren()
		ui.body.AddChild(view)
		ui.shownBody = view
	}
	if ui.current == nil || ui.signingIn {
		ui.header.RemoveFromParent()
		if ui.loginHeader.Parent() == nil {
			ui.contents.AddChildAtIndex(ui.loginHeader, 0)
		}
		if ui.signingIn && ui.accountMenu.Parent() != ui.loginAccount {
			ui.loginAccount.AddChild(ui.accountMenu)
		}
		ui.applyLoginDesign()
		swapBody(ui.loginForm)
		ui.contents.MarkForLayoutAndRedraw()
		return
	}
	ui.loginHeader.RemoveFromParent()
	if ui.header.Parent() == nil {
		ui.contents.AddChildAtIndex(ui.header, 0)
	}
	ui.accountMenu.RemoveFromParent()
	ui.contents.SetLayout(workspaceLayout{ui: ui})
	ui.contents.SetBorder(nil)
	ui.body.SetLayout(&unison.FlexLayout{Columns: 1})
	surface(ui.contents, desktopBackground, 0)
	if ui.showingQueue {
		swapBody(ui.queueView)
		ui.drawQueue()
	} else {
		surface(ui.contents, desktopBackground, 0)
		swapBody(ui.fileView)
		ui.remoteSlot.RemoveAllChildren()
		if ui.current.selected.ID == "" {
			ui.remoteSlot.AddChild(label("该账号未绑定运行环境"))
		} else {
			account := ui.current
			environments := unison.NewPopupMenu[environment]()
			for _, env := range account.client.account.Environments {
				environments.AddItem(env)
			}
			environments.Select(account.selected)
			environments.SelectionChangedCallback = func(menu *unison.PopupMenu[environment]) {
				if env, ok := menu.Selected(); ok {
					account.selected = env
					ui.display()
				}
			}
			if len(account.client.account.Environments) > 1 {
				ui.remoteSlot.AddChild(environments)
			}
			pane := ui.remotePane(account)
			ui.remoteSlot.AddChild(pane.panel)
			if !pane.loaded {
				ui.loadPane(pane, account, account.selected, "", true)
			}
		}
		if !ui.local.loaded {
			ui.loadPane(ui.local, nil, environment{}, ui.local.directory, true)
		}
		ui.drawQueue()
	}
	ui.contents.MarkForLayoutAndRedraw()
}

func (ui *desktopUI) showSettings() {
	unison.QuestionDialog("当前传输配置", "前台地址  "+ui.address+"\n使用启动参数 -url 可指定其它前台地址。")
}

func (ui *desktopUI) showHelp() {
	unison.QuestionDialog("Codex CLI Web", "使用前台 Web 账号登录，登录后可在本地目录与服务器目录之间传输文件。")
}

func (ui *desktopUI) enqueueFromToolbar() {
	for _, picked := range ui.local.marked {
		if picked {
			ui.enqueueSelected(true)
			return
		}
	}
	if ui.current != nil && ui.current.selected.ID != "" {
		for _, picked := range ui.remotePane(ui.current).marked {
			if picked {
				ui.enqueueSelected(false)
				return
			}
		}
	}
	ui.notice.SetTitle("请先从本地或服务器目录中勾选要传输的文件。")
}

func (ui *desktopUI) clearFinished() {
	ui.tasks = slices.DeleteFunc(ui.tasks, func(task *queuedTask) bool { return task.state == "已完成" })
	ui.drawQueue()
}

func (ui *desktopUI) addAccount(client *webClient) {
	for _, view := range ui.accounts {
		if view.client.account.ID == client.account.ID {
			for _, task := range ui.tasks {
				if task.client == view.client && task.state == "排队" {
					task.state = "已取消"
				}
			}
			view.client = client
			view.panes = make(map[string]*filePane)
			ui.current = view
			return
		}
	}
	view := &accountView{client: client, panes: make(map[string]*filePane)}
	if len(client.account.Environments) != 0 {
		view.selected = client.account.Environments[0]
	}
	ui.accounts = append(ui.accounts, view)
	ui.current = view
}

func (ui *desktopUI) login() {
	if ui.checking || ui.updating {
		return
	}
	username, password := strings.TrimSpace(ui.username.Text()), ui.password.Text()
	if username == "" || password == "" {
		ui.loginNote.SetTitle("请输入账号和密码。")
		return
	}
	ui.updating = true
	ui.password.SetText("")
	ui.loginButton.SetEnabled(false)
	ui.loginNote.SetTitle("正在登录…")
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		client, err := loginWeb(ctx, ui.address, username, password)
		unison.InvokeTask(func() {
			if !ui.window.IsValid() {
				return
			}
			ui.updating = false
			ui.loginButton.SetEnabled(true)
			if err != nil {
				ui.loginNote.SetTitle(err.Error())
				return
			}
			ui.username.SetText("")
			ui.addAccount(client)
			ui.signingIn = false
			ui.showingQueue = false
			ui.persistSessions()
			ui.display()
		})
	}()
}

func (ui *desktopUI) persistSessions() {
	clients := make([]*webClient, 0, len(ui.accounts))
	for _, account := range ui.accounts {
		clients = append(clients, account.client)
	}
	if err := saveSessions(ui.config, clients); err != nil {
		ui.notice.SetTitle("登录仅保留在当前窗口：" + err.Error())
	}
}

func (ui *desktopUI) logout() {
	account := ui.current
	if account == nil {
		return
	}
	for _, task := range ui.tasks {
		if task.client != account.client {
			continue
		}
		if task.cancel != nil {
			task.cancel()
		}
		if task.state == "排队" {
			task.state = "已取消"
		}
	}
	ui.accounts = slices.DeleteFunc(ui.accounts, func(item *accountView) bool { return item == account })
	ui.current = nil
	ui.signingIn = false
	if len(ui.accounts) > 0 {
		ui.current = ui.accounts[0]
	}
	ui.persistSessions()
	ui.display()
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		_ = account.client.fileAction(ctx, "", "/api/logout", nil)
	}()
}

func localFiles(directory string) ([]fileInfo, error) {
	entries, err := os.ReadDir(directory)
	if err != nil {
		return nil, err
	}
	var files []fileInfo
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			continue
		}
		files = append(files, fileInfo{Name: entry.Name(), Path: entry.Name(), Directory: info.IsDir(), Size: info.Size(), Modified: info.ModTime().Format("2006-01-02 15:04"), Unsupported: !info.IsDir() && !info.Mode().IsRegular()})
	}
	return files, nil
}

func (ui *desktopUI) remotePane(account *accountView) *filePane {
	env := account.selected
	if account.panes[env.ID] == nil {
		account.panes[env.ID] = ui.newPane(account, env)
	}
	return account.panes[env.ID]
}

func (ui *desktopUI) newPane(account *accountView, env environment) *filePane {
	pane := &filePane{panel: row(1), rows: row(1), address: field(), marked: make(map[string]bool)}
	pane.rows.SetLayout(&unison.FlexLayout{Columns: 1, VSpacing: 1})
	fill(pane.panel, true)
	pane.panel.SetBorder(unison.NewCompoundBorder(unison.NewLineBorder(desktopLine, geom.NewUniformSize(10), geom.NewUniformInsets(1), false), unison.NewEmptyBorder(geom.NewUniformInsets(9))))
	surface(pane.panel, desktopCard, 10)
	name, symbol := "本地目录", iconComputer
	if account != nil {
		name, symbol = "服务器目录", iconServer
	}
	heading := designRow([]float32{1}, 42)
	heading.SetBorder(unison.NewEmptyBorder(geom.Insets{Left: 10, Top: 7}))
	surface(heading, desktopStrip, 7)
	heading.AddChild(caption(name, symbol))
	pane.panel.AddChild(heading)
	navigation, actions := row(7), row(6)
	fill(navigation, false)
	up := func() {
		parent := filepath.Dir(pane.directory)
		if account != nil {
			parent = path.Dir(pane.directory)
			if parent == "." {
				parent = ""
			}
		}
		if parent != pane.directory {
			ui.loadPane(pane, account, env, parent, false)
		}
	}
	goHistory := func(from, to *[]string) {
		if len(*from) == 0 {
			return
		}
		last := len(*from) - 1
		target := (*from)[last]
		*from = (*from)[:last]
		*to = append(*to, pane.directory)
		ui.loadPane(pane, account, env, target, true)
	}
	navigation.AddChild(button("←", func() { goHistory(&pane.previous, &pane.next) }))
	navigation.AddChild(button("→", func() { goHistory(&pane.next, &pane.previous) }))
	navigation.AddChild(button("↑", up))
	navigation.AddChild(pathInput(pane.address))
	goTo := flatButton("", "M6 9l6 6 6-6", func() {
		address := strings.TrimSpace(pane.address.Text())
		if account != nil {
			address = strings.TrimPrefix(address, "/")
			if address != "" && !portable(address) {
				ui.notice.SetTitle("远程路径无效")
				return
			}
		} else if !filepath.IsAbs(address) {
			ui.notice.SetTitle("请输入本地绝对路径")
			return
		}
		ui.loadPane(pane, account, env, address, false)
	})
	goTo.Tooltip = unison.NewTooltipWithText("前往输入的路径")
	navigation.AddChild(goTo)
	refresh := flatButton("", iconRefresh, func() { ui.loadPane(pane, account, env, pane.directory, true) })
	refresh.Tooltip = unison.NewTooltipWithText("刷新")
	navigation.AddChild(refresh)
	if account == nil {
		pickDirectory := flatButton("", iconNewDir, func() {
			dialog := unison.NewOpenDialog()
			dialog.SetCanChooseFiles(false)
			dialog.SetCanChooseDirectories(true)
			if dialog.RunModal() && len(dialog.Paths()) == 1 {
				ui.loadPane(pane, nil, env, dialog.Paths()[0], false)
			}
		})
		pickDirectory.Tooltip = unison.NewTooltipWithText("选择本地目录")
		navigation.AddChild(pickDirectory)
	}
	actions.AddChild(flatButton("新建文件夹", iconNewDir, func() { ui.edit(pane, account, env, fileInfo{}, "新建目录") }))
	actions.AddChild(flatButton("新建文件", iconNewFile, func() { ui.edit(pane, account, env, fileInfo{}, "新建文件") }))
	transfer, symbol := "上传", iconUpload
	if account != nil {
		transfer, symbol = "下载", iconDownload
	}
	actions.AddChild(flatButton(transfer, symbol, func() {
		for _, entry := range pane.entries {
			if pane.marked[entry.Path] {
				ui.enqueue(pane, account, env, entry)
			}
		}
	}))
	pane.panel.AddChild(navigation)
	selected := func(action string) {
		for _, entry := range pane.entries {
			if pane.marked[entry.Path] {
				ui.edit(pane, account, env, entry, action)
				return
			}
		}
		ui.notice.SetTitle("请先勾选一个文件或目录。")
	}
	actions.AddChild(flatButton("删除", iconTrash, func() { selected("删除") }))
	actions.AddChild(flatButton("重命名", iconPencil, func() { selected("重命名") }))
	pane.panel.AddChild(actions)
	pane.panel.AddChild(scroll(pane.rows))
	return pane
}

func (ui *desktopUI) loadPane(pane *filePane, account *accountView, env environment, directory string, preserveHistory bool) {
	if pane.loading {
		return
	}
	pane.loading = true
	go func() {
		var entries []fileInfo
		var err error
		if account == nil {
			entries, err = localFiles(directory)
		} else {
			ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
			defer cancel()
			entries, err = account.client.files(ctx, env.ID, directory)
		}
		unison.InvokeTask(func() {
			if !ui.window.IsValid() {
				return
			}
			pane.loading = false
			if err != nil && len(entries) == 0 {
				ui.notice.SetTitle(err.Error())
				return
			}
			if err != nil {
				ui.notice.SetTitle(err.Error())
			}
			if directory != pane.directory && !preserveHistory {
				pane.previous = append(pane.previous, pane.directory)
				pane.next = nil
			}
			if directory != pane.directory {
				pane.marked = make(map[string]bool)
			}
			pane.directory, pane.entries, pane.loaded = directory, entries, true
			ui.drawPane(pane, account, env)
		})
	}()
}

func (ui *desktopUI) drawPane(pane *filePane, account *accountView, env environment) {
	address := pane.directory
	if account != nil {
		address = "/" + address
	}
	pane.address.SetText(address)
	pane.rows.RemoveAllChildren()
	header := designRow(directoryColumns, 35)
	surface(header, unison.RGB(245, 247, 250), 5)
	all := designCheck()
	all.State = check.On
	for _, entry := range pane.entries {
		if !entry.Unsupported && !pane.marked[entry.Path] {
			all.State = check.Off
			break
		}
	}
	if len(pane.entries) == 0 {
		all.State = check.Off
		all.SetEnabled(false)
	}
	all.ClickCallback = func() {
		for _, entry := range pane.entries {
			if !entry.Unsupported {
				pane.marked[entry.Path] = all.State == check.On
			}
		}
		ui.drawPane(pane, account, env)
	}
	header.AddChild(all)
	for _, name := range []string{"名称", "大小", "类型", "修改时间"} {
		header.AddChild(tableText(name))
	}
	pane.rows.AddChild(header)
	slices.SortStableFunc(pane.entries, func(a, b fileInfo) int {
		if a.Directory != b.Directory {
			if a.Directory {
				return -1
			}
			return 1
		}
		return strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	for index, entry := range pane.entries {
		line := designRow(directoryColumns, 31)
		if pane.marked[entry.Path] {
			surface(line, selectionColor, 5)
		} else if index%2 != 0 {
			surface(line, unison.RGB(248, 250, 253), 4)
		}
		box := designCheck()
		box.SetEnabled(!entry.Unsupported)
		if pane.marked[entry.Path] {
			box.State = check.On
		}
		box.ClickCallback = func() { pane.marked[entry.Path] = box.State == check.On; ui.drawPane(pane, account, env) }
		line.AddChild(box)
		item := button("", func() {
			if entry.Unsupported {
				return
			}
			if entry.Directory {
				directory := entry.Path
				if account == nil {
					directory = filepath.Join(pane.directory, directory)
				}
				ui.loadPane(pane, account, env, directory, false)
				return
			}
			pane.marked[entry.Path] = !pane.marked[entry.Path]
			ui.drawPane(pane, account, env)
		})
		item.HideBase, item.HAlign, item.VMargin, item.HMargin = true, align.Start, 4, 0
		item.Font = unison.SystemFont.Face().Font(13)
		item.Drawable = graphic(iconFile, "#344155", 17)
		if entry.Directory {
			item.Drawable = folderIcon(19)
		}
		item.SetTitle(shorten(entry.Name, 27))
		menu := func(_ geom.Point) unison.Menu { return ui.fileMenu(pane, account, env, entry) }
		item.ContextMenuCallback = menu
		line.AddChild(item)
		kind, size := "文件", byteLabel(entry.Size)
		if entry.Directory {
			kind, size = "文件夹", "—"
		}
		if entry.Unsupported {
			kind = "链接或特殊文件"
		}
		modified := strings.Replace(entry.Modified, "T", " ", 1)
		if modified == "" {
			modified = "—"
		}
		for _, value := range []string{size, kind, shorten(modified, 16)} {
			cell := tableText(value)
			cell.ContextMenuCallback = menu
			line.AddChild(cell)
		}
		line.ContextMenuCallback = menu
		pane.rows.AddChild(line)
	}
	if len(pane.entries) == 0 {
		pane.rows.AddChild(label("此目录为空"))
	}
	pane.panel.MarkForLayoutAndRedraw()
}

func (ui *desktopUI) enqueueSelected(upload bool) {
	if ui.current == nil || ui.current.selected.ID == "" {
		return
	}
	pane, account, env := ui.local, ui.current, ui.current.selected
	if upload {
		account = nil
	} else {
		pane = ui.remotePane(account)
	}
	marked := false
	for _, entry := range pane.entries {
		if pane.marked[entry.Path] {
			ui.enqueue(pane, account, env, entry)
			marked = true
		}
	}
	if !marked {
		ui.notice.SetTitle("请先勾选要传输的文件或目录。")
	}
}

func shorten(value string, length int) string {
	characters := []rune(value)
	if len(characters) <= length {
		return value
	}
	return string(characters[:length-1]) + "…"
}

func (ui *desktopUI) fileMenu(pane *filePane, account *accountView, env environment, entry fileInfo) unison.Menu {
	if entry.Unsupported {
		return nil
	}
	factory := unison.DefaultMenuFactory()
	menu := factory.NewMenu(810, "文件操作", nil)
	add := func(id int, title string, action func()) {
		menu.InsertItem(-1, factory.NewItem(id, title, unison.KeyBinding{}, nil, func(unison.MenuItem) { action() }))
	}
	verb := "上传到服务器当前目录"
	if account != nil {
		verb = "下载到本地当前目录"
	}
	add(811, verb, func() { ui.enqueue(pane, account, env, entry) })
	add(812, "重命名", func() { ui.edit(pane, account, env, entry, "重命名") })
	add(813, "删除", func() { ui.edit(pane, account, env, entry, "删除") })
	add(814, "选择／取消选择", func() { pane.marked[entry.Path] = !pane.marked[entry.Path]; ui.drawPane(pane, account, env) })
	return menu
}

func askName(title, value string) (string, bool) {
	form := row(1)
	input := field()
	input.SetText(value)
	input.SetMinimumTextWidthUsing("请输入文件或文件夹名称                       ")
	form.AddChild(label(title))
	form.AddChild(input)
	dialog, err := unison.NewDialog(nil, nil, form, []*unison.DialogButtonInfo{unison.NewCancelButtonInfo(), {Title: "确定", ResponseCode: unison.ModalResponseOK, KeyCodes: []unison.KeyCode{unison.KeyReturn}}})
	if err != nil {
		return "", false
	}
	input.RequestFocus()
	if dialog.RunModal() != unison.ModalResponseOK {
		return "", false
	}
	return strings.TrimSpace(input.Text()), true
}

func (ui *desktopUI) edit(pane *filePane, account *accountView, env environment, entry fileInfo, action string) {
	var name string
	if action == "删除" {
		if unison.YesNoDialog("删除 "+entry.Name+"？", "确认后执行。远程文件将移入回收站。") != unison.ModalResponseOK {
			return
		}
	} else {
		var ok bool
		name, ok = askName(action, entry.Name)
		if !ok {
			return
		}
		if !portable(name) || strings.Contains(name, "/") {
			ui.notice.SetTitle("名称无效")
			return
		}
		if name == entry.Name {
			return
		}
	}
	directory := pane.directory
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		var err error
		if account != nil {
			location := path.Join(directory, name)
			switch action {
			case "新建目录":
				err = account.client.fileAction(ctx, env.ID, "/api/files/folder", map[string]string{"path": location})
			case "新建文件":
				err = account.client.uploadFile(ctx, env.ID, location, 0, strings.NewReader(""))
			case "重命名":
				err = account.client.fileAction(ctx, env.ID, "/api/files/rename", map[string]string{"source": entry.Path, "destination": location})
			case "删除":
				err = account.client.fileAction(ctx, env.ID, "/api/files/trash", map[string]string{"path": entry.Path})
			}
		} else {
			var local *os.Root
			local, err = os.OpenRoot(directory)
			if err == nil {
				defer local.Close()
				switch action {
				case "新建目录":
					err = local.Mkdir(name, 0700)
				case "新建文件":
					var file *os.File
					file, err = local.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
					if err == nil {
						err = file.Close()
					}
				case "重命名":
					if _, err = local.Lstat(name); errors.Is(err, fs.ErrNotExist) {
						err = local.Rename(entry.Name, name)
					} else if err == nil {
						err = fs.ErrExist
					}
				case "删除":
					err = local.RemoveAll(entry.Name)
				}
			}
		}
		unison.InvokeTask(func() {
			if !ui.window.IsValid() {
				return
			}
			if err != nil {
				ui.notice.SetTitle(action + "失败：" + err.Error())
				return
			}
			ui.notice.SetTitle(action + "完成")
			if pane.directory == directory {
				ui.loadPane(pane, account, env, directory, true)
			}
		})
	}()
}

func (ui *desktopUI) enqueue(pane *filePane, account *accountView, env environment, entry fileInfo) {
	if entry.Unsupported || ui.current == nil {
		return
	}
	upload := account == nil
	if upload {
		account = ui.current
		env = account.selected
	}
	if env.ID == "" {
		ui.notice.SetTitle("请先选择运行环境。")
		return
	}
	remote := ui.remotePane(account)
	if !upload {
		remote = pane
	}
	if !remote.loaded || !ui.local.loaded {
		ui.notice.SetTitle("请等待两侧目录读取完成。")
		return
	}
	entry.Path = entry.Name
	ui.tasks = append(ui.tasks, &queuedTask{transferTask: transferTask{client: account.client, environment: env.ID,
		local: ui.local.directory, remote: remote.directory, entry: entry, upload: upload, gate: &transferGate{}}, state: "排队"})
	ui.notice.SetTitle("已加入传输队列：" + entry.Name)
	ui.runQueue()
	ui.drawQueue()
}

func (ui *desktopUI) setQueuePaused(paused bool) {
	ui.paused = paused
	for _, item := range ui.tasks {
		if item.gate != nil {
			item.gate.set(paused || item.manualPause)
		}
	}
	if paused {
		ui.notice.SetTitle("传输在当前文件结束后暂停。")
	}
	ui.runQueue()
	ui.drawQueue()
}

func (ui *desktopUI) runQueue() {
	if ui.busy || ui.paused {
		return
	}
	for _, task := range ui.tasks {
		if task.state != "排队" || task.manualPause {
			continue
		}
		ctx, cancel := context.WithCancel(context.Background())
		task.cancel, task.state, ui.busy = cancel, "传输中", true
		task.started = time.Now()
		go func() {
			err := task.run(ctx, func(progress transferProgress) {
				unison.InvokeTask(func() {
					if ui.window.IsValid() {
						task.progress = progress
						ui.drawQueue()
					}
				})
			})
			cancel()
			unison.InvokeTask(func() {
				if !ui.window.IsValid() {
					return
				}
				ui.busy, task.cancel, task.state = false, nil, "已完成"
				if err != nil {
					task.state, task.problem = "失败", err.Error()
					if errors.Is(err, context.Canceled) {
						task.state = "已取消"
					}
				}
				if task.upload {
					for _, account := range ui.accounts {
						if account.client == task.client {
							if pane := account.panes[task.environment]; pane != nil && pane.directory == task.remote {
								ui.loadPane(pane, account, environment{ID: task.environment}, pane.directory, true)
							}
						}
					}
				} else if ui.local.directory == task.local {
					ui.loadPane(ui.local, nil, environment{}, task.local, true)
				}
				ui.notice.SetTitle(task.state + "：" + task.entry.Name)
				ui.runQueue()
				ui.drawQueue()
			})
		}()
		return
	}
}

func byteLabel(n int64) string {
	if n < 1024 {
		return fmt.Sprintf("%d B", n)
	}
	if n < 1024*1024 {
		return fmt.Sprintf("%.1f KiB", float64(n)/1024)
	}
	return fmt.Sprintf("%.1f MiB", float64(n)/(1024*1024))
}

func (ui *desktopUI) drawQueue() {
	targetRows, tasks := ui.queueRows, ui.tasks
	queueTitle := fmt.Sprintf("传输队列 (%d)", ui.compactQueueCount())
	ui.queueCaption.SetTitle(queueTitle)
	if len(tasks) > 1 && ui.compactToolbar.Parent() == nil {
		ui.queueCaption.Parent().AddChild(ui.compactToolbar)
	} else if len(tasks) <= 1 {
		ui.compactToolbar.RemoveFromParent()
	}
	if !ui.showingQueue {
		targetRows = ui.queueSummary
		tasks = slices.Clone(ui.tasks)
		slices.SortStableFunc(tasks, func(a, b *queuedTask) int {
			rank := func(t *queuedTask) int {
				if t.state == "传输中" {
					return 0
				}
				if t.state == "排队" {
					return 1
				}
				return 2
			}
			return rank(a) - rank(b)
		})
		tasks = tasks[:min(3, len(tasks))]
	}
	if ui.showingQueue {
		ui.drawTaskToolbar()
	}
	targetRows.RemoveAllChildren()
	addCells := func(line *unison.Panel, cells []unison.Paneler) {
		for _, cell := range cells {
			line.AddChild(cell)
		}
	}
	if ui.showingQueue {
		headings := designRow(taskColumns, 49)
		fill(headings, false)
		headings.SetBorder(unison.NewEmptyBorder(geom.NewUniformInsets(10)))
		surface(headings, unison.RGB(236, 241, 249), 8)
		var cells []unison.Paneler
		for _, title := range []string{"队列名称", "方向", "进度", "传输统计（文件 / 目录）", "传输大小", "状态 / 操作"} {
			cells = append(cells, label(title))
		}
		addCells(headings, cells)
		targetRows.AddChild(headings)
	}
	for _, task := range tasks {
		direction, color, target := "下载", unison.RGB(6, 150, 39), task.local
		badge := unison.RGB(223, 243, 226)
		if task.upload {
			direction, color, target = "上传", unison.RGB(220, 22, 27), "/"+task.remote
			badge = unison.RGB(252, 224, 226)
		}
		if ui.showingQueue && !ui.queueMatches(task, ui.queueFilter) {
			continue
		}
		p := task.progress
		percentage := 0
		if p.totalBytes > 0 {
			percentage = int(100 * p.bytes / p.totalBytes)
		} else if p.totalFiles+p.totalDirectories > 0 {
			percentage = 100 * (p.files + p.directories) / (p.totalFiles + p.totalDirectories)
		}
		height := float32(76)
		columns := taskColumns
		if !ui.showingQueue {
			columns = []float32{.101, .286, .198, .139, .155, .121}
			if ui.compactQueueCount() <= 1 {
				columns = []float32{.245, .073, .251, .025, .31, .096}
				height = 51
			}
		}
		line, meter, status := centeredRow(columns, height), row(1), row(3)
		fill(line, false)
		line.SetBorder(unison.NewEmptyBorder(geom.NewUniformInsets(10)))
		tint := unison.RGB(241, 248, 242)
		if task.upload {
			tint = unison.RGB(252, 242, 243)
		}
		if task.state == "已完成" && ui.showingQueue || !ui.showingQueue && ui.compactQueueCount() <= 1 {
			tint = desktopCard
		}
		surface(line, tint, 8)
		percent := label(fmt.Sprintf("%d%%", percentage))
		percent.OnBackgroundInk = color
		percent.SetTitle(fmt.Sprintf("%d%%", percentage))
		meterColor := color
		if task.state == "已完成" && ui.showingQueue {
			meterColor = unison.RGB(8, 149, 33)
		}
		if !ui.showingQueue && ui.compactQueueCount() <= 1 {
			meterColor = desktopAccent
			meter.SetLayout(columnsLayout{widths: []float32{.21, .79}, height: 24, center: true})
		}
		percent.OnBackgroundInk = meterColor
		percent.SetTitle(fmt.Sprintf("%d%%", percentage))
		meter.AddChild(percent)
		meter.AddChild(progressTrack(float32(percentage)/100, meterColor))
		indicators := row(1)
		indicator := label(direction)
		indicator.OnBackgroundInk = color
		indicator.HAlign = align.Middle
		indicator.SetBorder(unison.NewEmptyBorder(geom.Insets{Left: 10, Right: 10, Top: 5, Bottom: 5}))
		indicator.DrawCallback = func(canvas *unison.Canvas, rect geom.Rect) {
			canvas.DrawRoundedRect(rect, geom.NewUniformSize(8), badge.Paint(canvas, rect, paintstyle.Fill))
			indicator.DefaultDraw(canvas, rect)
		}
		indicator.SetTitle(direction)
		indicators.AddChild(indicator)
		state := task.state
		if state == "排队" && ui.paused {
			state = "等待继续"
		}
		if task.manualPause && (task.state == "排队" || task.state == "传输中") {
			state = "已暂停"
		}
		if ui.showingQueue || ui.compactQueueCount() > 1 {
			stateBadge := tableText(state)
			stateBadge.HAlign = align.Middle
			stateBadge.SetBorder(unison.NewEmptyBorder(geom.Insets{Top: 5, Left: 6, Right: 6, Bottom: 5}))
			if ui.showingQueue {
				stateBadge.DrawCallback = func(canvas *unison.Canvas, rect geom.Rect) {
					background := badge
					if task.state == "已完成" {
						background = unison.RGB(237, 240, 244)
					}
					canvas.DrawRoundedRect(rect, geom.NewUniformSize(7), background.Paint(canvas, rect, paintstyle.Fill))
					stateBadge.DefaultDraw(canvas, rect)
				}
			}
			status.AddChild(stateBadge)
		}
		if task.state == "排队" || task.state == "传输中" {
			symbol := "Ⅱ"
			if task.manualPause {
				symbol = "▶"
			}
			pauseIcon := "M9 5v14 M15 5v14"
			if symbol == "▶" {
				pauseIcon = "M7 4l14 8L7 20z"
			}
			status.AddChild(flatButton("", pauseIcon, func() {
				task.manualPause = !task.manualPause
				task.gate.set(ui.paused || task.manualPause)
				ui.runQueue()
				ui.drawQueue()
			}))
			status.AddChild(flatButton("", "M5 5l14 14 M19 5L5 19", func() {
				if task.cancel != nil {
					task.cancel()
				} else {
					task.state = "已取消"
					ui.drawQueue()
				}
			}))
		}
		identity := row(1)
		identity.SetLayout(&unison.FlexLayout{Columns: 1, VSpacing: 3})
		fill(identity, false)
		symbol := iconFile
		if task.entry.Directory {
			symbol = iconFolder
		}
		identity.AddChild(caption(shorten(task.entry.Name, 28), symbol))
		origin := "/" + path.Join(task.remote, task.entry.Name)
		if task.upload {
			origin = filepath.Join(task.local, task.entry.Name)
		}
		route := label(shorten(origin+"  →  "+target, 48))
		route.Font = unison.SystemFont.Face().Font(10.5)
		route.OnBackgroundInk = unison.RGB(87, 100, 120)
		route.SetTitle(shorten(origin+"  →  "+target, 48))
		identity.AddChild(route)
		counts := row(1)
		counts.AddChild(label(fmt.Sprintf("%d / %d 个文件", p.files, p.totalFiles)))
		counts.AddChild(label(fmt.Sprintf("%d / %d 个目录", p.directories, p.totalDirectories)))
		var cells []unison.Paneler
		bytes := tableText(byteLabel(p.bytes) + " / " + byteLabel(p.totalBytes))
		switch {
		case ui.showingQueue:
			cells = []unison.Paneler{identity, indicators, meter, counts, bytes, status}
		case ui.compactQueueCount() <= 1:
			transferSize := bytes.Text.String()
			elapsed := time.Since(task.started).Seconds()
			if state == "传输中" && !task.started.IsZero() && elapsed >= 1 && p.bytes > 0 && p.bytes < p.totalBytes {
				rate := float64(p.bytes) / elapsed
				remaining := time.Duration(float64(p.totalBytes-p.bytes)/rate) * time.Second
				transferSize += "  ·  " + byteLabel(int64(rate)) + "/s  ·  剩余 " + remaining.String()
			}
			cells = []unison.Paneler{caption(shorten(task.entry.Name, 28), iconFile), tableText(state), meter, row(1), tableText(transferSize), status}
		default:
			cells = []unison.Paneler{indicators, identity, meter, counts, bytes, status}
		}
		addCells(line, cells)
		targetRows.AddChild(line)
		if task.problem != "" {
			targetRows.AddChild(label(task.problem))
		}
	}
	targetRows.MarkForLayoutAndRedraw()
	ui.fileView.MarkForLayoutAndRedraw()
	ui.contents.MarkForLayoutAndRedraw()
}
