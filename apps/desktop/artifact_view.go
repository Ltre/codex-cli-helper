package main

import (
	"bytes"
	_ "embed"
	"errors"
	"fmt"
	"image"
	"image/png"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
	"github.com/richardwilkes/unison/enums/mod"
)

//go:embed assets/artifact-folder.png
var artifactFolderPNG []byte

const artifactCardHeight = 50

type artifactCardLayout struct{ unison.FlexLayout }

func (layout *artifactCardLayout) LayoutSizes(card *unison.Panel, hint geom.Size) (geom.Size, geom.Size, geom.Size) {
	minimum, preferred, maximum := layout.FlexLayout.LayoutSizes(card, hint)
	minimum.Height, preferred.Height, maximum.Height = artifactCardHeight, artifactCardHeight, artifactCardHeight
	return minimum, preferred, maximum
}

type artifactFolderImage struct {
	image  *unison.Image
	source geom.Rect
}

func (icon artifactFolderImage) LogicalSize() geom.Size {
	height := float32(artifactCardHeight * .8)
	return geom.NewSize(height*icon.source.Width/icon.source.Height, height)
}

func (icon artifactFolderImage) DrawInRect(canvas *unison.Canvas, destination geom.Rect, options *unison.SamplingOptions, paint *unison.Paint) {
	canvas.DrawImageRectInRect(icon.image, icon.source, destination, options, paint)
}

func makeArtifactFolderImage() unison.Drawable {
	decoded, err := png.Decode(bytes.NewReader(artifactFolderPNG))
	if err != nil {
		return graphic(iconFolder, "#ad7b1a", artifactCardHeight*.8)
	}
	var bounds image.Rectangle
	for y := decoded.Bounds().Min.Y; y < decoded.Bounds().Max.Y; y++ {
		for x := decoded.Bounds().Min.X; x < decoded.Bounds().Max.X; x++ {
			_, _, _, alpha := decoded.At(x, y).RGBA()
			if alpha > 0 {
				bounds = bounds.Union(image.Rect(x, y, x+1, y+1))
			}
		}
	}
	art, err := unison.NewImageFromBytes(artifactFolderPNG, geom.NewPoint(1, 1))
	if err != nil || bounds.Empty() {
		return graphic(iconFolder, "#ad7b1a", artifactCardHeight*.8)
	}
	return artifactFolderImage{art, geom.NewRect(float32(bounds.Min.X), float32(bounds.Min.Y), float32(bounds.Dx()), float32(bounds.Dy()))}
}

type artifactPanel struct {
	tab                             *unison.Button
	panel, heading, sessions, files *unison.Panel
	folder                          unison.Drawable
	selected, error                 string
	closed                          map[string]map[string]bool
	revision                        uint64
	visible, timer, firstPrompt     bool
}

func (ui *desktopUI) openArtifacts() {
	if ui.current == nil {
		return
	}
	ui.closeWorkspace()
	ui.showingReceiver, ui.showingQueue, ui.signingIn = false, false, false
	view := &ui.artifactUI
	view.visible = true
	if view.panel == nil {
		view.panel = row(1)
		fill(view.panel, true)
		view.panel.SetBorder(unison.NewEmptyBorder(geom.NewUniformInsets(14)))
		view.heading, view.sessions, view.files = row(1), row(1), row(1)
		view.closed = make(map[string]map[string]bool)
		view.folder = makeArtifactFolderImage()
		fill(view.heading, false)
		columns := unison.NewPanel()
		columns.SetLayout(columnsLayout{widths: []float32{.35, .65}, height: 310, gap: 12})
		fill(columns, true)
		for _, items := range []*unison.Panel{view.sessions, view.files} {
			pane := row(1)
			pane.SetBorder(unison.NewCompoundBorder(unison.NewLineBorder(desktopLine, geom.NewUniformSize(8), geom.NewUniformInsets(1), false),
				unison.NewEmptyBorder(geom.NewUniformInsets(8))))
			pane.AddChild(scroll(items))
			columns.AddChild(pane)
		}
		view.panel.AddChild(view.heading)
		view.panel.AddChild(columns)
	}
	ui.display()
	ui.drawArtifacts(true)
	if ui.artifacts != nil && ui.artifacts.root() == "" && !view.firstPrompt {
		view.firstPrompt = true
		unison.InvokeTask(ui.chooseArtifactRoot)
	}
}

func (ui *desktopUI) chooseArtifactRoot() {
	if ui.artifacts == nil {
		return
	}
	old := ui.artifacts.root()
	choose := func() {
		dialog := unison.NewOpenDialog()
		dialog.SetCanChooseFiles(false)
		dialog.SetCanChooseDirectories(true)
		if old != "" {
			dialog.SetInitialDirectory(old)
		}
		if !dialog.RunModal() || len(dialog.Paths()) != 1 {
			return
		}
		selected := dialog.Paths()[0]
		apply := func() {
			if err := ui.artifacts.configure(selected); err != nil {
				ui.openDialog("无法设置总接收目录", "", receiverText(err.Error(), desktopText), "关闭", nil)
				return
			}
			ui.drawArtifacts(true)
		}
		if old == "" {
			apply()
			return
		}
		if strings.EqualFold(old, selected) {
			return
		}
		paths := row(1)
		paths.AddChild(artifactWarning("旧产物将保留原处。客户端将停止向旧目录同步，并在新目录重新核对、按需下载。"))
		paths.AddChild(caption("旧目录", ""))
		paths.AddChild(receiverText(old, desktopText))
		paths.AddChild(caption("新目录", ""))
		paths.AddChild(receiverText(selected, desktopText))
		ui.openDialog("确认切换总接收目录", "", paths, "确认切换", apply)
	}
	if old == "" {
		choose()
		return
	}
	ui.openDialog("更改影响全部账号", "", artifactWarning("此设置会同时影响全部 Web 账号、运行环境和会话的产物接收。"), "继续选择目录", choose)
}

func artifactWarning(message string) *unison.Panel {
	warning := row(1)
	warning.SetBorder(unison.NewEmptyBorder(geom.NewUniformInsets(9)))
	surface(warning, unison.RGB(255, 235, 237), 6)
	warning.AddChild(receiverText(message, unison.RGB(152, 32, 42)))
	fill(warning, false)
	return warning
}

func (ui *desktopUI) refreshArtifacts() {
	view := &ui.artifactUI
	if view.timer || !view.visible || !ui.window.IsValid() || ui.signingIn || ui.current == nil {
		return
	}
	view.timer = true
	unison.InvokeTaskAfter(func() {
		view.timer = false
		if view.visible && ui.window.IsValid() && !ui.signingIn && ui.current != nil {
			ui.drawArtifacts(false)
			ui.refreshArtifacts()
		}
	}, 500*time.Millisecond)
}

func (ui *desktopUI) drawArtifacts(force bool) {
	view := &ui.artifactUI
	if view.panel == nil {
		return
	}
	if ui.artifacts == nil {
		view.heading.RemoveAllChildren()
		view.heading.AddChild(artifactWarning("产物接收配置暂无法读取：" + view.error))
		return
	}
	revision, root, sessions, problems := ui.artifacts.view()
	if !force && revision == view.revision {
		return
	}
	view.revision = revision
	view.heading.RemoveAllChildren()
	view.sessions.RemoveAllChildren()
	view.files.RemoveAllChildren()
	top := row(2)
	fill(top, false)
	change := "选择总接收目录"
	if root != "" {
		change = "更改总接收目录"
	}
	top.AddChild(receiverText(root, desktopText))
	top.AddChild(button(change, ui.chooseArtifactRoot))
	view.heading.AddChild(top)
	view.heading.AddChild(receiverText("产物从服务器单向同步。本地修改会被服务器版本覆盖，如需编辑，请先复制到其他位置。", desktopText))
	if root == "" {
		view.sessions.AddChild(label("指定总接收目录后开始同步"))
		return
	}
	if len(problems) != 0 {
		view.heading.AddChild(artifactWarning(problems[0]))
	}
	if !slices.ContainsFunc(sessions, func(item artifactSessionView) bool { return item.Key == view.selected }) {
		view.selected = ""
		if len(sessions) != 0 {
			view.selected = sessions[0].Key
		}
	}
	if len(sessions) == 0 {
		view.sessions.AddChild(label("暂无已指定产物保存基准目录的会话"))
	}
	for _, session := range sessions {
		card := row(2)
		card.SetLayout(&artifactCardLayout{unison.FlexLayout{Columns: 2, HSpacing: 6}})
		fill(card, false)
		background := desktopStrip
		if session.Key == view.selected {
			background = selectionColor
		}
		surface(card, background, 6)
		name := session.Title
		if name == "" {
			name = "未命名会话"
		}
		pick := flatButton("", "", func() {
			view.selected = session.Key
			ui.drawArtifacts(true)
		})
		pick.Drawable, pick.HAlign = nil, align.Start
		scope := session.Username + " · " + session.Environment
		pick.Tooltip = unison.NewTooltipWithText(name + "\n" + scope)
		pick.DrawOverCallback = func(canvas *unison.Canvas, _ geom.Rect) {
			bounds := pick.ContentRect(false)
			for index, value := range []string{name, scope} {
				font, ink := unison.EmphasizedSystemFont.Face().Font(14), desktopText
				if index == 1 {
					font, ink = unison.SystemFont.Face().Font(12), unison.RGB(81, 96, 118)
				}
				decoration := &unison.TextDecoration{Font: font, OnBackgroundInk: ink}
				text := unison.NewText(value, decoration)
				width := max(0, bounds.Width-21)
				if text.Width() > width {
					count := text.RuneIndexForPosition(width)
					text = unison.NewText(text.Slice(0, count).String()+"…", decoration)
				}
				text.Draw(canvas, geom.NewPoint(bounds.X+7, bounds.Y+18+float32(index*17)))
			}
		}
		pick.SetLayoutData(&unison.FlexLayoutData{HGrab: true, HAlign: align.Fill, VAlign: align.Fill})
		open := flatButton("", "", func() { ui.locateArtifact(session.Key, "", true) })
		open.Drawable, open.DrawableOnlyHMargin, open.DrawableOnlyVMargin = view.folder, 5, 0
		open.SetTitle("")
		open.Tooltip = unison.NewTooltipWithText("在文件资源管理器中打开会话产物目录")
		card.AddChild(pick)
		card.AddChild(open)
		view.sessions.AddChild(card)
		if session.Key == view.selected {
			ui.drawArtifactTree(session)
		}
	}
	view.panel.MarkForLayoutAndRedraw()
}

type artifactCount struct{ ready, total int }

func (ui *desktopUI) drawArtifactTree(session artifactSessionView) {
	view := &ui.artifactUI
	if session.Error != "" {
		view.files.AddChild(artifactWarning(session.Error))
	}
	view.files.AddChild(receiverText("/"+session.Directory, desktopText))
	if len(session.Entries) == 0 {
		view.files.AddChild(label("暂无产物"))
		return
	}
	closed := view.closed[session.Key]
	if closed == nil {
		closed = make(map[string]bool)
		view.closed[session.Key] = closed
	}
	children, counts, directories := map[string][]artifactRow{}, map[string]artifactCount{}, map[string]bool{}
	for _, item := range session.Entries {
		if item.Directory {
			directories[item.Path] = true
		}
		if !item.Directory && item.State != artifactDeleted {
			for parent := artifactParent(item.Path); parent != "."; parent = artifactParent(parent) {
				count := counts[parent]
				count.total++
				if item.State == artifactReady {
					count.ready++
				}
				counts[parent] = count
			}
		}
	}
	for _, item := range session.Entries {
		parent := artifactParent(item.Path)
		if !directories[parent] {
			parent = "."
		}
		children[parent] = append(children[parent], item)
	}
	var draw func(string, int)
	draw = func(parent string, depth int) {
		entries := children[parent]
		slices.SortFunc(entries, func(a, b artifactRow) int {
			if a.Directory != b.Directory {
				if a.Directory {
					return -1
				}
				return 1
			}
			return strings.Compare(a.Path, b.Path)
		})
		for _, item := range entries {
			line := row(3)
			line.SetLayout(&unison.FlexLayout{Columns: 3, HSpacing: 5})
			line.SetBorder(unison.NewEmptyBorder(geom.Insets{Left: float32(min(depth, 14) * 16), Right: 6}))
			fill(line, false)
			name, mark, state := path.Base(item.Path), "", item.State
			if item.Directory {
				expand := "▾"
				if closed[item.Path] {
					expand = "▸"
				}
				control := flatButton(expand, "", func() { closed[item.Path] = !closed[item.Path]; ui.drawArtifacts(true) })
				control.Drawable = nil
				control.SetTitle(expand)
				control.Tooltip = unison.NewTooltipWithText("展开或折叠目录")
				line.AddChild(control)
				count := counts[item.Path]
				name += fmt.Sprintf("  %d/%d", count.ready, count.total)
				if state == artifactReady && count.ready < count.total {
					state = artifactPending
				}
			} else {
				line.AddChild(label("  "))
			}
			file := receiverLine(name)
			status := tableText(state)
			switch state {
			case artifactReady:
				mark, status.OnBackgroundInk = "✓ ", downloadColor
			case artifactActive:
				mark, status.OnBackgroundInk = "● ", unison.RGB(157, 103, 0)
				file.OnBackgroundInk = status.OnBackgroundInk
			case artifactPending, artifactWriting:
				file.OnBackgroundInk = unison.RGB(106, 119, 139)
			default:
				status.OnBackgroundInk = unison.RGB(152, 32, 42)
			}
			status.SetTitle(mark + state)
			if item.Detail != "" {
				status.Tooltip = unison.NewTooltipWithText(item.Detail)
			}
			line.AddChild(file)
			line.AddChild(status)
			handleMenu := func(panel *unison.Panel) {
				panel.MouseDownCallback = func(where geom.Point, mouse, _ int, _ mod.Modifiers) bool {
					if mouse != unison.ButtonRight {
						return false
					}
					ui.openArtifactMenu(panel.PointToRoot(where), session.Key, item)
					return true
				}
			}
			for _, source := range []*unison.Panel{line, file.AsPanel(), status.AsPanel()} {
				handleMenu(source)
			}
			view.files.AddChild(line)
			if item.Directory && !closed[item.Path] && item.Path != parent {
				draw(item.Path, depth+1)
			}
		}
	}
	draw(".", 0)
}

func (ui *desktopUI) openArtifactMenu(anchor geom.Point, key string, item artifactRow) {
	ui.closeAccountPopup()
	menu := row(1)
	menu.SetBorder(unison.NewCompoundBorder(unison.NewLineBorder(desktopLine, geom.NewUniformSize(8), geom.NewUniformInsets(1), false),
		unison.NewEmptyBorder(geom.NewUniformInsets(6))))
	surface(menu, desktopCard, 8)
	for _, action := range []struct {
		title, icon string
		run         func()
	}{
		{"以Explorer定位打开", iconFolder, func() { ui.locateArtifact(key, item.Path, item.Directory) }},
		{"重新下载", iconDownload, func() { ui.artifacts.recheck(key, item.Path) }},
	} {
		button := flatButton(action.title, action.icon, func() { ui.closeAccountPopup(); action.run() })
		button.HAlign = align.Start
		fill(button, false)
		menu.AddChild(button)
	}
	ui.accountPopup, ui.popupAnchor = menu, &anchor
	ui.contents.AddChildAtIndex(menu, 0)
	ui.contents.MarkForLayoutAndRedraw()
}

func (ui *desktopUI) locateArtifact(key, relative string, directory bool) {
	target, err := ui.artifacts.localArtifactPath(key, relative, directory)
	if err == nil && directory {
		err = openInExplorer(target)
	} else if err == nil {
		process := exec.Command("explorer.exe", "/select,", target)
		err = process.Start()
		if err == nil {
			go func() { _ = process.Wait() }()
		}
	}
	if err != nil {
		ui.openDialog("无法定位本地产物", "", receiverText(err.Error(), desktopText), "关闭", nil)
	}
}

func (s *artifactSync) localArtifactPath(key, relative string, directory bool) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	job := s.jobs[key]
	if job == nil || job.view.Location == "" {
		return "", errors.New("本地接收目录尚未建立")
	}
	if relative != "" && !artifactRelative(relative) {
		return "", errors.New("产物路径无效")
	}
	location := filepath.Join(job.view.Location, filepath.FromSlash(relative))
	actual, err := filepath.EvalSymlinks(location)
	if errors.Is(err, os.ErrNotExist) {
		return "", errors.New("此产物尚未下载到本地")
	}
	if err != nil {
		return "", err
	}
	if !strings.EqualFold(actual, location) {
		return "", errors.New("本地产物路径已变化")
	}
	stat, err := os.Lstat(location)
	if err != nil {
		return "", err
	}
	if directory && stat.IsDir() || !directory && stat.Mode().IsRegular() {
		return location, nil
	}
	return "", errors.New("此产物的本地类型已变化")
}
