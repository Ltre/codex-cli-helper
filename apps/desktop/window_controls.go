package main

import (
	"runtime"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
	"github.com/richardwilkes/unison/enums/mod"
)

var minimumWindow = geom.NewSize(1236, 696)

const (
	workspaceTitleGap float32 = 8
	titleAccountGap   float32 = 5
	titleSelectorMin  float32 = 64
)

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
	accountMin, accountSize, _ := accountBar.Sizes(geom.Size{})
	_, spacerSize, _ := spacer.Sizes(geom.Size{})
	navigationWidth := float32(0)
	for _, child := range children[:tail] {
		_, preferred, _ := child.Sizes(geom.Size{})
		navigationWidth += preferred.Width
	}
	available := right - left - navigationWidth - spacerSize.Width - titleAccountGap
	gap := min(workspaceTitleGap, max(4, (available-accountSize.Width)/float32(tail)))
	accountWidth := max(0, min(accountSize.Width, right-left, max(accountMin.Width, available-gap*float32(tail))))
	accountX := right - accountWidth
	placeTitleItem(accountBar, area, accountX, accountWidth)
	spacerRight := accountX - titleAccountGap
	navigationRight := max(left, spacerRight-spacerSize.Width-gap)
	for _, child := range children[:tail] {
		_, size, _ := child.Sizes(geom.Size{})
		width := max(0, min(size.Width, navigationRight-left))
		placeTitleItem(child, area, left, width)
		left = min(navigationRight+gap, left+width+gap)
	}
	spacer.SetFrameRect(geom.NewRect(left, area.Y, max(0, spacerRight-left), area.Height))
}

type titleAccountLayout struct{}

func (titleAccountLayout) LayoutSizes(panel *unison.Panel, _ geom.Size) (geom.Size, geom.Size, geom.Size) {
	minimum, size := geom.Size{}, geom.Size{}
	for index, child := range panel.Children() {
		childMin, preferred, _ := child.Sizes(geom.Size{})
		minimum.Width += childMin.Width
		size.Width += preferred.Width
		if index > 0 {
			minimum.Width += titleAccountGap
			size.Width += titleAccountGap
		}
		size.Height = max(size.Height, preferred.Height)
	}
	return minimum, size, unison.MaxSize(size)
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
		right -= titleAccountGap
	}
	placeTitleItem(children[0], area, area.X, right-area.X)
}

type titleSelectorsLayout struct{}

func (titleSelectorsLayout) LayoutSizes(panel *unison.Panel, _ geom.Size) (geom.Size, geom.Size, geom.Size) {
	children := panel.Children()
	_, left, _ := children[0].Sizes(geom.Size{})
	_, right, _ := children[1].Sizes(geom.Size{})
	size := geom.NewSize(left.Width+right.Width+titleAccountGap, max(left.Height, right.Height))
	minimum := geom.NewSize(min(titleSelectorMin, left.Width)+min(titleSelectorMin, right.Width)+titleAccountGap, size.Height)
	return minimum, size, unison.MaxSize(size)
}

func (titleSelectorsLayout) PerformLayout(panel *unison.Panel) {
	area := panel.ContentRect(false)
	children := panel.Children()
	_, left, _ := children[0].Sizes(geom.Size{})
	_, right, _ := children[1].Sizes(geom.Size{})
	width := max(0, area.Width-titleAccountGap)
	leftWidth := min(left.Width, max(width/2, width-right.Width))
	placeTitleItem(children[0], area, area.X, leftWidth)
	placeTitleItem(children[1], area, area.X+leftWidth+titleAccountGap, min(right.Width, width-leftWidth))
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
	controls.SetLayout(&unison.FlexLayout{Columns: 4, HSpacing: 8, VAlign: align.Middle})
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
