package main

import (
	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
	"github.com/richardwilkes/unison/enums/mod"
	"runtime"
)

var minimumWindow = geom.NewSize(1236, 696)

func (ui *desktopUI) toggleMaximize() {
	if previous := ui.restoreFrame; previous != nil {
		ui.restoreFrame = nil
		ui.window.SetFrameRect(*previous)
	} else if display := ui.window.Display(); display != nil {
		frame := ui.window.FrameRect()
		work := display.Usable
		if runtime.GOOS == "windows" {
			work.Size = work.Size.DivPt(display.Scale)
		}
		ui.restoreFrame = &frame
		ui.window.SetFrameRect(work)
	}
	ui.refreshMaximizeIcons()
}

func (ui *desktopUI) refreshMaximizeIcons() {
	icon, title := "M5 5h14v14H5z", "最大化"
	if ui.restoreFrame != nil {
		icon, title = "M5 8h11v11H5z M8 8V5h11v11h-3", "向下还原"
	}
	for _, control := range ui.maximizeKeys {
		control.Drawable = graphic(icon, "#111827", 17)
		control.Tooltip = unison.NewTooltipWithText(title)
		control.MarkForRedraw()
	}
}

func (ui *desktopUI) windowControls() *unison.Panel {
	controls := row(4)
	controls.SetLayout(&unison.FlexLayout{Columns: 4, HSpacing: 12, VAlign: align.Middle})
	divider := designRow([]float32{1}, 20)
	divider.SetLayoutData(&unison.FlexLayoutData{SizeHint: geom.NewSize(1, 20)})
	surface(divider, desktopLine, 0)
	controls.AddChild(divider)
	items := []struct {
		name, icon string
		action     func()
	}{
		{"最小化", "M5 12h14", ui.window.Minimize},
		{"最大化", "M5 5h14v14H5z", ui.toggleMaximize},
		{"关闭", "M5 5l14 14 M19 5L5 19", func() { ui.window.AttemptClose() }},
	}
	for _, item := range items {
		key := flatButton("", item.icon, item.action)
		key.DrawableOnlyHMargin, key.DrawableOnlyVMargin = 9, 6
		key.Tooltip = unison.NewTooltipWithText(item.name)
		controls.AddChild(key)
		if item.name == "最大化" {
			ui.maximizeKeys = append(ui.maximizeKeys, key)
		}
	}
	ui.refreshMaximizeIcons()
	return controls
}

func (ui *desktopUI) enableTitleDrag(spacer *unison.Panel) {
	var anchor geom.Point
	spacer.MouseDownCallback = func(where geom.Point, button, clicks int, _ mod.Modifiers) bool {
		if button != unison.ButtonLeft {
			return false
		}
		if clicks == 2 {
			ui.toggleMaximize()
		}
		anchor = spacer.PointToRoot(where)
		return true
	}
	spacer.MouseDragCallback = func(where geom.Point, button int, _ mod.Modifiers) bool {
		if button == unison.ButtonLeft && ui.restoreFrame == nil {
			current := spacer.PointToRoot(where)
			frame := ui.window.FrameRect()
			frame.X += current.X - anchor.X
			frame.Y += current.Y - anchor.Y
			ui.window.SetFrameRect(frame)
		}
		return true
	}
}
