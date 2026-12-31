package main

import (
	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
	"github.com/richardwilkes/unison/enums/paintstyle"
)

const loginCanvasWidth, loginCanvasHeight = 1648, 928

var addAccountBackground = unison.MustSVGFromContentString(`<svg xmlns="http://www.w3.org/2000/svg" width="1648" height="928" viewBox="0 0 1648 928"><defs><linearGradient id="bg" x2="1" y2="1"><stop stop-color="#f7f7fc"/><stop offset="1" stop-color="#f1f3fc"/></linearGradient></defs><rect width="1648" height="928" fill="url(#bg)"/><path d="M1392 75H1648V280Q1490 228 1392 75Z" fill="#f0f0fb"/><path d="M0 698Q140 730 370 928H0Z" fill="#f0f1fb"/><path d="M0 755Q135 775 258 928H0Z" fill="#f4f5fd"/></svg>`)

type loginScene struct {
	ui *desktopUI
}

type loginHeaderLayout struct{}

func (loginHeaderLayout) LayoutSizes(_ *unison.Panel, hint geom.Size) (geom.Size, geom.Size, geom.Size) {
	return geom.Size{}, hint, unison.MaxSize(hint)
}

func (loginHeaderLayout) PerformLayout(panel *unison.Panel) {
	area := panel.ContentRect(false)
	children := panel.Children()
	const padding = workspaceTitleGap
	place := func(child *unison.Panel, x, width, height float32) {
		height = min(height, area.Height)
		child.SetFrameRect(geom.NewRect(x, area.Y+(area.Height-height)/2, width, height))
	}
	right := area.Right()
	for index := len(children) - 1; index >= 2; index-- {
		child := children[index]
		if index == 2 {
			if len(child.Children()) == 0 {
				place(child, right, 0, 0)
				continue
			}
			control := child.Children()[0]
			_, preferred, _ := control.Sizes(geom.Size{})
			width, height := max(96, preferred.Width), min(36, area.Height)
			right -= width
			place(child, right, width, height)
			control.SetFrameRect(geom.NewRect(0, 0, width, height))
		} else {
			_, preferred, _ := child.Sizes(geom.Size{})
			right -= preferred.Width
			place(child, right, preferred.Width, preferred.Height)
		}
		right -= padding
	}
	_, brand, _ := children[0].Sizes(geom.Size{})
	place(children[0], area.X, brand.Width, brand.Height)
	spacerLeft := area.X + brand.Width + padding
	children[1].SetFrameRect(geom.NewRect(spacerLeft, area.Y, max(0, right-spacerLeft), area.Height))
}

func (scene loginScene) LayoutSizes(_ *unison.Panel, hint geom.Size) (geom.Size, geom.Size, geom.Size) {
	preferred := hint.Max(minimumWindow)
	return minimumWindow, preferred, unison.MaxSize(preferred)
}

func (scene loginScene) PerformLayout(panel *unison.Panel) {
	area := panel.ContentRect(false)
	ui := scene.ui
	scale := min(1, area.Width/loginCanvasWidth, area.Height/loginCanvasHeight)
	band := 66 * scale
	ui.loginHeader.SetFrameRect(geom.NewRect(area.X, area.Y, area.Width, band))
	loginHeaderLayout{}.PerformLayout(ui.loginHeader)
	ui.body.SetFrameRect(geom.NewRect(area.X, area.Y+band, area.Width, area.Height-band))
	cardWidth, cardHeight := 1130*scale, 460*scale
	rect := geom.NewRect((area.Width-cardWidth)/2, (area.Height-band-cardHeight)/2, cardWidth, cardHeight)
	ui.loginForm.SetFrameRect(rect)
	ui.layoutAccountPopup(area, band)
	ui.layoutDialog(area)
}

type loginCard struct {
	ui *desktopUI
}

func (form loginCard) LayoutSizes(_ *unison.Panel, hint geom.Size) (geom.Size, geom.Size, geom.Size) {
	return hint, hint, unison.MaxSize(hint)
}

func (form loginCard) PerformLayout(panel *unison.Panel) {
	ui := form.ui
	w := panel.ContentRect(false).Width
	scale := w / 1130
	fieldX, fieldWidth, fieldHeight := float32(502), float32(541), float32(68)
	userY, passwordY, buttonY, buttonHeight := float32(106), float32(191), float32(280), float32(74)
	if ui.signingIn {
		ui.loginHeading.SetFrameRect(geom.NewRect(fieldX*scale, 48*scale, fieldWidth*scale, 42*scale))
	}
	ui.loginUserRow.SetFrameRect(geom.NewRect(fieldX*scale, userY*scale, fieldWidth*scale, fieldHeight*scale))
	ui.loginPassRow.SetFrameRect(geom.NewRect(fieldX*scale, passwordY*scale, fieldWidth*scale, fieldHeight*scale))
	ui.loginButton.SetFrameRect(geom.NewRect(fieldX*scale, buttonY*scale, fieldWidth*scale, buttonHeight*scale))
	ui.loginNote.SetFrameRect(geom.NewRect(fieldX*scale, (buttonY+buttonHeight+7)*scale, fieldWidth*scale, 32*scale))
}

func (ui *desktopUI) applyLoginDesign() {
	ui.contents.SetBorder(nil)
	ui.contents.SetLayout(loginScene{ui: ui})
	ui.body.SetLayout(loginCardBody{})
	ui.body.SetBorder(nil)
	ui.loginForm.SetLayout(loginCard{ui: ui})
	ui.loginForm.SetBorder(nil)
	ui.loginHeading.RemoveFromParent()
	ui.loginButton.CornerRadius = geom.NewUniformSize(10)
	ui.loginButton.Font = unison.EmphasizedSystemFont.Face().Font(16)
	ui.username.Font = unison.SystemFont.Face().Font(15)
	ui.password.Font = ui.username.Font
	ui.loginNote.HAlign = align.Middle

	start, end, corner := "#2364ed", "#1b5de9", float32(15)
	fillColor := unison.RGB(240, 245, 254)
	if ui.signingIn {
		ui.loginForm.AddChildAtIndex(ui.loginHeading, 0)
		ui.loginHeading.Font = unison.EmphasizedSystemFont.Face().Font(23)
		ui.loginHeading.SetTitle("登录其它账号")
		start, end, corner = "#5148f1", "#4b43eb", 23
		fillColor = unison.RGB(244, 245, 253)
	}
	ui.passwordToggle.RemoveFromParent()
	ui.loginPassRow.SetLayout(columnsLayout{widths: []float32{.135, .865}, height: 48})
	if ui.signingIn {
		ui.loginPassRow.SetLayout(columnsLayout{widths: []float32{.135, .778, .087}, height: 48})
		ui.loginPassRow.AddChild(ui.passwordToggle)
	}
	ui.password.ObscurementRune = '•'
	ui.loginButton.SetTitle("Login")
	if ui.signingIn {
		ui.loginButton.SetTitle("登录")
	}
	backdrop := fillColor
	ui.contents.DrawCallback = func(canvas *unison.Canvas, _ geom.Rect) {
		area := ui.contents.ContentRect(false)
		canvas.DrawRect(area, backdrop.Paint(canvas, area, paintstyle.Fill))
		if ui.signingIn {
			addAccountBackground.DrawInRect(canvas, area, nil, nil)
		}
		card := ui.loginForm.FrameRect()
		card.Y += ui.body.FrameRect().Y
		for i := 9; i >= 1; i-- {
			offset := float32(i)
			shadow := geom.NewRect(card.X-offset, card.Y+4-offset, card.Width+2*offset, card.Height+2*offset)
			ink := unison.ARGB(.007, 59, 65, 91)
			canvas.DrawRoundedRect(shadow, geom.NewUniformSize(corner+offset), ink.Paint(canvas, shadow, paintstyle.Fill))
		}
	}
	ui.loginForm.DrawCallback = func(canvas *unison.Canvas, _ geom.Rect) {
		bounds := ui.loginForm.ContentRect(false).Inset(geom.NewUniformInsets(0.5))
		radius := geom.NewUniformSize(corner)
		canvas.DrawRoundedRect(bounds, radius, desktopCard.Paint(canvas, bounds, paintstyle.Fill))
		outline := unison.RGB(233, 234, 237)
		canvas.DrawRoundedRect(bounds, radius, outline.Paint(canvas, bounds, paintstyle.Stroke))
		scale := bounds.Width / 1130
		top, height := float32(106)*scale, float32(248)*scale
		x := 453 * scale
		line := unison.RGB(220, 228, 241)
		canvas.DrawLine(geom.NewPoint(x, top), geom.NewPoint(x, top+height), line.Paint(canvas, bounds, paintstyle.Stroke))
		if image := loginImage(); image != nil {
			size := image.LogicalSize()
			width := height * size.Width / size.Height
			image.DrawInRect(canvas, geom.NewRect((x-width)/2, top, width, height), nil, nil)
		}
	}
	buttonSkin := unison.MustSVGFromContentString(`<svg xmlns="http://www.w3.org/2000/svg" width="503" height="63" viewBox="0 0 503 63" preserveAspectRatio="none"><defs><linearGradient id="fill" x2="1" y2="1"><stop stop-color="` + start + `"/><stop offset="1" stop-color="` + end + `"/></linearGradient></defs><rect width="503" height="63" rx="12" fill="url(#fill)"/></svg>`)
	ui.loginButton.DrawCallback = func(canvas *unison.Canvas, rect geom.Rect) {
		buttonSkin.DrawInRect(canvas, ui.loginButton.ContentRect(false), nil, nil)
		ui.loginButton.DefaultDraw(canvas, rect)
	}
	ui.loginButton.HideBase = true
}

// The scene places the card at its reference coordinates.
type loginCardBody struct{}

func (loginCardBody) LayoutSizes(_ *unison.Panel, hint geom.Size) (geom.Size, geom.Size, geom.Size) {
	return hint, hint, unison.MaxSize(hint)
}

func (loginCardBody) PerformLayout(_ *unison.Panel) {}
