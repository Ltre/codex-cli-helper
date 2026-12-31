package main

import (
	"fmt"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/check"
)

func (ui *desktopUI) openImageReceiver() {
	if ui.current == nil {
		return
	}
	ui.closeWorkspace()
	ui.artifactUI.visible = false
	ui.signingIn, ui.showingQueue, ui.showingReceiver = false, false, true
	if ui.receiverView == nil {
		ui.receiverView = row(1)
		fill(ui.receiverView, true)
		ui.receiverView.SetBorder(unison.NewEmptyBorder(geom.NewUniformInsets(16)))
		ui.receiverView.AddChild(caption("生图接收器", iconFolder))
		ui.receiverRows = row(1)
		ui.receiverView.AddChild(scroll(ui.receiverRows))
	}
	ui.display()
}

func (ui *desktopUI) configureReceiver(client *webClient, prior string) {
	if ui.receiver == nil {
		return
	}
	root := prior
	config := row(1)
	if prior != "" {
		warning := row(1)
		fill(warning, false)
		warning.SetBorder(unison.NewEmptyBorder(geom.NewUniformInsets(9)))
		surface(warning, unison.RGB(255, 235, 237), 6)
		warning.AddChild(receiverText("当前账号已指定接收目录，可能仍有文件在接收。更改前请核对现有任务。", unison.RGB(152, 32, 42)))
		config.AddChild(warning)
	}
	location := row(1)
	problem := row(1)
	fill(location, false)
	fill(problem, false)
	showLocation := func() {
		location.RemoveAllChildren()
		location.AddChild(receiverText(root, desktopText))
		problem.RemoveAllChildren()
		ui.contents.MarkForLayoutAndRedraw()
	}
	choose := func() bool {
		dialog := unison.NewOpenDialog()
		dialog.SetCanChooseFiles(false)
		dialog.SetCanChooseDirectories(true)
		dialog.SetInitialDirectory(root)
		if !dialog.RunModal() || len(dialog.Paths()) != 1 {
			return false
		}
		root = dialog.Paths()[0]
		showLocation()
		return true
	}
	if root == "" && !choose() {
		return
	}
	showLocation()
	config.AddChild(location)
	config.AddChild(button("重新选择目录", func() { choose() }))
	config.AddChild(problem)
	ui.openValidatedDialog("保存接收目录", "", config, "保存", "取消", func() bool {
		if err := ui.receiver.configure(client, root); err != nil {
			problem.RemoveAllChildren()
			problem.AddChild(receiverText(err.Error(), unison.RGB(152, 32, 42)))
			ui.contents.MarkForLayoutAndRedraw()
			return false
		}
		return true
	}, func() {
		ui.receiver.attach(client)
		ui.drawReceiver()
	})
}

func wrapReceiverText(text *unison.Text, width float32) []*unison.Text {
	var lines []*unison.Text
	for _, piece := range text.BreakToWidth(max(1, width)) {
		for length := len([]rune(piece.String())); piece.Width() > width && length > 1; length = len([]rune(piece.String())) {
			count := max(1, piece.RuneIndexForPosition(width))
			for count > 1 && piece.PositionForRuneIndex(count) > width {
				count--
			}
			lines = append(lines, piece.Slice(0, count))
			piece = piece.Slice(count, length)
		}
		lines = append(lines, piece)
	}
	return lines
}

func receiverText(value string, ink unison.Ink) *unison.Panel {
	panel := unison.NewPanel()
	fill(panel, false)
	font := unison.SystemFont.Face().Font(14)
	text := unison.NewText(value, &unison.TextDecoration{Font: font, OnBackgroundInk: ink})
	lineHeight := font.LineHeight() + 3
	panel.Tooltip = unison.NewTooltipWithText(value)
	panel.SetSizer(func(hint geom.Size) (geom.Size, geom.Size, geom.Size) {
		width := hint.Width
		if width <= 0 {
			width = min(text.Width(), 460)
		}
		height := float32(len(wrapReceiverText(text, width))) * lineHeight
		return geom.NewSize(1, lineHeight), geom.NewSize(width, height), geom.NewSize(10000, 10000)
	})
	panel.DrawCallback = func(canvas *unison.Canvas, _ geom.Rect) {
		bounds := panel.ContentRect(false)
		y := bounds.Y + font.Baseline()
		for _, line := range wrapReceiverText(text, bounds.Width) {
			line.Draw(canvas, geom.NewPoint(bounds.X, y))
			y += lineHeight
		}
	}
	return panel
}

func (ui *desktopUI) refreshReceiver() {
	if ui.receiverTimer || !ui.showingReceiver || !ui.window.IsValid() {
		return
	}
	ui.receiverTimer = true
	unison.InvokeTaskAfter(func() {
		ui.receiverTimer = false
		if ui.showingReceiver && ui.window.IsValid() {
			ui.drawReceiver()
			ui.refreshReceiver()
		}
	}, 2*time.Second)
}

func receiverLine(value string) *unison.Label {
	line := label(shorten(value, 82))
	line.Tooltip = unison.NewTooltipWithText(value)
	fill(line, false)
	return line
}

func (ui *desktopUI) drawReceiver() {
	if ui.receiverRows == nil || ui.current == nil {
		return
	}
	client := ui.current.client
	rows := ui.receiverRows
	if ui.receiver == nil {
		rows.RemoveAllChildren()
		rows.AddChild(label("接收配置暂无法读取：" + ui.receiverError))
		return
	}
	root, problem, records := ui.receiver.snapshot(receiverKey(client))
	slices.SortFunc(records, func(a, b imageReceipt) int {
		if a.Cursor > b.Cursor {
			return -1
		}
		if a.Cursor < b.Cursor {
			return 1
		}
		return strings.Compare(a.ID, b.ID)
	})
	var signature strings.Builder
	fmt.Fprint(&signature, receiverKey(client), root, problem)
	for _, item := range records {
		fmt.Fprint(&signature, item.ID, item.Cursor, item.Status, item.Error, item.Received, item.Acknowledged)
	}
	if signature.String() == ui.receiverSignature {
		return
	}
	ui.receiverSignature = signature.String()
	rows.RemoveAllChildren()
	action := row(3)
	fill(action, false)
	if root == "" {
		action.AddChild(receiverLine("请先为 " + client.account.Username + " 选择接收基准目录。"))
		action.AddChild(button("选择目录", func() { ui.configureReceiver(client, "") }))
		rows.AddChild(action)
		rows.MarkForLayoutAndRedraw()
		return
	}
	action.AddChild(receiverLine(client.account.Username + " · " + root))
	open := button("打开接收目录", func() {
		if ui.current == nil || ui.current.client != client {
			return
		}
		if err := ui.receiver.openDirectory(client, openInExplorer); err != nil {
			ui.openDialog("无法打开接收目录", "", receiverText(err.Error(), desktopText), "关闭", nil)
		}
	})
	open.BackgroundInk, open.EdgeInk = unison.RGB(255, 222, 105), unison.RGB(181, 126, 24)
	action.AddChild(open)
	action.AddChild(button("更改接收目录", func() { ui.configureReceiver(client, root) }))
	rows.AddChild(action)
	if problem != "" {
		rows.AddChild(receiverLine(problem))
	}
	if len(records) == 0 {
		rows.AddChild(label("暂无成品，正在等待交付。"))
	}
	for _, item := range records {
		entry := row(4)
		fill(entry, false)
		entry.SetBorder(unison.NewEmptyBorder(geom.NewUniformInsets(5)))
		surface(entry, desktopCard, 8)
		description := item.Path
		if item.Received != "" {
			description += " · " + item.Received
		}
		if item.Original {
			description += " · 原图"
		}
		entry.AddChild(receiverLine(description))
		statusText := item.Status
		if item.Status == "本地已接收" && !item.Acknowledged {
			statusText += " · 回执待同步"
		}
		status := label(statusText)
		if item.Error != "" {
			status.Tooltip = unison.NewTooltipWithText(item.Error)
		}
		entry.AddChild(status)
		file := button("删除文件", func() { ui.confirmRemoveReceived(client, item, false) })
		folder := button("删除所在目录", func() { ui.confirmRemoveReceived(client, item, true) })
		removable := item.Received != "" || item.Status == "已跳过" && item.State == "available" && item.Target != ""
		file.SetEnabled(removable)
		folder.SetEnabled(removable)
		entry.AddChild(file)
		entry.AddChild(folder)
		rows.AddChild(entry)
	}
	rows.MarkForLayoutAndRedraw()
}

func (ui *desktopUI) confirmRemoveReceived(client *webClient, item imageReceipt, directory bool) {
	target, remote := item.Target, item.Path
	if directory {
		target, remote = filepath.Dir(target), path.Dir(remote)
	}
	options := unison.NewCheckBox()
	options.SetTitle("同步删除服务器对应内容")
	options.State = check.Off
	options.SetEnabled(item.State != "missing")
	paths := row(1)
	fill(paths, false)
	paths.AddChild(caption("本地路径", ""))
	paths.AddChild(receiverText(filepath.Join(item.Root, target), desktopText))
	paths.AddChild(caption("服务器路径", ""))
	paths.AddChild(receiverText(remote, desktopText))
	paths.AddChild(options)
	ui.openDialog("删除接收到本地的内容", "", paths, "确认删除", func() {
		syncServer := options.State == check.On
		go func() {
			local, server := ui.receiver.remove(client, item, directory, syncServer)
			result := "本地删除完成"
			if local != nil {
				result = "本地删除未完成：" + local.Error()
			}
			if syncServer {
				if server == nil {
					result += "\n服务器删除完成"
				} else {
					result += "\n服务器删除未完成：" + server.Error()
				}
			}
			unison.InvokeTask(func() {
				if ui.window.IsValid() {
					ui.drawReceiver()
					ui.openDialog("删除结果", result, nil, "关闭", nil)
				}
			})
		}()
	})
}
