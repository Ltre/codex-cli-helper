package main

import (
	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
	"github.com/richardwilkes/unison/enums/mod"
)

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
		{"最大化 / 还原", "M5 5h14v14H5z", ui.window.Maximize},
		{"关闭", "M5 5l14 14 M19 5L5 19", func() { ui.window.AttemptClose() }},
	}
	for _, item := range items {
		key := flatButton("", item.icon, item.action)
		key.DrawableOnlyHMargin, key.DrawableOnlyVMargin = 9, 6
		key.Tooltip = unison.NewTooltipWithText(item.name)
		controls.AddChild(key)
	}
	return controls
}

func (ui *desktopUI) enableTitleDrag(spacer *unison.Panel) {
	var anchor geom.Point
	spacer.MouseDownCallback = func(where geom.Point, button, clicks int, _ mod.Modifiers) bool {
		if button != unison.ButtonLeft {
			return false
		}
		if clicks == 2 {
			ui.window.Maximize()
		}
		anchor = spacer.PointToRoot(where)
		return true
	}
	spacer.MouseDragCallback = func(where geom.Point, button int, _ mod.Modifiers) bool {
		if button == unison.ButtonLeft && !ui.window.IsMaximized() {
			current := spacer.PointToRoot(where)
			frame := ui.window.FrameRect()
			frame.X += current.X - anchor.X
			frame.Y += current.Y - anchor.Y
			ui.window.SetFrameRect(frame)
		}
		return true
	}
}
