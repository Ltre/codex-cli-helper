package main

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/toolbox/v2/uti"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
	"github.com/richardwilkes/unison/enums/behavior"
	"github.com/richardwilkes/unison/enums/check"
	"github.com/richardwilkes/unison/enums/mod"
	"github.com/richardwilkes/unison/enums/paintstyle"
)

type accountView struct {
	client              *webClient
	selected            environment
	panes               map[string]*filePane
	readingEnvironments bool
	latestEnvironments  []environment
}

type filePane struct {
	panel, rows         *unison.Panel
	viewport            *unison.ScrollPanel
	refreshing          bool
	navigationVersion   uint64
	address             *unison.Field
	directory           string
	entries             []fileInfo
	entryViews          map[string]paneEntryView
	renderedGrid        bool
	marked              map[string]bool
	anchor              string
	selectAll, deselect *unison.Button
	previous, next      []string
	loading, loaded     bool
	grid                bool
	sortColumn          int
	sortDescending      bool
	tableHeader         *unison.Panel
	tableAll            *unison.CheckBox
	refresh, pickFolder *unison.Button
	directorySizes      map[string]directoryMeasurement
	directorySizeLabels map[string]*unison.Label
}

type queuedTask struct {
	transferTask
	progress       transferProgress
	state, problem string
	cancel         context.CancelFunc
	manualPause    bool
	discarded      bool
	started        time.Time
}

type desktopUI struct {
	update                                                                                      updateStatus
	lastWorkspace                                                                               workspacePreferences
	manualSelection                                                                             bool
	restoreIncomplete                                                                           bool
	localHome, localScope                                                                       string
	localFolders                                                                                map[string]string
	directorySizeJob                                                                            *directorySizeJob
	pausedAccounts                                                                              map[accountKey]bool
	overlay, dialog, queueCard, queueContent, queueStrip                                        *unison.Panel
	queueCollapsed                                                                              bool
	queueSummaryLine                                                                            *unison.Button
	restoreFrame                                                                                *geom.Rect
	maximizeKeys                                                                                []*unison.Button
	popupAnchor                                                                                 *geom.Point
	popupButton                                                                                 *unison.Button
	thumbnailCache                                                                              map[string]*unison.Image
	thumbnailPending                                                                            map[string]bool
	window                                                                                      *unison.Window
	address, config                                                                             string
	dataDir                                                                                     string
	endpointSettings                                                                            endpointSettings
	contents, header, body, loginForm, fileView, queueView, remoteSlot, queueRows, queueSummary *unison.Panel
	username, password                                                                          *unison.Field
	loginNote, notice                                                                           *unison.Label
	noticeDetails                                                                               *unison.Button
	directoryProblem                                                                            string
	loginHeading                                                                                *unison.Label
	loginButton                                                                                 *unison.Button
	accounts                                                                                    []*accountView
	current                                                                                     *accountView
	local                                                                                       *filePane
	tasks                                                                                       []*queuedTask
	showingQueue, signingIn, checking, updating                                                 bool
	queueFilter                                                                                 string
	shownBody                                                                                   *unison.Panel
	fileTab, taskTab, settingsTab, workspaceTab                                                 *unison.Button
	receiverTab                                                                                 *unison.Button
	receiverView, receiverRows                                                                  *unison.Panel
	receiver                                                                                    *imageReceiver
	showingReceiver, receiverTimer                                                              bool
	receiverSignature, receiverError                                                            string
	artifacts                                                                                   *artifactSync
	artifactUI                                                                                  artifactPanel
	workspace                                                                                   *sessionWorkspace
	loginHeader, loginAccount, accountBar, loginUserRow, loginPassRow                           *unison.Panel
	titleSelectors                                                                              *unison.Panel
	passwordToggle                                                                              *unison.Button
	accountToggle, environmentToggle, queueCaption                                              *unison.Button
	directoryNotice                                                                             *filePane
	directoryNoticeText                                                                         string
	directoryNoticeVersion                                                                      uint64
	accountPopup, queueToolbar, compactToolbar                                                  *unison.Panel
}

var desktopBackground = unison.RGB(255, 255, 255)
var desktopCard = unison.RGB(255, 255, 255)
var desktopText = unison.RGB(17, 24, 39)
var desktopLine = unison.RGB(224, 230, 239)
var desktopAccent = unison.RGB(8, 97, 255)
var desktopStrip = unison.RGB(241, 245, 251)
var selectionColor = unison.RGB(232, 239, 252)
var chromeColor = unison.RGB(226, 234, 247)
var uploadColor = unison.RGB(194, 76, 11)
var downloadColor = unison.RGB(6, 133, 49)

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
	interactiveButton(b)
	return b
}

func openInExplorer(directory string) error {
	command := exec.Command("explorer.exe", directory)
	if err := command.Start(); err != nil {
		return fmt.Errorf("无法打开 Explorer：%w", err)
	}
	go func() { _ = command.Wait() }()
	return nil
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
	address := flag.String("url", "", "临时使用的 Codex Web 前台根地址")
	parent := flag.Uint64("apply-update", 0, "")
	ready := flag.Uint64("update-ready", 0, "")
	helper := flag.Uint64("update-helper", 0, "")
	flag.Parse()
	if *parent != 0 {
		if err := applyDesktopUpdate(*parent, *address); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	release, err := acquireDesktopInstance()
	if err != nil {
		return
	}
	defer release()
	configureRendering()
	unison.Start(unison.StartupFinishedCallback(func() {
		ui, err := startUI(*address)
		if err != nil {
			log.Print(err)
			unison.ErrorDialogWithError("无法打开文件传输工具", err)
			return
		}
		ui.window.ToFront()
		confirmDesktopStartup(*ready, *helper)
	}))
}

func configureRendering() {
	if _, selected := os.LookupEnv(unison.CPURenderingEnvKey); runtime.GOOS == "windows" && !selected {
		_ = os.Setenv(unison.CPURenderingEnvKey, "true")
	}
}

func startUI(address string) (*desktopUI, error) {
	dataDir, err := desktopDataPath()
	if err != nil {
		return nil, err
	}
	if err = os.MkdirAll(dataDir, 0700); err != nil {
		return nil, err
	}
	var settings endpointSettings
	if data, readErr := os.ReadFile(filepath.Join(dataDir, "endpoints.json")); readErr == nil {
		if json.Unmarshal(data, &settings) != nil {
			settings = endpointSettings{}
		}
	}
	endpoint, err := workbenchURL(chooseEndpoint(endpointChoices(settings), settings.Selected, address))
	if err != nil {
		return nil, err
	}
	window, err := unison.NewWindow(appName, unison.UndecoratedWindowOption())
	if err != nil {
		return nil, err
	}
	window.RegisterForDragTypes(uti.FileURL, localUploadDragType)
	ui := &desktopUI{window: window, address: endpoint.String(), dataDir: dataDir, endpointSettings: settings,
		config: endpointSessionFile(dataDir, endpoint.String()), pausedAccounts: make(map[accountKey]bool),
		thumbnailCache: make(map[string]*unison.Image), thumbnailPending: make(map[string]bool)}
	ui.loadLocalFolders()
	ui.loadWorkspaceLocation()
	if icon := brandImage(); icon != nil {
		window.SetTitleIcons([]*unison.Image{icon})
	}
	ui.contents, ui.header, ui.body = row(1), row(8), row(1)
	ui.contents.SetBorder(unison.NewEmptyBorder(geom.NewUniformInsets(16)))
	surface(ui.contents, desktopBackground, 0)
	ui.header.SetBorder(unison.NewEmptyBorder(geom.Insets{Left: 16, Right: 7}))
	ui.header.SetLayout(workspaceTitleLayout{})
	fill(ui.header, false)
	fill(ui.body, true)
	ui.loginHeader = row(6)
	ui.loginHeader.SetBorder(unison.NewEmptyBorder(geom.Insets{Left: 16, Right: 7}))
	ui.loginHeader.SetLayout(loginHeaderLayout{})
	surface(ui.loginHeader, chromeColor, 0)
	brand := caption(appName, "")
	brand.Font = unison.EmphasizedSystemFont.Face().Font(13)
	brand.Drawable = brandMark()
	brand.SetTitle(appName)
	ui.loginHeader.AddChild(brand)
	loginHeaderSpacer := row(1)
	fill(loginHeaderSpacer, false)
	ui.enableTitleDrag(loginHeaderSpacer)
	ui.loginHeader.AddChild(loginHeaderSpacer)
	ui.loginAccount = row(1)
	ui.loginAccount.SetLayout(loginCardBody{})
	ui.loginHeader.AddChild(ui.loginAccount)
	ui.loginHeader.AddChild(flatButton("", iconGear, ui.showSettings))
	ui.loginHeader.AddChild(ui.helpButton())
	ui.loginHeader.AddChild(ui.windowControls())
	ui.contents.AddChild(ui.header)
	ui.contents.AddChild(ui.body)
	window.SetContent(ui.contents)
	unison.InvokeTaskAfter(ui.refreshVisiblePanes, directoryRefreshInterval)
	unison.InvokeTaskAfter(ui.refreshEnvironments, environmentRefreshInterval)
	ui.contents.DrawOverCallback = drawWindowEdge
	window.MouseDownCallback = func(where geom.Point, _, _ int, _ mod.Modifiers) bool {
		if ui.accountPopup != nil && !where.In(ui.accountPopup.RectToRoot(ui.accountPopup.ContentRect(false))) &&
			!ui.popupButtonContains(where) {
			ui.closeAccountPopup()
		}
		return false
	}
	window.WillCloseCallback = func() {
		if ui.update.cancel != nil {
			ui.update.cancel()
		}
		ui.closeWorkspace()
		ui.artifacts.close()
		ui.saveWorkspaceLocation()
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
	for _, input := range []*unison.Field{ui.username, ui.password} {
		input.SetLayoutData(&unison.FlexLayoutData{HAlign: align.Fill, HGrab: true, MinSize: geom.NewSize(405, 48)})
		input.KeyDownCallback = func(key unison.KeyCode, modifiers mod.Modifiers, repeat bool) bool {
			if key == unison.KeyReturn || key == unison.KeyNumPadEnter {
				if !repeat {
					ui.login()
				}
				return true
			}
			return input.DefaultKeyDown(key, modifiers, repeat)
		}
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
	ui.localHome = home
	ui.local.directory = home
	ui.remoteSlot, ui.fileView = row(1), row(1)
	ui.fileView.SetLayout(transferLayout{ui: ui})
	fill(ui.remoteSlot, true)
	fill(ui.fileView, true)
	panes := unison.NewPanel()
	panes.SetLayout(columnsLayout{widths: []float32{.478, .044, .478}, height: 448, gap: 4})
	fill(panes, true)
	panes.AddChild(ui.local.panel)
	arrows := row(1)
	arrows.SetLayout(&unison.FlexLayout{Columns: 1, VSpacing: 18})
	spacer := row(1)
	fill(spacer, true)
	arrows.AddChild(spacer)
	for _, upward := range []bool{true, false} {
		arrow, color, tint := "←", downloadColor, unison.RGB(227, 246, 232)
		if upward {
			arrow, color, tint = "→", uploadColor, unison.RGB(255, 238, 221)
		}
		key := button(arrow, func() { ui.enqueueSelected(upward) })
		key.BackgroundInk, key.OnBackgroundInk = tint, color
		key.Font = unison.EmphasizedSystemFont.Face().Font(20)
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
	fileNotice := row(2)
	fileNotice.AddChild(ui.notice)
	ui.noticeDetails = button("查看完整错误", func() { ui.showTransferProblem(ui.directoryProblem) })
	ui.noticeDetails.SetEnabled(false)
	fileNotice.AddChild(ui.noticeDetails)
	ui.fileView.AddChild(fileNotice)
	queueHeading := row(6)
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
	ui.compactToolbar.AddChild(button("清空所有", ui.clearAllTransfers))
	queueHeading.AddChild(flatButton("", "M5 12h14", func() { ui.setQueueCollapsed(true) }))
	ui.queueSummary = row(1)
	summaryCard := row(1)
	ui.queueCard, ui.queueStrip = summaryCard, queueHeading
	summaryCard.SetBorder(unison.NewLineBorder(desktopLine, geom.NewUniformSize(8), geom.NewUniformInsets(1), false))
	surface(summaryCard, desktopCard, 8)
	summaryCard.AddChild(queueHeading)
	ui.queueContent = scroll(ui.queueSummary).AsPanel()
	summaryCard.AddChild(ui.queueContent)
	ui.queueSummaryLine = button("", func() { ui.setQueueCollapsed(false) })
	fill(ui.queueSummaryLine, false)
	ui.fileView.AddChild(summaryCard)
	ui.queueView, ui.queueRows = row(1), row(1)
	fill(ui.queueView, true)
	ui.queueToolbar = row(5)
	fill(ui.queueToolbar, false)
	ui.queueView.AddChild(caption("传输任务", iconClock))
	ui.queueView.AddChild(ui.queueToolbar)
	ui.queueView.AddChild(scroll(ui.queueRows))
	window.SetContentRect(geom.NewRect(65, 55, 1350, 760))
	var receiverErr error
	ui.receiver, receiverErr = loadImageReceiver(dataDir)
	if receiverErr != nil {
		ui.receiverError = receiverErr.Error()
	}
	ui.artifacts, receiverErr = loadArtifactSync(dataDir)
	if receiverErr != nil {
		ui.artifactUI.error = receiverErr.Error()
	}
	ui.configureUpdates(address)
	ui.checkSessions()
	ui.display()
	return ui, nil
}

func (ui *desktopUI) checkSessions() {
	ui.checking = true
	ui.manualSelection = false
	ui.restoreIncomplete = false
	ui.loginButton.SetEnabled(false)
	ui.loginNote.SetTitle("正在检查登录状态…")
	origin, storage := ui.address, ui.config
	go func() {
		if _, err := os.Stat(storage); errors.Is(err, os.ErrNotExist) {
			storage = filepath.Join(ui.dataDir, "sessions.dat")
		}
		checked := readSessions(storage, origin, func(client *webClient) {
			unison.InvokeTask(func() {
				if !ui.window.IsValid() || origin != ui.address {
					return
				}
				ui.restoreAccount(client)
				ui.display()
			})
		})
		unison.InvokeTask(func() {
			if !ui.window.IsValid() || origin != ui.address {
				return
			}
			ui.checking = false
			if !checked && !ui.manualSelection {
				// A temporary network failure must not persist a fallback over the preferred account.
				ui.restoreIncomplete = true
			} else if !ui.manualSelection {
				ui.saveWorkspaceLocation()
			}
			ui.loginButton.SetEnabled(true)
			ui.loginNote.SetTitle("")
			if !checked {
				ui.loginNote.SetTitle("有会话暂时无法验证，请检查前台地址或重新登录。")
			}
			ui.display()
		})
	}()
}

func (ui *desktopUI) display() {
	if w := ui.workspace; w != nil && (ui.current == nil || ui.current.client != w.client ||
		ui.current.selected.ID != w.environment || ui.signingIn || ui.showingQueue) {
		ui.closeWorkspace()
	}
	ui.restoreLocalFolder()
	ui.closeAccountPopup()
	if ui.current == nil && ui.accountToggle != nil {
		ui.titleSelectors.RemoveFromParent()
		ui.header.RemoveAllChildren()
		ui.update.space = nil
		ui.titleSelectors, ui.accountToggle, ui.environmentToggle = nil, nil, nil
		surface(ui.header, desktopCard, 0)
	}
	if ui.current != nil && ui.accountToggle == nil {
		brand := caption(appName, "")
		brand.Drawable = brandMark()
		ui.header.AddChild(brand)
		ui.fileTab = flatButton("文件传输", iconFolder, func() {
			ui.closeWorkspace()
			ui.showingReceiver, ui.artifactUI.visible = false, false
			ui.showingQueue, ui.signingIn = false, false
			ui.display()
		})
		ui.workspaceTab = flatButton("工作区", iconFolder, ui.openWorkspace)
		ui.taskTab = flatButton("传输任务", iconClock, func() {
			ui.showingReceiver, ui.artifactUI.visible = false, false
			ui.showingQueue, ui.signingIn = true, false
			ui.display()
		})
		ui.artifactUI.tab = flatButton("产物", iconDownload, ui.openArtifacts)
		ui.receiverTab = flatButton("生图接收器", iconFolder, ui.openImageReceiver)
		ui.settingsTab = flatButton("设置", iconGear, ui.showSettings)
		for _, tab := range []*unison.Button{ui.fileTab, ui.workspaceTab, ui.taskTab, ui.artifactUI.tab, ui.receiverTab, ui.settingsTab} {
			tab.HMargin, tab.Gap = 6, 4
			ui.header.AddChild(tab)
		}
		spacer := row(1)
		fill(spacer, false)
		ui.enableTitleDrag(spacer)
		ui.update.space = spacer
		ui.header.AddChild(spacer)
		ui.accountBar = row(3)
		ui.accountBar.SetLayout(titleAccountLayout{})
		ui.titleSelectors = unison.NewPanel()
		ui.titleSelectors.SetLayout(titleSelectorsLayout{})
		ui.environmentToggle = button("运行环境", ui.openEnvironmentPopup)
		ui.environmentToggle.Drawable = graphic(iconServer, "#44587a", 15)
		ui.accountToggle = button("账号", ui.openAccountPopup)
		ui.accountToggle.Drawable = graphic(iconUser, "#111827", 17)
		for _, selector := range []*unison.Button{ui.environmentToggle, ui.accountToggle} {
			selector.Font = unison.SystemFont.Face().Font(13)
			selector.HMargin, selector.Gap = 7, 4
			selector.HAlign = align.Start
			selector.CornerRadius = geom.NewUniformSize(8)
			ui.titleSelectors.AddChild(selector)
		}
		ui.accountBar.AddChild(ui.titleSelectors)
		ui.accountBar.AddChild(flatButton("", iconGear, ui.showSettings))
		ui.accountBar.AddChild(ui.helpButton())
		ui.header.AddChild(ui.accountBar)
		ui.header.AddChild(ui.windowControls())
	}
	if ui.current != nil {
		surface(ui.header, chromeColor, 0)
		ui.workspaceTab.SetEnabled(ui.current.selected.ID != "")
		activeTab(ui.workspaceTab, ui.workspace != nil)
		activeTab(ui.fileTab, !ui.signingIn && !ui.showingQueue && !ui.showingReceiver && !ui.artifactUI.visible && ui.workspace == nil)
		activeTab(ui.taskTab, !ui.signingIn && ui.showingQueue)
		activeTab(ui.receiverTab, !ui.signingIn && ui.showingReceiver)
		activeTab(ui.artifactUI.tab, !ui.signingIn && ui.artifactUI.visible)
		username := ui.current.client.account.Username
		setDropdownTitle(ui.accountToggle, username)
		ui.accountToggle.Tooltip = unison.NewTooltipWithText(username)
		env := ui.current.selected
		envTitle := env.String()
		if env.ID == "" {
			envTitle = "无运行环境"
		}
		setDropdownTitle(ui.environmentToggle, envTitle)
		ui.environmentToggle.SetEnabled(env.ID != "")
		ui.environmentToggle.Tooltip = unison.NewTooltipWithText(envTitle)
		ui.titleSelectors.MarkForLayoutRecursivelyUpward()
	}
	ui.placeUpdatePrompt()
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
		if ui.current != nil && ui.signingIn && ui.titleSelectors.Parent() != ui.loginAccount {
			ui.loginAccount.AddChild(ui.titleSelectors)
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
	if ui.titleSelectors.Parent() != ui.accountBar {
		ui.accountBar.AddChildAtIndex(ui.titleSelectors, 0)
	}
	ui.contents.SetLayout(workspaceLayout{ui: ui})
	ui.contents.SetBorder(nil)
	ui.body.SetLayout(&unison.FlexLayout{Columns: 1})
	surface(ui.contents, desktopBackground, 0)
	if ui.workspace != nil {
		swapBody(ui.workspace.panel)
	} else if ui.artifactUI.visible && ui.artifactUI.panel != nil {
		swapBody(ui.artifactUI.panel)
		ui.drawArtifacts(false)
		ui.refreshArtifacts()
	} else if ui.showingReceiver && ui.receiverView != nil {
		swapBody(ui.receiverView)
		ui.drawReceiver()
		ui.refreshReceiver()
	} else if ui.showingQueue {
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
	ui.showEndpointSettings()
}

func (ui *desktopUI) helpButton() *unison.Button {
	control := flatButton("", iconHelp, ui.showHelp)
	control.Tooltip = unison.NewTooltipWithText("帮助")
	return control
}

func (ui *desktopUI) showHelp() {
	ui.openDialog(appName, "使用前台 Web 账号登录，登录后可在本地目录与服务器目录之间传输文件。\n编译版本号 "+desktopBuild, nil, "关闭", nil)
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
	ui.tasks = slices.DeleteFunc(ui.tasks, func(task *queuedTask) bool {
		return ui.current != nil && task.client.key() == ui.current.client.key() && task.state == "已完成"
	})
	ui.drawQueue()
}

func (ui *desktopUI) clearAllTransfers() {
	if ui.current == nil || len(ui.visibleTasks()) == 0 {
		return
	}
	account := ui.current.client.key()
	ui.openDialog("清空所有传输任务", "将取消尚未完成的传输并清空该账号的任务记录。\n已成功传输的文件会保留。", nil, "清空所有", func() {
		ui.tasks = slices.DeleteFunc(ui.tasks, func(task *queuedTask) bool {
			if task.client.key() != account {
				return false
			}
			task.discarded = true
			if task.cancel != nil {
				task.cancel()
				return false
			}
			return true
		})
		delete(ui.pausedAccounts, account)
		ui.drawQueue()
	})
}

func (ui *desktopUI) showTransferProblem(problem string) {
	lines := row(1)
	for _, part := range strings.Split(problem, "\n") {
		characters := []rune(part)
		for start := 0; start < len(characters); start += 35 {
			lines.AddChild(label(string(characters[start:min(start+35, len(characters))])))
		}
	}
	view := scroll(lines)
	view.SetLayoutData(&unison.FlexLayoutData{MinSize: geom.NewSize(100, 160), SizeHint: geom.NewSize(100, 200)})
	ui.openDialog("传输错误详情", "", view, "复制完整错误", func() { unison.ClipboardSetText(problem) })
}

func (ui *desktopUI) addAccount(client *webClient) {
	ui.receiver.attach(client)
	ui.artifacts.attach(client)
	for _, view := range ui.accounts {
		if view.client.key() == client.key() {
			for _, task := range ui.tasks {
				if task.client == view.client && task.state == "排队" {
					task.state = "已取消"
				}
			}
			view.client = client
			view.latestEnvironments = nil
			view.panes = make(map[string]*filePane)
			ui.selectSavedEnvironment(view)
			ui.current = view
			return
		}
	}
	view := &accountView{client: client, panes: make(map[string]*filePane)}
	ui.selectSavedEnvironment(view)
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
	ui.loginNote.OnBackgroundInk = desktopText
	ui.loginNote.SetTitle("正在登录…")
	address, config := ui.address, ui.config
	ui.completeLogin(func(ctx context.Context) (*webClient, error) {
		return loginWebWithDevice(ctx, address, username, password, deviceFor(config, address, username))
	})
}

func (ui *desktopUI) completeLogin(request func(context.Context) (*webClient, error)) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		client, err := request(ctx)
		unison.InvokeTask(func() {
			if !ui.window.IsValid() {
				return
			}
			ui.updating = false
			ui.loginButton.SetEnabled(true)
			if err != nil {
				var retry *retryTotp
				if errors.As(err, &retry) {
					ui.promptLoginTotp(retry.totpChallenge, retry.message)
					return
				}
				var challenge *totpChallenge
				if errors.As(err, &challenge) {
					ui.promptLoginTotp(challenge, "")
					return
				}
				ui.loginNote.OnBackgroundInk = unison.RGB(181, 38, 38)
				ui.loginNote.SetTitle(err.Error())
				return
			}
			ui.username.SetText("")
			ui.addAccount(client)
			ui.saveSelection()
			ui.signingIn = false
			ui.showingQueue = false
			if err := saveDevice(ui.config, client); err != nil {
				ui.notice.SetTitle("登录成功，但无法保存本设备的 TOTP 免验凭据。")
			}
			ui.persistSessions()
			ui.display()
		})
	}()
}

func (ui *desktopUI) promptLoginTotp(challenge *totpChallenge, previousError string) {
	code := field()
	code.Watermark = "6 位动态验证码"
	code.ObscurementRune = '•'
	ui.loginNote.SetTitle("")
	ui.openDialogWithCancel("TOTP 两步验证", strings.TrimSpace("请输入身份验证器生成的动态验证码。\n"+previousError), code, "验证", "取消登录", func() {
		value := strings.TrimSpace(code.Text())
		if len(value) != 6 || strings.Trim(value, "0123456789") != "" {
			ui.promptLoginTotp(challenge, "动态验证码须为 6 位数字。")
			return
		}
		ui.updating = true
		ui.loginButton.SetEnabled(false)
		ui.completeLogin(func(ctx context.Context) (*webClient, error) { return challenge.verify(ctx, value) })
	})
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
	ui.receiver.detach(account.client)
	ui.artifacts.detach(account.client)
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
	ui.loginNote.SetTitle("")
	if len(ui.accounts) > 0 {
		ui.current = ui.accounts[0]
	}
	ui.saveSelection()
	if err := removeSavedSession(ui.config, filepath.Join(ui.dataDir, "sessions.dat"), account.client); err != nil {
		ui.notice.SetTitle("未能移除本地会话记录：" + err.Error())
	}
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
		stable := os.SameFile(info, info)
		files = append(files, fileInfo{Name: entry.Name(), Path: entry.Name(), Directory: info.IsDir(), Size: info.Size(), Modified: info.ModTime().Format(time.RFC3339Nano), Unsupported: !stable || !info.IsDir() && !info.Mode().IsRegular(), identity: info})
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
	pane.rows.SetFocusable(true)
	pane.rows.KeyDownCallback = func(key unison.KeyCode, modifiers mod.Modifiers, _ bool) bool {
		if key == unison.KeyA && modifiers.ControlDown() {
			ui.selectAllFiles(pane, account, env)
			return true
		}
		return false
	}
	pane.rows.MouseDownCallback = func(_ geom.Point, mouse, _ int, _ mod.Modifiers) bool {
		if mouse == unison.ButtonLeft {
			pane.rows.RequestFocus()
		}
		return false
	}
	fill(pane.panel, true)
	pane.panel.SetLayout(filePaneLayout{})
	pane.panel.SetBorder(unison.NewCompoundBorder(unison.NewLineBorder(desktopLine, geom.NewUniformSize(10), geom.NewUniformInsets(1), false), unison.NewEmptyBorder(geom.NewUniformInsets(9))))
	surface(pane.panel, desktopCard, 10)
	name, symbol := "本地目录", iconComputer
	if account != nil {
		name, symbol = "服务器目录", iconServer
	}
	heading := centeredRow([]float32{1}, 34)
	heading.SetBorder(unison.NewEmptyBorder(geom.Insets{Left: 10, Top: 7}))
	surface(heading, desktopStrip, 7)
	heading.AddChild(caption(name, symbol))
	pane.selectAll = fileToolbarButton("全选", "", func() { ui.selectAllFiles(pane, account, env) })
	pane.deselect = fileToolbarButton("取消", "", func() { ui.clearSelection(pane, account, env) })
	pane.panel.AddChild(heading)
	navigation := unison.NewPanel()
	navigation.SetLayout(pathToolbarLayout{})
	actions := unison.NewPanel()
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
		if pane.loading || len(*from) == 0 {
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
	pane.address.KeyDownCallback = func(key unison.KeyCode, modifiers mod.Modifiers, repeat bool) bool {
		if key == unison.KeyReturn && !repeat {
			ui.openPanePath(pane, account, env, pane.address.Text())
			return true
		}
		return pane.address.DefaultKeyDown(key, modifiers, repeat)
	}
	refresh := button("", func() { ui.loadPane(pane, account, env, pane.directory, true) })
	refresh.Drawable = graphic(iconRefresh, "#344155", 17)
	refresh.Tooltip = unison.NewTooltipWithText("刷新目录")
	pane.refresh = refresh
	navigation.AddChild(refresh)
	pickDirectory := button("", func() {
		if account == nil && runtime.GOOS == "windows" {
			dialog := unison.NewOpenDialog()
			dialog.SetCanChooseFiles(false)
			dialog.SetCanChooseDirectories(true)
			dialog.SetInitialDirectory(pane.directory)
			if dialog.RunModal() && len(dialog.Paths()) == 1 {
				ui.openPanePath(pane, nil, env, dialog.Paths()[0])
			}
			return
		}
		ui.choosePaneFolder(pane, account, env)
	})
	pickDirectory.Drawable = graphic("M3 7h7l2 2h9v11H3z M3 7V5h7l2 2h8v2 M10 13l2 2 4-4", "#344155", 17)
	pickDirectory.Tooltip = unison.NewTooltipWithText("选择以打开文件夹")
	pane.pickFolder = pickDirectory
	navigation.AddChild(pickDirectory)
	actions.AddChild(fileToolbarButton("+ 目录", "", func() { ui.edit(pane, account, env, fileInfo{}, "新建目录") }))
	actions.AddChild(fileToolbarButton("+ 文件", "", func() { ui.edit(pane, account, env, fileInfo{}, "新建文件") }))
	pane.panel.AddChild(navigation)
	actions.AddChild(fileToolbarButton("删除", iconTrash, func() { ui.deleteEntries(pane, account, env, pane.selectedEntries()) }))
	if account == nil && runtime.GOOS == "windows" {
		actions.AddChild(fileToolbarButton("定位到Explorer", iconFolder, func() {
			if pane.loading || !pane.loaded || !filepath.IsAbs(pane.directory) {
				return
			}
			if err := openInExplorer(pane.directory); err != nil {
				ui.notice.SetTitle(err.Error())
			}
		}))
	}
	actions.SetLayout(fileToolbarLayout{leading: len(actions.Children())})
	view := fileToolbarButton("", "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z", func() {
		pane.grid = !pane.grid
		ui.drawPane(pane, account, env)
	})
	view.Tooltip = unison.NewTooltipWithText("切换详情和宫格")
	actions.AddChild(pane.selectAll)
	actions.AddChild(view)
	if account != nil {
		ui.installUploadDrop(pane.rows, pane, account, env, "")
	}

	pane.panel.AddChild(actions)
	pane.viewport = scroll(pane.rows)
	if account != nil {
		ui.installUploadDrop(pane.viewport.AsPanel(), pane, account, env, "")
	}
	pane.panel.AddChild(pane.viewport)
	return pane
}

func (ui *desktopUI) loadPane(pane *filePane, account *accountView, env environment, directory string, preserveHistory bool) {
	if pane.loading {
		return
	}
	pane.loading = true
	pane.navigationVersion++
	version := pane.navigationVersion
	scope := ui.localScope
	restoring := account == nil && preserveHistory && scope != "" && !pane.loaded
	var client *webClient
	if account != nil {
		client = account.client
		animateRefresh(pane)
	}
	go func() {
		var entries []fileInfo
		var err error
		if account == nil {
			entries, err = localFiles(directory)
			if err != nil && restoring && directory != ui.localHome {
				directory = ui.localHome
				entries, err = localFiles(directory)
			}
		} else {
			ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
			defer cancel()
			entries, err = client.files(ctx, env.ID, directory)
		}
		unison.InvokeTask(func() {
			if pane.navigationVersion != version {
				return
			}
			pane.loading = false
			if !ui.window.IsValid() || account != nil && account.client != client {
				return
			}
			if err != nil {
				ui.directoryProblem = err.Error()
				ui.noticeDetails.SetEnabled(true)
				var networkError net.Error
				if account != nil && errors.As(err, &networkError) {
					ui.showDirectoryNetworkError(pane, err)
				} else {
					ui.notice.SetTitle(shorten(err.Error(), 36))
				}
				if account != nil && !pane.loaded {
					pane.rows.RemoveAllChildren()
					pane.rows.AddChild(label("服务器目录暂时无法加载"))
					pane.rows.AddChild(button("重试", func() { ui.loadPane(pane, account, env, directory, preserveHistory) }))
					pane.rows.MarkForLayoutAndRedraw()
				}
				return
			}
			ui.clearDirectoryNetworkError(pane)
			ui.directoryProblem = ""
			ui.noticeDetails.SetEnabled(false)
			if directory == pane.directory && pane.loaded && equalPaneEntries(pane.entries, entries) {
				return
			}
			if directory != pane.directory && !preserveHistory {
				pane.previous = append(pane.previous, pane.directory)
				pane.next = nil
			}
			if directory != pane.directory {
				pane.marked = make(map[string]bool)
				pane.anchor = ""
				pane.entryViews = nil
			}
			pane.directory, pane.loaded = directory, true
			if account == nil && scope != "" && directory != ui.localFolders[scope] && !(restoring && directory == ui.localHome) {
				ui.rememberLocalFolder(scope, directory)
			}
			pane.updateEntries(entries)
			ui.drawPane(pane, account, env)
			if account != nil {
				ui.scanDirectorySizes(pane, account, env)
			}
		})
	}()
}

func (ui *desktopUI) drawPane(pane *filePane, account *accountView, env environment) {
	ui.updateSelectionButtons(pane)
	address := pane.directory
	if account != nil {
		address = "/" + address
	}
	pane.address.SetText(address)
	slices.SortStableFunc(pane.entries, func(a, b fileInfo) int {
		byName := strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
		var order int
		switch pane.sortColumn {
		case 1:
			order = cmp.Compare(a.Size, b.Size)
		case 2:
			order = strings.Compare(fileKind(a), fileKind(b))
		case 3:
			at, _ := time.Parse(time.RFC3339Nano, a.Modified)
			bt, _ := time.Parse(time.RFC3339Nano, b.Modified)
			order = at.Compare(bt)
		default:
			order = byName
		}
		if order == 0 {
			order = byName
		}
		if pane.sortDescending {
			return -order
		}
		return order
	})
	if pane.grid && len(pane.entries) > 0 {
		ui.drawGrid(pane, account, env)
		pane.panel.MarkForLayoutAndRedraw()
		return
	}
	if pane.entryViews == nil || pane.renderedGrid {
		pane.rows.SetLayout(&unison.FlexLayout{Columns: 1, VSpacing: 1})
	}
	if pane.tableHeader == nil {
		header := designRow(directoryColumns, 35)
		surface(header, unison.RGB(245, 247, 250), 5)
		all := designCheck()
		all.ClickCallback = func() {
			if all.State == check.On {
				ui.selectAllFiles(pane, account, env)
			} else {
				ui.clearSelection(pane, account, env)
			}
		}
		header.AddChild(all)
		for column := range 4 {
			header.AddChild(flatButton("", "", func() {
				pane.sortDescending = pane.sortColumn == column && !pane.sortDescending
				pane.sortColumn = column
				ui.drawPane(pane, account, env)
			}))
		}
		pane.tableHeader, pane.tableAll = header, all
	}
	all := pane.tableAll
	all.SetEnabled(len(pane.entries) != 0)
	all.State = check.On
	for _, entry := range pane.entries {
		if !entry.Unsupported && !pane.marked[entry.Path] {
			all.State = check.Off
			break
		}
	}
	if len(pane.entries) == 0 {
		all.State = check.Off
	}
	for column, name := range []string{"名称", "大小", "类型", "修改时间"} {
		if column == pane.sortColumn {
			if pane.sortDescending {
				name += " ↓"
			} else {
				name += " ↑"
			}
		}
		key := pane.tableHeader.Children()[column+1].Self.(*unison.Button)
		if key.Text == nil || key.Text.String() != name {
			key.SetTitle(name)
		}
	}
	children := []*unison.Panel{pane.tableHeader}
	if len(pane.entries) == 0 {
		children = append(children, label("此目录为空").AsPanel())
	}
	pane.drawEntries(false, children, func(entry fileInfo, selected, striped bool) *unison.Panel {
		line := designRow(directoryColumns, 31)
		paintFileRow(line, selected, striped)
		box := designCheck()
		box.SetEnabled(!entry.Unsupported)
		if selected {
			box.State = check.On
		}
		box.ClickCallback = func() { ui.selectFile(pane, account, env, entry, false) }
		line.AddChild(box)
		item := tableText(shorten(entry.Name, 27))
		item.Drawable = graphic(iconFile, "#344155", 17)
		if entry.Directory {
			item.Drawable = folderIcon(19)
		}
		ui.attachThumbnail(item, pane, account, env, entry, 24)
		ui.fileInputHandlers(item.AsPanel(), pane, account, env, entry)
		if account != nil && entry.Directory && !entry.Unsupported {
			ui.installUploadDrop(item.AsPanel(), pane, account, env, entry.Path)
		}
		item.Tooltip = unison.NewTooltipWithText(entry.Name)
		line.AddChild(item)
		kind, size := fileKind(entry), byteLabel(entry.Size)
		if entry.Directory {
			size = "—"
		}
		modified := strings.Replace(entry.Modified, "T", " ", 1)
		if modified == "" {
			modified = "—"
		}
		for index, value := range []string{size, kind, shorten(modified, 16)} {
			cell := tableText(value)
			if index == 0 && account != nil && entry.Directory && !entry.Unsupported {
				if pane.directorySizeLabels == nil {
					pane.directorySizeLabels = make(map[string]*unison.Label)
				}
				cell.SetTitle(pane.measuredDirectorySize(entry))
				pane.directorySizeLabels[entry.Path] = cell
			}
			ui.fileInputHandlers(cell.AsPanel(), pane, account, env, entry)
			line.AddChild(cell)
		}
		ui.fileInputHandlers(line, pane, account, env, entry)
		return line
	})
	pane.panel.MarkForLayoutAndRedraw()
}

func fileKind(entry fileInfo) string {
	if entry.Unsupported {
		return "链接或特殊文件"
	}
	if entry.Directory {
		return "文件夹"
	}
	ext := strings.TrimPrefix(filepath.Ext(entry.Name), ".")
	if ext == "" || len(ext) > 8 {
		return "文件"
	}
	return strings.ToUpper(ext) + " 文件"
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
	entries := pane.selectedEntries()
	if len(entries) == 0 {
		ui.notice.SetTitle("请先勾选要传输的文件或目录。")
		return
	}
	ui.confirmTransfer(pane, account, env, entries)

}

func shorten(value string, length int) string {
	characters := []rune(value)
	if len(characters) <= length {
		return value
	}
	return string(characters[:length-1]) + "…"
}

func (ui *desktopUI) setQueuePaused(paused bool) {
	if ui.current == nil {
		return
	}
	ui.pausedAccounts[ui.current.client.key()] = paused
	for _, item := range ui.visibleTasks() {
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
	running := make(map[accountKey]bool)
	for _, task := range ui.tasks {
		if task.cancel != nil {
			running[task.client.key()] = true
		}
	}
	for _, task := range ui.tasks {
		accountID := task.client.key()
		if running[accountID] || ui.pausedAccounts[accountID] || task.state != "排队" || task.manualPause {
			continue
		}
		ctx, cancel := context.WithCancel(context.Background())
		task.cancel, task.state = cancel, "传输中"
		running[accountID] = true
		task.started = time.Now()
		go func() {
			lastUpdate := time.Time{}
			err := task.run(ctx, func(progress transferProgress) {
				complete := progress.preparing == "" && progress.files == progress.totalFiles && progress.directories == progress.totalDirectories
				if !complete && time.Since(lastUpdate) < 100*time.Millisecond {
					return
				}
				lastUpdate = time.Now()
				unison.InvokeTask(func() {
					if ui.window.IsValid() && !task.discarded {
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
				if task.discarded {
					ui.tasks = slices.DeleteFunc(ui.tasks, func(item *queuedTask) bool { return item == task })
					ui.runQueue()
					ui.drawQueue()
					return
				}
				task.cancel, task.state = nil, "已完成"
				if err == nil && task.progress.skippedLinks > 0 {
					task.problem = fmt.Sprintf("已下载普通文件，跳过 %d 个链接或特殊文件。", task.progress.skippedLinks)
				}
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
				ui.notice.SetTitle(task.state + "：" + shorten(task.entry.Name, 40))
				ui.runQueue()
				ui.drawQueue()
			})
		}()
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
	targetRows, tasks := ui.queueRows, ui.visibleTasks()
	ui.updateQueueSummary()
	queueTitle := fmt.Sprintf("传输队列 (%d)", ui.compactQueueCount())
	ui.queueCaption.SetTitle(queueTitle)
	if len(tasks) > 1 && ui.compactToolbar.Parent() == nil {
		parent := ui.queueCaption.Parent()
		parent.AddChildAtIndex(ui.compactToolbar, len(parent.Children())-1)
	} else if len(tasks) <= 1 {
		ui.compactToolbar.RemoveFromParent()
	}
	if !ui.showingQueue {
		targetRows = ui.queueSummary
		tasks = slices.Clone(tasks)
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
			direction, color, target = "上传", uploadColor, "/"+task.remote
			badge = unison.RGB(254, 231, 206)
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
			tint = unison.RGB(255, 246, 235)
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
			meter.SetLayout(columnsLayout{widths: []float32{.21, .79}, height: 24, center: true})
		}
		percent.OnBackgroundInk = meterColor
		percent.SetTitle(fmt.Sprintf("%d%%", percentage))
		if p.preparing != "" && task.state == "传输中" {
			percent.SetTitle("准备中…")
		}
		meter.AddChild(percent)
		if p.preparing != "" && task.state == "传输中" {
			loading := unison.NewProgressBar(0)
			loading.FillInk = meterColor
			fill(loading, false)
			meter.AddChild(loading)
		} else {
			meter.AddChild(progressTrack(float32(percentage)/100, meterColor))
		}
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
		if state == "传输中" && p.preparing != "" {
			state = "准备下载"
		}
		if state == "排队" && ui.pausedAccounts[task.client.key()] {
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
				task.gate.set(ui.pausedAccounts[task.client.key()] || task.manualPause)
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
		title := shorten(task.entry.Name, 28)
		if ui.showingQueue {
			title = direction
		}
		identity.AddChild(caption(title, symbol))
		origin := "/" + path.Join(task.remote, task.entry.Name)
		if task.upload {
			origin = filepath.Join(task.local, task.entry.Name)
		}
		route := label(shorten(origin+"  →  "+target, 48))
		route.Font = unison.SystemFont.Face().Font(10.5)
		route.OnBackgroundInk = unison.RGB(87, 100, 120)
		route.SetTitle(shorten(origin+"  →  "+target, 48))
		if p.preparing != "" && task.state == "传输中" {
			text := "正在获取服务器目录 " + p.preparing + " 的信息…"
			route.SetTitle(shorten(text, 48))
			route.Tooltip = unison.NewTooltipWithText(text)
		}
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
			if p.preparing != "" && task.state == "传输中" {
				transferSize = shorten("正在获取 "+p.preparing+" 的目录信息…", 38)
			}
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
			details := row(2)
			details.AddChild(label(shorten(task.problem, 36)))
			details.AddChild(button("查看完整错误", func() { ui.showTransferProblem(task.problem) }))
			targetRows.AddChild(details)
		}
	}
	targetRows.MarkForLayoutAndRedraw()
	ui.fileView.MarkForLayoutAndRedraw()
	ui.contents.MarkForLayoutAndRedraw()
}
