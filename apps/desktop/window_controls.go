package main

import (
	"runtime"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
	"github.com/richardwilkes/unison/enums/mod"
)

var minimumWindow = geom.NewSize(1236, 696)

const workspaceTitleGap float32 = 16

type workspaceTitleLayout struct{}

func (workspaceTitleLayout) LayoutSizes(_ *unison.Panel, hint geom.Size) (geom.Size, geom.Size, geom.Size) {
	return geom.Size{}, hint, unison.MaxSize(hint)
}

func placeTitleItem(child *unison.Panel, area geom.Rect, x, width float32) {
	_, preferred, _ := child.Sizes(geom.Size{})
	height := min(preferred.Height, area.Height)
	child.SetFrameRect(geom.NewRect(x, area.Y+(area.Height-height)/2, max(0, width), height))
}

func (workspaceTitleLayout) PerformLayout(panel *unison.Panel) {
	children := panel.Children()
	if len(children) < 4 {
		return
	}
	area := panel.ContentRect(false)
	tail := len(children) - 3
	windowControls := children[tail+2]
	_, controlsSize, _ := windowControls.Sizes(geom.Size{})
	right := area.Right() - controlsSize.Width
	placeTitleItem(windowControls, area, right, controlsSize.Width)
	right -= workspaceTitleGap
	left := area.X
	accountBar, spacer := children[tail+1], children[tail]
	for _, child := range children[:tail] {
		_, size, _ := child.Sizes(geom.Size{})
		width := max(0, min(size.Width, right-left))
		placeTitleItem(child, area, left, width)
		left += width + workspaceTitleGap
	}
	_, accountSize, _ := accountBar.Sizes(geom.Size{})
	_, spacerSize, _ := spacer.Sizes(geom.Size{})
	accountWidth := max(0, min(accountSize.Width, right-left-spacerSize.Width))
	accountX := right - accountWidth
	placeTitleItem(accountBar, area, accountX, accountWidth)
	spacer.SetFrameRect(geom.NewRect(left, area.Y, max(0, accountX-left-workspaceTitleGap), area.Height))
}

type titleAccountLayout struct{}

func (titleAccountLayout) LayoutSizes(panel *unison.Panel, _ geom.Size) (geom.Size, geom.Size, geom.Size) {
	size := geom.Size{}
	for index, child := range panel.Children() {
		_, preferred, _ := child.Sizes(geom.Size{})
		size.Width += preferred.Width
		if index > 0 {
			size.Width += 8
		}
		size.Height = max(size.Height, preferred.Height)
	}
	return geom.Size{}, size, unison.MaxSize(size)
}

func (titleAccountLayout) PerformLayout(panel *unison.Panel) {
	area := panel.ContentRect(false)
	children := panel.Children()
	if len(children) != 3 {
		return
	}
	right := area.Right()
	for index := len(children) - 1; index > 0; index-- {
		_, preferred, _ := children[index].Sizes(geom.Size{})
		width := max(0, min(preferred.Width, right-area.X))
		right -= width
		placeTitleItem(children[index], area, right, width)
		right -= 8
	}
	placeTitleItem(children[0], area, area.X, right-area.X)
}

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
