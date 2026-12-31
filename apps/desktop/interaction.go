package main

import (
	"fmt"
	"strings"
	"time"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/mod"
	"github.com/richardwilkes/unison/enums/paintstyle"
)

func interactiveButton(key *unison.Button) {
	var hover bool
	key.ClickAnimationTime = 0
	key.MouseEnterCallback = func(_ geom.Point, _ mod.Modifiers) bool { hover = true; key.MarkForRedraw(); return false }
	key.MouseExitCallback = func() bool { hover = false; key.MarkForRedraw(); return false }
	key.DrawCallback = func(canvas *unison.Canvas, rect geom.Rect) {
		key.DefaultDraw(canvas, rect)
		if hover && key.Enabled() {
			ink := unison.ARGB(.055, 27, 56, 101)
			if key.Pressed {
				ink = unison.ARGB(.14, 27, 56, 101)
			}
			bounds := key.ContentRect(false)
			canvas.DrawRoundedRect(bounds, key.CornerRadius, ink.Paint(canvas, bounds, paintstyle.Fill))
		}
	}
}

func drawWindowEdge(canvas *unison.Canvas, rect geom.Rect) {
	for index, opacity := range []float32{.25, .12, .055, .025} {
		inset := geom.NewUniformInsets(float32(index) + .5)
		bounds := rect.Inset(inset)
		ink := unison.ARGB(opacity, 82, 103, 143)
		canvas.DrawRoundedRect(bounds, geom.NewUniformSize(4), ink.Paint(canvas, bounds, paintstyle.Stroke))
	}
}

func fitDropdownTitle(control *unison.Button, title string, width float32) string {
	display := shorten(title, 24)
	for limit := len([]rune(display)); limit > 1 && unison.NewText(display, &control.TextDecoration).Width() > width; limit-- {
		display = shorten(title, limit-1)
	}
	return display
}

func setDropdownTitle(control *unison.Button, title string) {
	const caretPadding = "    "
	display := fitDropdownTitle(control, title, 116)
	control.SetTitle(display + caretPadding)
	interactiveButton(control)
	draw := control.DrawCallback
	caret := graphic("M6 9l6 6 6-6", "#43536a", 12)
	_, preferred, _ := control.Sizes(geom.Size{})
	labelWidth := unison.NewText(display, &control.TextDecoration).Width()
	var fitted *unison.Text
	var lastWidth float32
	control.DrawCallback = func(canvas *unison.Canvas, rect geom.Rect) {
		bounds := control.ContentRect(false)
		original := control.Text
		if bounds.Width < preferred.Width {
			if fitted == nil || lastWidth != bounds.Width {
				fitted = unison.NewText(fitDropdownTitle(control, title, labelWidth+bounds.Width-preferred.Width)+caretPadding, &control.TextDecoration)
				lastWidth = bounds.Width
			}
			control.Text = fitted
		}
		draw(canvas, rect)
		control.Text = original
		caret.DrawInRect(canvas, geom.NewRect(bounds.Right()-20, bounds.Y+(bounds.Height-12)/2, 12, 12), nil, nil)
	}
}

func (ui *desktopUI) setQueueCollapsed(value bool) {
	if value == ui.queueCollapsed {
		return
	}
	ui.queueCollapsed = value
	if value {
		ui.queueStrip.RemoveFromParent()
		ui.queueContent.RemoveFromParent()
		ui.queueCard.AddChild(ui.queueSummaryLine)
	} else {
		ui.queueSummaryLine.RemoveFromParent()
		ui.queueCard.AddChild(ui.queueStrip)
		ui.queueCard.AddChild(ui.queueContent)
	}
	ui.drawQueue()
}

func (ui *desktopUI) updateQueueSummary() {
	upload, download := 0, 0
	for _, task := range ui.visibleTasks() {
		if task.state != "传输中" {
			continue
		}
		count := max(1, task.progress.totalFiles-task.progress.files)
		if task.upload {
			upload += count
		} else {
			download += count
		}
	}
	ui.queueSummaryLine.SetTitle(fmt.Sprintf("↑ %d 个文件上传中      ↓ %d 个文件下载中      ⌃", upload, download))
}

func (ui *desktopUI) closeDialog() {
	if ui.overlay == nil {
		return
	}
	ui.overlay.RemoveFromParent()
	ui.overlay, ui.dialog = nil, nil
	ui.contents.MarkForLayoutAndRedraw()
}

func (ui *desktopUI) openDialog(title, message string, input unison.Paneler, confirm string, done func()) {
	ui.openDialogWithCancel(title, message, input, confirm, "取消", done)
}

func (ui *desktopUI) openDialogWithCancel(title, message string, input unison.Paneler, confirm, cancel string, done func()) {
	ui.openValidatedDialog(title, message, input, confirm, cancel, nil, done)
}

func (ui *desktopUI) openValidatedDialog(title, message string, input unison.Paneler, confirm, cancel string, valid func() bool, done func()) {
	ui.closeAccountPopup()
	ui.closeDialog()
	ui.overlay = unison.NewPanel()
	ui.overlay.MouseDownCallback = func(geom.Point, int, int, mod.Modifiers) bool { return true }
	surface(ui.overlay, unison.ARGB(.24, 30, 46, 72), 0)
	card := row(1)
	card.SetBorder(unison.NewCompoundBorder(unison.NewLineBorder(desktopLine, geom.NewUniformSize(12), geom.NewUniformInsets(1), false), unison.NewEmptyBorder(geom.NewUniformInsets(22))))
	surface(card, desktopCard, 12)
	card.AddChild(caption(title, ""))
	for _, part := range strings.Split(message, "\n") {
		if part == "" {
			continue
		}
		text := label(shorten(part, 49))
		text.Tooltip = unison.NewTooltipWithText(part)
		fill(text, false)
		card.AddChild(text)
	}
	if input != nil {
		card.AddChild(input)
	}
	actions := row(3)
	fill(actions, false)
	spacer := row(1)
	fill(spacer, false)
	actions.AddChild(spacer)
	if done != nil {
		actions.AddChild(button(cancel, ui.closeDialog))
	}
	commit := func() {
		if valid != nil && !valid() {
			return
		}
		ui.closeDialog()
		if done != nil {
			done()
		}
	}
	primary := button(confirm, commit)
	primary.BackgroundInk, primary.OnBackgroundInk = desktopAccent, desktopCard
	primary.SetTitle(confirm)
	actions.AddChild(primary)
	card.AddChild(actions)
	card.KeyDownCallback = func(key unison.KeyCode, _ mod.Modifiers, repeat bool) bool {
		if repeat {
			return false
		}
		switch key {
		case unison.KeyEscape:
			ui.closeDialog()
			return true
		case unison.KeyReturn:
			commit()
			return true
		}
		return false
	}
	ui.dialog = card
	ui.overlay.AddChild(card)
	ui.contents.AddChildAtIndex(ui.overlay, 0)
	ui.contents.MarkForLayoutAndRedraw()
	if field, ok := input.(*unison.Field); ok {
		field.RequestFocus()
	} else {
		primary.RequestFocus()
	}
}

func (ui *desktopUI) layoutDialog(area geom.Rect) {
	if ui.overlay == nil {
		return
	}
	ui.overlay.SetFrameRect(area)
	width := min(area.Width-48, float32(545))
	_, size, _ := ui.dialog.Sizes(geom.NewSize(width, 0))
	ui.dialog.SetFrameRect(geom.NewRect((area.Width-width)/2, (area.Height-size.Height)/2, width, size.Height))
}

func animateRefresh(pane *filePane) {
	normal := pane.refresh.DrawCallback
	icon := graphic(iconRefresh, "#0861ff", 17)
	started := time.Now()
	var tick func()
	tick = func() {
		if !pane.loading {
			pane.refresh.DrawCallback = normal
			pane.refresh.MarkForRedraw()
			return
		}
		pane.refresh.MarkForRedraw()
		time.AfterFunc(33*time.Millisecond, func() { unison.InvokeTask(tick) })
	}
	pane.refresh.DrawCallback = func(canvas *unison.Canvas, _ geom.Rect) {
		bounds := pane.refresh.ContentRect(false)
		center := geom.NewPoint(bounds.X+bounds.Width/2, bounds.Y+bounds.Height/2)
		canvas.Save()
		canvas.Translate(center)
		canvas.Rotate(float32(time.Since(started).Milliseconds()%900) * .4)
		icon.DrawInRect(canvas, geom.NewRect(-8.5, -8.5, 17, 17), nil, nil)
		canvas.Restore()
	}
	tick()
}
