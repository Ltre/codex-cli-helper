package main

import (
	"fmt"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
	"github.com/richardwilkes/unison/enums/check"
	"github.com/richardwilkes/unison/enums/paintstyle"
)

// The proportions follow the 1648×928 desktopUI SVG view boxes. Column gaps are
// excluded before applying widths so both panes stay aligned when resized.
type columnsLayout struct {
	widths      []float32
	height, gap float32
	center      bool
}

func (layout columnsLayout) LayoutSizes(panel *unison.Panel, hint geom.Size) (geom.Size, geom.Size, geom.Size) {
	minimum := geom.NewSize(20, layout.height)
	preferred := geom.NewSize(hint.Width, layout.height)
	if preferred.Width <= 0 {
		preferred.Width = 100
	}
	return minimum, preferred, unison.MaxSize(preferred)
}

func (layout columnsLayout) PerformLayout(panel *unison.Panel) {
	rect := panel.ContentRect(false)
	space := max(float32(0), rect.Width-layout.gap*float32(len(layout.widths)-1))
	x := rect.X
	for i, child := range panel.Children() {
		if i >= len(layout.widths) {
			break
		}
		width := space * layout.widths[i]
		y, height := rect.Y, rect.Height
		if layout.center {
			_, preferred, _ := child.Sizes(geom.NewSize(width, 0))
			height = min(height, preferred.Height)
			y += (rect.Height - height) / 2
		}
		child.SetFrameRect(geom.NewRect(x, y, width, height))
		x += width + layout.gap
	}
}

var directoryColumns = []float32{.067, .367, .155, .17, .241}
var taskColumns = []float32{.256, .087, .196, .181, .137, .143}

type transferLayout struct{ ui *desktopUI }

func (transferLayout) LayoutSizes(_ *unison.Panel, hint geom.Size) (geom.Size, geom.Size, geom.Size) {
	preferred := hint.Max(geom.NewSize(1080, 620))
	return geom.NewSize(800, 500), preferred, unison.MaxSize(preferred)
}

func (layout transferLayout) PerformLayout(panel *unison.Panel) {
	children := panel.Children()
	if len(children) != 3 {
		return
	}
	area := panel.ContentRect(false)
	queueRatio := float32(146.0 / 815)
	if layout.ui.compactQueueCount() > 1 {
		queueRatio = .38
	}
	queueHeight := min(layout.ui.contents.ContentRect(false).Height*.35, max(float32(104), area.Height*queueRatio))
	if layout.ui.queueCollapsed {
		queueHeight = 39
	}
	queueTop := area.Bottom() - queueHeight
	children[0].SetFrameRect(geom.NewRect(area.X, area.Y, area.Width, max(0, queueTop-area.Y-31)))
	children[1].SetFrameRect(geom.NewRect(area.X, queueTop-26, area.Width, 23))
	children[2].SetFrameRect(geom.NewRect(area.X, queueTop, area.Width, queueHeight))
}

func designRow(widths []float32, height float32) *unison.Panel {
	panel := unison.NewPanel()
	panel.SetLayout(columnsLayout{widths: widths, height: height})
	fill(panel, false)
	return panel
}

func centeredRow(widths []float32, height float32) *unison.Panel {
	panel := designRow(widths, height)
	panel.SetLayout(columnsLayout{widths: widths, height: height, center: true})
	return panel
}

type coloredSVG struct{ unison.DrawableSVG }

func (icon *coloredSVG) DrawInRect(canvas *unison.Canvas, rect geom.Rect, options *unison.SamplingOptions, _ *unison.Paint) {
	icon.SVG.DrawInRect(canvas, rect, options, nil)
}

func designCheck() *unison.CheckBox {
	box := unison.NewCheckBox()
	box.DrawCallback = func(canvas *unison.Canvas, rect geom.Rect) {
		x, y := rect.X+10, rect.Y+(rect.Height-15)/2
		square := geom.NewRect(x, y, 15, 15)
		fillColor, stroke := desktopCard, unison.RGB(143, 154, 170)
		if box.State == check.On {
			fillColor, stroke = desktopAccent, desktopAccent
		}
		canvas.DrawRoundedRect(square, geom.NewUniformSize(3), fillColor.Paint(canvas, square, paintstyle.Fill))
		outline := stroke.Paint(canvas, square, paintstyle.Stroke)
		outline.SetStrokeWidth(1.2)
		canvas.DrawRoundedRect(square, geom.NewUniformSize(3), outline)
		if box.State == check.On {
			mark := desktopCard.Paint(canvas, square, paintstyle.Stroke)
			mark.SetStrokeWidth(1.7)
			canvas.DrawLine(geom.NewPoint(x+3, y+8), geom.NewPoint(x+6, y+11), mark)
			canvas.DrawLine(geom.NewPoint(x+6, y+11), geom.NewPoint(x+12, y+4), mark)
		}
	}
	return box
}

func flatButton(title, icon string, action func()) *unison.Button {
	control := button(title, action)
	control.HideBase = true
	control.Font = unison.EmphasizedSystemFont.Face().Font(13)
	control.Drawable = graphic(icon, "#111827", 17)
	control.SetTitle(title)
	return control
}

func fileToolbarButton(title, icon string, action func()) *unison.Button {
	control := flatButton(title, icon, action)
	if icon == "" {
		control.Drawable = nil
	}
	control.HMargin, control.DrawableOnlyHMargin, control.Gap = 6, 7, 4
	return control
}

type fileToolbarLayout struct{ leading int }

const fileToolbarGap float32 = 4

func (fileToolbarLayout) LayoutSizes(panel *unison.Panel, _ geom.Size) (geom.Size, geom.Size, geom.Size) {
	buttons := panel.Children()
	width := fileToolbarGap * float32(max(0, len(buttons)-1))
	for _, control := range buttons {
		_, preferred, _ := control.Sizes(geom.Size{})
		width += preferred.Width
	}
	size := geom.NewSize(width, 34)
	return size, size, unison.MaxSize(size)
}

func (layout fileToolbarLayout) PerformLayout(panel *unison.Panel) {
	area := panel.ContentRect(false)
	buttons := panel.Children()
	x := area.X
	for _, control := range buttons[:layout.leading] {
		_, preferred, _ := control.Sizes(geom.Size{})
		control.SetFrameRect(geom.NewRect(x, area.Y, preferred.Width, area.Height))
		x += preferred.Width + fileToolbarGap
	}
	x = area.Right()
	for index := len(buttons) - 1; index >= layout.leading; index-- {
		control := buttons[index]
		_, preferred, _ := control.Sizes(geom.Size{})
		x -= preferred.Width
		control.SetFrameRect(geom.NewRect(x, area.Y, preferred.Width, area.Height))
		x -= fileToolbarGap
	}
}

func activeTab(control *unison.Button, active bool) {
	control.OnBackgroundInk = desktopText
	control.DrawCallback = control.DefaultDraw
	if active {
		control.OnBackgroundInk = desktopAccent
		control.DrawCallback = func(canvas *unison.Canvas, rect geom.Rect) {
			control.DefaultDraw(canvas, rect)
			bounds := control.ContentRect(false)
			line := geom.NewRect(bounds.X, bounds.Bottom()-2, bounds.Width, 2)
			canvas.DrawRoundedRect(line, geom.NewUniformSize(1), desktopAccent.Paint(canvas, line, paintstyle.Fill))
		}
	}
	control.SetTitle(control.Text.String())
	control.MarkForRedraw()
}

func pathInput(input *unison.Field) *unison.Panel {
	frame := designRow([]float32{.09, .91}, 33)
	frame.SetBorder(unison.NewCompoundBorder(unison.NewLineBorder(desktopLine, geom.NewUniformSize(8), geom.NewUniformInsets(1), false), unison.NewEmptyBorder(geom.Insets{Left: 9, Right: 7, Top: 3, Bottom: 3})))
	folder := label("")
	folder.Drawable = folderIcon(17)
	input.SetBorder(unison.NewEmptyBorder(geom.NewUniformInsets(2)))
	frame.AddChild(folder)
	frame.AddChild(input)
	fill(frame, false)
	return frame
}

func folderIcon(size float32) unison.Drawable {
	svg := unison.MustSVGFromContentString(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="#e8ae32" d="M2 5a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"/><rect x="2" y="8" width="20" height="13" rx="2" fill="#ffd16b"/></svg>`)
	return &coloredSVG{unison.DrawableSVG{SVG: svg, Size: geom.NewUniformSize(size)}}
}

func accountAvatar(red, green, blue uint8) unison.Drawable {
	color := fmt.Sprintf("#%02x%02x%02x", red, green, blue)
	svg := unison.MustSVGFromContentString(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><circle cx="12" cy="12" r="12" fill="` + color + `"/><circle cx="12" cy="8" r="3" fill="#fff"/><path fill="#fff" d="M6 18a6 6 0 0 1 12 0z"/></svg>`)
	return &coloredSVG{unison.DrawableSVG{SVG: svg, Size: geom.NewUniformSize(20)}}
}

func progressTrack(ratio float32, accent unison.Color) *unison.Panel {
	track := designRow([]float32{1}, 9)
	ratio = min(1, max(0, ratio))
	track.DrawCallback = func(canvas *unison.Canvas, rect geom.Rect) {
		bounds := track.ContentRect(false)
		base := geom.NewRect(bounds.X, bounds.Y+1, max(0, bounds.Width-24), 7)
		radius := geom.NewUniformSize(3.5)
		color := unison.RGB(224, 228, 233)
		canvas.DrawRoundedRect(base, radius, color.Paint(canvas, base, paintstyle.Fill))
		part := geom.NewRect(base.X, base.Y, base.Width*ratio, base.Height)
		canvas.DrawRoundedRect(part, radius, accent.Paint(canvas, part, paintstyle.Fill))
	}
	return track
}

func graphic(path, color string, size float32) unison.Drawable {
	svg := unison.MustSVGFromContentString(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="` + path + `" fill="none" stroke="` + color + `" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/></svg>`)
	return &coloredSVG{unison.DrawableSVG{SVG: svg, Size: geom.NewUniformSize(size)}}
}

const (
	iconFolder   = "M3 7h7l2 2h9v11H3z M3 7V5h7l2 2h8v2"
	iconClock    = "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M12 6v6l4 2"
	iconComputer = "M2 3h20v14H2z M12 17v5 M7 22h10"
	iconServer   = "M4 2h16a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z M4 14h16a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2z M6 5h.01 M6 17h.01"
	iconFile     = "M6 3h8l5 5v13H6z M14 3v6h5 M9 13h7 M9 16h7"
	iconHelp     = "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M9 9a3 3 0 1 1 4 2.8c-1 .5-1 1.2-1 2.2 M12 17h.01"
	iconTerminal = "M3 4h18v16H3z M7 9l3 3-3 3 M13 15h4"
	iconUser     = "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2 M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0"
	iconLock     = "M5 10h14a1 1 0 0 1 1 1v9H4v-9a1 1 0 0 1 1-1z M7 10V7a5 5 0 0 1 10 0v3 M12 14v3"
	iconGear     = "M10 2h4l1 3 3 1 3-1 2 4-2 2v2l2 2-2 4-3-1-3 1-1 3h-4l-1-3-3-1-3 1-2-4 2-2v-2L1 9l2-4 3 1 3-1z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0"
	iconDownload = "M12 3v13m-5-5 5 5 5-5 M4 17v4h16v-4"
	iconUpload   = "M12 16V3m-5 5 5-5 5 5 M4 17v4h16v-4"
	iconDone     = "M4 12l5 5L20 6"
	iconAlert    = "M12 3 2 20h20z M12 9v4 M12 16h.01"
	iconRefresh  = "M20 10a8 8 0 1 0-.3 6 M20 3v7h-7"
	iconTrash    = "M3 6h18M9 6V3h6v3 M6 6l1 15h10l1-15 M10 10v7m4-7v7"
	iconPencil   = "M4 16 16 4l4 4L8 20H4z M13 7l4 4"
	iconNewDir   = "M3 6h7l2 2h9v11H3z m11-7v5m-2.5-2.5h5"
	iconNewFile  = "M6 3h8l5 5v13H6z M14 3v6h5 M12 11v7m-3.5-3.5h7"
	iconEyeOff   = "M3 3l18 18 M10 10a3 3 0 0 0 4 4 M6 6C3 8 2 12 2 12s4 7 10 7c2 0 4-1 5-2 M9 5h3c6 0 10 7 10 7s-1 2-3 4"
	iconLogout   = "M10 4H4v16h6 M9 12h12m-4-4 4 4-4 4"
)

func caption(value, icon string) *unison.Label {
	control := label(value)
	control.Font = unison.EmphasizedSystemFont.Face().Font(15)
	control.OnBackgroundInk = desktopText
	if icon != "" {
		control.Drawable = graphic(icon, "#0862ee", 19)
	}
	control.SetTitle(value)
	control.VAlign = align.Middle
	return control
}

func loginInput(input *unison.Field, symbol string) *unison.Panel {
	frame := designRow([]float32{.135, .865}, 48)
	frame.SetLayoutData(&unison.FlexLayoutData{HAlign: align.Fill, HGrab: true, MinSize: geom.NewSize(420, 48)})
	frame.SetBorder(unison.NewCompoundBorder(unison.NewLineBorder(unison.RGB(217, 221, 228), geom.NewUniformSize(10), geom.NewUniformInsets(1), false), unison.NewEmptyBorder(geom.Insets{Left: 22, Right: 12, Top: 8, Bottom: 5})))
	icon := label("")
	icon.Drawable = graphic(symbol, "#303640", 22)
	unison.UninstallFocusBorders(input, input)
	input.SetBorder(unison.NewEmptyBorder(geom.Insets{Left: 2, Right: 2, Top: 3, Bottom: 3}))
	input.Watermark = ""
	input.EditableInk = unison.ARGB(0, 255, 255, 255)
	input.BackgroundInk = input.EditableInk
	frame.AddChild(icon)
	frame.AddChild(input)
	return frame
}
