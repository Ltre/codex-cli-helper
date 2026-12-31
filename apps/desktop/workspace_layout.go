package main

import (
	"fmt"
	"image/color"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
	"github.com/richardwilkes/unison/enums/mod"
)

type workspaceLayout struct{ ui *desktopUI }

func (workspaceLayout) LayoutSizes(_ *unison.Panel, hint geom.Size) (geom.Size, geom.Size, geom.Size) {
	preferred := hint.Max(minimumWindow)
	return minimumWindow, preferred, unison.MaxSize(preferred)
}

func (layout workspaceLayout) PerformLayout(panel *unison.Panel) {
	ui := layout.ui
	area := panel.ContentRect(false)
	scale := min(1, max(.75, area.Height/928))
	headerHeight, top := 62*scale, 86*scale
	switch {
	case ui.showingQueue:
		headerHeight, top = 54*scale, 82*scale
	case ui.compactQueueCount() <= 1:
		top = 113 * scale
	}
	ui.header.SetFrameRect(geom.NewRect(0, 0, area.Width, headerHeight))
	ui.header.ValidateLayout()
	margin := area.Width * 19 / 1648
	ui.body.SetFrameRect(geom.NewRect(margin, top, max(0, area.Width-2*margin), max(0, area.Height-top-margin)))
	ui.layoutAccountPopup(area, headerHeight)
	ui.layoutDialog(area)
}

func (ui *desktopUI) layoutAccountPopup(area geom.Rect, headerHeight float32) {
	if ui.accountPopup == nil {
		return
	}
	width := min(234, area.Width)
	_, size, _ := ui.accountPopup.Sizes(geom.NewSize(width, 0))
	x, y := area.X, headerHeight+3
	if button := ui.popupButton; button != nil {
		button.Parent().ValidateLayout()
		x = button.RectToRoot(button.ContentRect(false)).Right() - width
	}
	if ui.popupAnchor != nil {
		x, y = ui.popupAnchor.X, ui.popupAnchor.Y
	}
	x = max(area.X, min(x, area.Right()-width-4))
	y = max(area.Y, min(y, area.Bottom()-size.Height-4))
	ui.accountPopup.SetFrameRect(geom.NewRect(x, y, width, size.Height))
}

func (ui *desktopUI) popupButtonContains(where geom.Point) bool {
	button := ui.popupButton
	return button != nil && where.In(button.RectToRoot(button.ContentRect(false)))
}

func (ui *desktopUI) closeAccountPopup() {
	if ui.accountPopup != nil {
		ui.accountPopup.RemoveFromParent()
		ui.accountPopup = nil
		ui.popupAnchor = nil
		ui.popupButton = nil
		ui.contents.MarkForRedraw()
	}
}

func (ui *desktopUI) toggleTitlePopup(button *unison.Button) *unison.Panel {
	wasOpen := ui.popupButton == button
	ui.closeAccountPopup()
	if wasOpen {
		return nil
	}
	popup := row(1)
	popup.SetLayout(&unison.FlexLayout{Columns: 1, VSpacing: 3})
	popup.SetBorder(unison.NewCompoundBorder(unison.NewLineBorder(desktopLine, geom.NewUniformSize(10), geom.NewUniformInsets(1), false), unison.NewEmptyBorder(geom.NewUniformInsets(6))))
	surface(popup, desktopCard, 10)
	popup.KeyDownCallback = func(key unison.KeyCode, _ mod.Modifiers, _ bool) bool {
		if key == unison.KeyEscape {
			ui.closeAccountPopup()
			return true
		}
		return false
	}
	ui.accountPopup, ui.popupButton = popup, button
	ui.contents.AddChildAtIndex(popup, 0)
	ui.contents.MarkForLayoutAndRedraw()
	return popup
}

func (ui *desktopUI) openEnvironmentPopup() {
	account := ui.current
	if account == nil || account.selected.ID == "" {
		return
	}
	popup := ui.toggleTitlePopup(ui.environmentToggle)
	if popup == nil {
		return
	}
	for _, env := range account.environments() {
		title := shorten(env.String(), 15)
		selected := env.ID == account.selected.ID
		if selected {
			title += "  ✓"
		}
		option := button(title, func() {
			if ui.current != account {
				return
			}
			ui.chooseEnvironment(account, env)
			if ui.workspace != nil && ui.workspace.environment != ui.current.selected.ID {
				ui.openWorkspace()
				return
			}
			ui.display()
		})
		option.Tooltip = unison.NewTooltipWithText(env.String())
		option.HAlign = align.Start
		if selected {
			option.BackgroundInk, option.EdgeInk = selectionColor, selectionColor
		}
		fill(option, false)
		popup.AddChild(option)
	}
}

func (ui *desktopUI) openAccountPopup() {
	popup := ui.toggleTitlePopup(ui.accountToggle)
	if popup == nil {
		return
	}
	colors := []color.NRGBA{{R: 8, G: 97, B: 255, A: 255}, {R: 111, G: 60, B: 234, A: 255}, {R: 27, G: 169, B: 101, A: 255}}
	for index, account := range ui.accounts {
		title := account.client.account.Username
		selected := account == ui.current
		if selected {
			title += "  ✓"
		}
		key := button(title, func() { ui.current = account; ui.signingIn = false; ui.saveSelection(); ui.display() })
		key.HAlign = align.Start
		key.EdgeInk = desktopCard
		if selected {
			key.BackgroundInk, key.EdgeInk = selectionColor, selectionColor
		}
		shade := colors[index%len(colors)]
		key.Drawable = accountAvatar(shade.R, shade.G, shade.B)
		key.SetTitle(title)
		fill(key, false)
		popup.AddChild(key)
	}
	divider := designRow([]float32{1}, 1)
	surface(divider, desktopLine, 0)
	popup.AddChild(divider)
	exit := flatButton("退出当前账号", iconLogout, func() { ui.closeAccountPopup(); ui.logout() })
	add := flatButton("登录其它账号…", iconUser, func() { ui.signingIn = true; ui.loginNote.SetTitle(""); ui.display() })
	for _, key := range []*unison.Button{exit, add} {
		key.HAlign = align.Start
		fill(key, false)
		popup.AddChild(key)
	}
}

func (ui *desktopUI) visibleTasks() []*queuedTask {
	if ui.current == nil {
		return nil
	}
	id := ui.current.client.key()
	var tasks []*queuedTask
	for _, task := range ui.tasks {
		if task.client.key() == id && !task.discarded {
			tasks = append(tasks, task)
		}
	}
	return tasks
}

func (ui *desktopUI) compactQueueCount() int { return len(ui.visibleTasks()) }

func (ui *desktopUI) queueMatches(task *queuedTask, filter string) bool {
	switch filter {
	case "", "全部", "传输队列":
		return true
	case "上传中":
		return task.upload && (task.state == "传输中" || task.state == "排队")
	case "下载中":
		return !task.upload && (task.state == "传输中" || task.state == "排队")
	default:
		return task.state == filter
	}
}

func (ui *desktopUI) drawTaskToolbar() {
	ui.queueToolbar.RemoveAllChildren()
	segments := row(5)
	segments.SetLayout(&unison.FlexLayout{Columns: 5, HSpacing: 0})
	surface(segments, unison.RGB(239, 242, 246), 13)
	for _, filter := range []string{"全部", "上传中", "下载中", "已完成", "失败"} {
		count := 0
		for _, task := range ui.visibleTasks() {
			if ui.queueMatches(task, filter) {
				count++
			}
		}
		title := fmt.Sprintf("%s (%d)", filter, count)
		key := button(title, func() { ui.queueFilter = filter; ui.drawQueue() })
		key.EdgeInk, key.BackgroundInk = unison.RGB(239, 242, 246), unison.RGB(239, 242, 246)
		key.CornerRadius = geom.NewUniformSize(11)
		if ui.queueFilter == filter || filter == "全部" && (ui.queueFilter == "" || ui.queueFilter == "传输队列") {
			key.EdgeInk, key.BackgroundInk, key.OnBackgroundInk = unison.RGB(220, 234, 255), unison.RGB(220, 234, 255), desktopAccent
		}
		key.SetTitle(title)
		segments.AddChild(key)
	}
	ui.queueToolbar.AddChild(segments)
	spacer := row(1)
	fill(spacer, false)
	ui.queueToolbar.AddChild(spacer)
	ui.queueToolbar.AddChild(button("Ⅱ 全部暂停", func() { ui.setQueuePaused(true) }))
	ui.queueToolbar.AddChild(button("▷ 全部继续", func() { ui.setQueuePaused(false) }))
	ui.queueToolbar.AddChild(button("清空已完成", ui.clearFinished))
	ui.queueToolbar.AddChild(button("清空所有", ui.clearAllTransfers))
}
