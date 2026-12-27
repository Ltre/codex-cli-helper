package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	"image/png"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/drag"
	"github.com/richardwilkes/unison/enums/align"
	"github.com/richardwilkes/unison/enums/mod"
	_ "golang.org/x/image/bmp"
	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

const desktopThumbLimit = 16 << 20

var thumbnailSlots = make(chan struct{}, 4)

type filePaneLayout struct{}

type pathToolbarLayout struct{}

func (pathToolbarLayout) LayoutSizes(_ *unison.Panel, hint geom.Size) (geom.Size, geom.Size, geom.Size) {
	minimum := geom.NewSize(275, 34)
	return minimum, hint.Max(minimum), unison.MaxSize(minimum)
}

func (pathToolbarLayout) PerformLayout(panel *unison.Panel) {
	area := panel.ContentRect(false)
	const buttonWidth, gap = 35, 5
	x := area.X
	for index, control := range panel.Children() {
		width := float32(buttonWidth)
		if index == 3 {
			width = max(0, area.Width-5*(buttonWidth+gap))
		}
		control.SetFrameRect(geom.NewRect(x, area.Y, width, area.Height))
		x += width + gap
	}
}

func (ui *desktopUI) openPanePath(pane *filePane, account *accountView, env environment, input string) {
	target := strings.TrimSpace(input)
	if account != nil {
		if ui.current != account || account.selected.ID != env.ID {
			return
		}
		target = strings.TrimPrefix(target, "/")
		if target != "" && !portable(target) {
			ui.notice.SetTitle("请输入该运行环境内的目录路径")
			return
		}
	} else if !filepath.IsAbs(target) {
		ui.notice.SetTitle("请输入本地绝对路径")
		return
	}
	ui.loadPane(pane, account, env, target, false)
}

func (ui *desktopUI) choosePaneFolder(pane *filePane, account *accountView, env environment) {
	title, hint := "选择本地文件夹", "选择当前目录下的文件夹，或输入绝对路径。"
	if account != nil {
		title, hint = "选择服务器文件夹", "选择当前目录下的文件夹，或输入以 / 开头的路径。"
	}
	input := field()
	input.SetText(paneLocation(account, pane.directory))
	ui.openDialog(title, hint, input, "打开", func() {
		ui.openPanePath(pane, account, env, input.Text())
	})
	choices := row(1)
	add := func(label, destination string) {
		key := flatButton(label, iconFolder, func() { input.SetText(destination) })
		key.HAlign = align.Start
		fill(key, false)
		choices.AddChild(key)
	}
	if account == nil {
		parent := filepath.Dir(pane.directory)
		if parent != pane.directory {
			add("上一级", parent)
		}
	} else if pane.directory != "" {
		parent := path.Dir(pane.directory)
		if parent == "." {
			parent = ""
		}
		add("上一级", "/"+parent)
	}
	for _, entry := range pane.entries {
		if !entry.Directory || entry.Unsupported {
			continue
		}
		destination := "/" + entry.Path
		if account == nil {
			destination = filepath.Join(pane.directory, entry.Name)
		}
		add(shorten(entry.Name, 30), destination)
	}
	if len(choices.Children()) > 0 {
		list := scroll(choices)
		list.SetLayoutData(&unison.FlexLayoutData{HAlign: align.Fill, HGrab: true, SizeHint: geom.NewSize(260, min(166, float32(36*len(choices.Children()))))})
		ui.dialog.AddChildAtIndex(list, len(ui.dialog.Children())-1)
		ui.contents.MarkForLayoutAndRedraw()
	}
}

func (filePaneLayout) LayoutSizes(_ *unison.Panel, hint geom.Size) (geom.Size, geom.Size, geom.Size) {
	minimum := geom.NewSize(470, 195)
	return minimum, hint.Max(minimum), unison.MaxSize(minimum)
}

func (filePaneLayout) PerformLayout(panel *unison.Panel) {
	area := panel.ContentRect(false)
	y := area.Y
	for index, child := range panel.Children() {
		height := float32(34)
		if index == 3 {
			height = max(0, area.Bottom()-y)
		}
		child.SetFrameRect(geom.NewRect(area.X, y, area.Width, height))
		y += height + 7
	}
}

func (ui *desktopUI) selectEnvironmentButton(account *accountView) *unison.Button {
	control := button("", nil)
	control.Font = unison.SystemFont.Face().Font(12)
	control.Drawable = graphic(iconServer, "#44587a", 15)
	control.HAlign = align.Start
	control.CornerRadius = geom.NewUniformSize(7)
	setDropdownTitle(control, shorten(account.selected.String(), 13))
	control.Tooltip = unison.NewTooltipWithText(account.selected.String())
	control.ClickCallback = func() {
		ui.closeAccountPopup()
		popup := row(1)
		popup.SetBorder(unison.NewCompoundBorder(unison.NewLineBorder(desktopLine, geom.NewUniformSize(8), geom.NewUniformInsets(1), false), unison.NewEmptyBorder(geom.NewUniformInsets(5))))
		surface(popup, desktopCard, 8)
		for _, env := range account.environments() {
			title := shorten(env.String(), 15)
			if env.ID == account.selected.ID {
				title += "  ✓"
			}
			key := button(title, func() {
				ui.chooseEnvironment(account, env)
				ui.display()
			})
			key.Tooltip = unison.NewTooltipWithText(env.String())
			key.HAlign = align.Start
			if env.ID == account.selected.ID {
				key.BackgroundInk, key.EdgeInk = selectionColor, selectionColor
			}
			fill(key, false)
			popup.AddChild(key)
		}
		bounds := control.RectToRoot(control.ContentRect(false))
		anchor := geom.NewPoint(bounds.Right()-234, bounds.Bottom()+6)
		ui.accountPopup, ui.popupAnchor = popup, &anchor
		ui.contents.AddChildAtIndex(popup, 0)
		ui.contents.MarkForLayoutAndRedraw()
	}
	return control
}

func (ui *desktopUI) thumbnail(pane *filePane, account *accountView, env environment, entry fileInfo, size float32) unison.Drawable {
	var key string
	ext := strings.ToLower(filepath.Ext(entry.Name))
	if entry.Directory || entry.Unsupported || entry.Size > desktopThumbLimit || !strings.Contains("|.png|.jpg|.jpeg|.gif|.bmp|.webp|.avif|", "|"+ext+"|") {
		return nil
	}
	client := (*webClient)(nil)
	directory := pane.directory
	if account == nil {
		key = "local:" + filepath.Join(directory, entry.Name) + ":" + entry.Modified
	} else {
		client = account.client
		key = "remote:" + env.ID + "/" + entry.Path + ":" + entry.Version
	}
	if thumbnail, ok := ui.thumbnailCache[key]; ok {
		if thumbnail == nil {
			return nil
		}
		return &unison.SizedDrawable{Drawable: thumbnail, Size: geom.NewUniformSize(size)}
	}
	if ui.thumbnailPending[key] || len(ui.thumbnailPending) >= 100 {
		return nil
	}
	ui.thumbnailPending[key] = true
	go func() {
		thumbnailSlots <- struct{}{}
		raw, err := thumbnailBytes(client, directory, env.ID, entry)
		<-thumbnailSlots
		unison.InvokeTask(func() {
			delete(ui.thumbnailPending, key)
			if !ui.window.IsValid() {
				return
			}
			if len(ui.thumbnailCache) >= 512 {
				clear(ui.thumbnailCache)
			}
			var thumbnail *unison.Image
			if err == nil {
				thumbnail, _ = unison.NewImageFromBytes(raw, geom.NewPoint(1, 1))
			}
			ui.thumbnailCache[key] = thumbnail
			if pane.directory == directory && thumbnail != nil {
				pane.panel.MarkForRedraw()
			}
		})
	}()
	return nil
}

func (ui *desktopUI) attachThumbnail(item *unison.Label, pane *filePane, account *accountView, env environment, entry fileInfo, size float32) {
	// A label only requests its thumbnail after the scroll viewport paints it.
	item.DrawCallback = func(canvas *unison.Canvas, rect geom.Rect) {
		if thumb := ui.thumbnail(pane, account, env, entry, size); thumb != nil {
			item.Drawable = thumb
			item.DrawCallback = item.DefaultDraw
		}
		item.DefaultDraw(canvas, rect)
	}
}

func thumbnailBytes(client *webClient, directory, environment string, entry fileInfo) ([]byte, error) {
	var raw io.ReadCloser
	if client != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		query := url.Values{"environment": {environment}, "path": {entry.Path}, "source": {"upload"}, "thumbnail": {"1"}}
		response, err := client.request(ctx, http.MethodGet, "/api/files/preview", query, nil, "", -1)
		if err != nil {
			return nil, err
		}
		defer response.Body.Close()
		return io.ReadAll(io.LimitReader(response.Body, 512<<10))
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	if err := checkLocalItem(root, entry); err != nil {
		return nil, err
	}
	raw, err = root.Open(entry.Name)
	if err != nil {
		return nil, err
	}
	defer raw.Close()
	content, err := io.ReadAll(io.LimitReader(raw, desktopThumbLimit+1))
	if err != nil {
		return nil, err
	}
	if len(content) > desktopThumbLimit {
		return nil, errors.New("图片过大")
	}
	config, _, err := image.DecodeConfig(bytes.NewReader(content))
	if err != nil {
		return nil, err
	}
	if config.Width <= 0 || config.Height <= 0 || int64(config.Width)*int64(config.Height) > 24_000_000 {
		return nil, errors.New("图片尺寸超出范围")
	}
	source, _, err := image.Decode(bytes.NewReader(content))
	if err != nil {
		return nil, err
	}
	target := image.NewRGBA(image.Rect(0, 0, 144, 144))
	scale := 144.0 / float64(max(config.Width, config.Height))
	w, h := max(1, int(scale*float64(config.Width))), max(1, int(scale*float64(config.Height)))
	area := image.Rect((144-w)/2, (144-h)/2, (144+w)/2, (144+h)/2)
	draw.ApproxBiLinear.Scale(target, area, source, source.Bounds(), draw.Src, nil)
	var buffer bytes.Buffer
	err = png.Encode(&buffer, target)
	return buffer.Bytes(), err
}

func (ui *desktopUI) fileInputHandlers(panel *unison.Panel, pane *filePane, account *accountView, env environment, entry fileInfo) {
	var press geom.Point
	var sourceDirectory string
	var pressed bool
	panel.MouseDownCallback = func(where geom.Point, mouse, clicks int, modifiers mod.Modifiers) bool {
		if pane.loading || entry.Unsupported {
			return false
		}
		switch mouse {
		case unison.ButtonRight:
			if len(pane.marked) != 0 && !pane.marked[entry.Path] {
				return true
			}
			ui.openFileMenu(panel.PointToRoot(where), pane, account, env, entry)
		case unison.ButtonLeft:
			pane.rows.RequestFocus()
			if modifiers.ShiftDown() {
				ui.selectFile(pane, account, env, entry, true)
			} else if clicks == 2 {
				if entry.Directory {
					destination := entry.Path
					if account == nil {
						destination = filepath.Join(pane.directory, entry.Name)
					}
					ui.loadPane(pane, account, env, destination, false)
				}
			} else if account == nil {
				press, sourceDirectory, pressed = where, pane.directory, true
			} else {
				ui.selectFile(pane, account, env, entry, false)
			}
		default:
			return false
		}
		return true
	}
	if account == nil {
		panel.MouseUpCallback = func(where geom.Point, mouse int, _ mod.Modifiers) bool {
			click := pressed && mouse == unison.ButtonLeft && where.In(panel.ContentRect(true)) && pane.directory == sourceDirectory
			pressed = false
			if click {
				ui.selectFile(pane, nil, env, entry, false)
			}
			return click
		}
		panel.MouseDragCallback = func(where geom.Point, mouse int, _ mod.Modifiers) bool {
			if !pressed || mouse != unison.ButtonLeft || pane.directory != sourceDirectory {
				return false
			}
			dx, dy := where.X-press.X, where.Y-press.Y
			if dx*dx+dy*dy < 25 {
				return true
			}
			pressed = false
			items := []fileInfo{entry}
			if pane.marked[entry.Path] {
				items = pane.selectedEntries()
			}
			paths := make([]string, 0, len(items))
			for _, item := range items {
				paths = append(paths, filepath.Join(sourceDirectory, item.Name))
			}
			payload, err := json.Marshal(paths)
			if err != nil {
				return false
			}
			panel.StartDrag(nil, where, func() {}, drag.Copy, drag.Data{Type: localUploadDragType, Data: payload})
			return true
		}
	}
}

func (pane *filePane) selectedEntries() []fileInfo {
	var entries []fileInfo
	for _, entry := range pane.entries {
		if pane.marked[entry.Path] && !entry.Unsupported {
			entries = append(entries, entry)
		}
	}
	return entries
}

func navigateSelection(pane *filePane) {
	marked := make(map[string]bool)
	hasAnchor := false
	for _, entry := range pane.entries {
		if entry.Unsupported {
			continue
		}
		if entry.Path == pane.anchor {
			hasAnchor = true
		}
		if pane.marked[entry.Path] {
			marked[entry.Path] = true
		}
	}
	pane.marked = marked
	if !hasAnchor {
		pane.anchor = ""
	}
}

func (ui *desktopUI) selectFile(pane *filePane, account *accountView, env environment, entry fileInfo, extend bool) {
	if pane.loading || entry.Unsupported {
		return
	}
	first, last := -1, -1
	if extend && pane.anchor != "" {
		for i, item := range pane.entries {
			if item.Path == pane.anchor {
				first = i
			}
			if item.Path == entry.Path {
				last = i
			}
		}
	}
	if first >= 0 && last >= 0 {
		pane.marked = make(map[string]bool)
		for _, item := range pane.entries[min(first, last) : max(first, last)+1] {
			if !item.Unsupported {
				pane.marked[item.Path] = true
			}
		}
	} else {
		if pane.marked[entry.Path] {
			delete(pane.marked, entry.Path)
		} else {
			pane.marked[entry.Path] = true
		}
		pane.anchor = entry.Path
	}
	pane.rows.RequestFocus()
	ui.drawPane(pane, account, env)
}

func (ui *desktopUI) updateSelectionButtons(pane *filePane) {
	if pane.selectAll == nil {
		return
	}
	controls := pane.selectAll.Parent()
	if len(pane.marked) > 0 && pane.deselect.Parent() == nil {
		controls.AddChildAtIndex(pane.deselect, len(controls.Children())-1)
	} else if len(pane.marked) == 0 && pane.deselect.Parent() != nil {
		pane.deselect.RemoveFromParent()
	}
}

func (ui *desktopUI) selectAllFiles(pane *filePane, account *accountView, env environment) {
	if pane.loading {
		return
	}
	for _, entry := range pane.entries {
		if !entry.Unsupported {
			pane.marked[entry.Path] = true
		}
	}
	pane.rows.RequestFocus()
	ui.drawPane(pane, account, env)
}

func (ui *desktopUI) clearSelection(pane *filePane, account *accountView, env environment) {
	clear(pane.marked)
	pane.anchor = ""
	ui.drawPane(pane, account, env)
}

const gridStepX, gridStepY = 88, 68
const gridIconSize = 32

type iconGridLayout struct{}

func gridColumns(width float32) int {
	return max(1, int(width)/gridStepX)
}

func (iconGridLayout) LayoutSizes(panel *unison.Panel, hint geom.Size) (geom.Size, geom.Size, geom.Size) {
	width := hint.Width
	if width <= 0 {
		width = gridStepX * 5
	}
	columns := gridColumns(width)
	rows := (len(panel.Children()) + columns - 1) / columns
	size := geom.NewSize(width, float32(rows*gridStepY))
	return geom.NewSize(gridStepX, gridStepY), size, unison.MaxSize(size)
}

func (iconGridLayout) PerformLayout(panel *unison.Panel) {
	area := panel.ContentRect(false)
	columns := gridColumns(area.Width)
	width := area.Width / float32(columns)
	for index, item := range panel.Children() {
		column := index % columns
		x := area.X + float32(column)*width
		right := area.X + float32(column+1)*width
		if column == columns-1 {
			right = area.Right()
		}
		y := area.Y + float32(index/columns*gridStepY)
		item.SetFrameRect(geom.NewRect(x, y, max(0, right-x), gridStepY))
	}
}

func (ui *desktopUI) drawGrid(pane *filePane, account *accountView, env environment) {
	if pane.entryViews == nil || !pane.renderedGrid {
		pane.rows.SetLayout(iconGridLayout{})
	}
	pane.drawEntries(true, nil, func(entry fileInfo, selected, _ bool) *unison.Panel {
		tile := row(1)
		tile.SetLayout(&unison.FlexLayout{Columns: 1, VSpacing: 3})
		tile.SetBorder(unison.NewEmptyBorder(geom.Insets{Top: 7, Left: 3, Right: 3}))
		if selected {
			mark := graphic(iconDone, "#0861ff", 14)
			tile.DrawOverCallback = func(canvas *unison.Canvas, _ geom.Rect) {
				mark.DrawInRect(canvas, geom.NewRect(8, 7, 13, 13), nil, nil)
			}
		}
		icon := label("")
		icon.HAlign = align.Middle
		icon.Drawable = graphic(iconFile, "#344155", gridIconSize)
		if entry.Directory {
			icon.Drawable = folderIcon(gridIconSize)
		}
		ui.attachThumbnail(icon, pane, account, env, entry, gridIconSize)
		icon.SetLayoutData(&unison.FlexLayoutData{HGrab: true, HAlign: align.Fill, SizeHint: geom.NewSize(gridIconSize, gridIconSize+2)})
		tile.AddChild(icon)
		name := tableText(entry.Name)
		value := []rune(entry.Name)
		if name.Text.Width() > gridStepX-9 {
			for len(value) > 0 {
				value = value[:len(value)-1]
				name.SetTitle(string(value) + "…")
				if name.Text.Width() <= gridStepX-9 {
					break
				}
			}
		}
		name.HAlign = align.Middle
		name.Tooltip = unison.NewTooltipWithText(entry.Name)
		fill(name, false)
		tile.AddChild(name)
		ui.fileInputHandlers(tile, pane, account, env, entry)
		if account != nil && entry.Directory && !entry.Unsupported {
			ui.installUploadDrop(icon.AsPanel(), pane, account, env, entry.Path)
			ui.installUploadDrop(name.AsPanel(), pane, account, env, entry.Path)
		}
		return tile
	})
}

func paneLocation(account *accountView, directory string) string {
	if account == nil {
		return directory
	}
	return "/" + path.Clean("/" + directory)[1:]
}
