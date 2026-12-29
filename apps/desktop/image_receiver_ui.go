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

func (ui *desktopUI) configureReceiver(client *webClient, prior, mapping string) {
	if ui.receiver == nil {
		return
	}
	if mapping == "" {
		mapping = "生图"
	}
	dialog := unison.NewOpenDialog()
	dialog.SetCanChooseFiles(false)
	dialog.SetCanChooseDirectories(true)
	dialog.SetInitialDirectory(prior)
	if !dialog.RunModal() || len(dialog.Paths()) != 1 {
		return
	}
	root := dialog.Paths()[0]
	config := row(1)
	value := field()
	value.SetText(mapping)
	config.AddChild(label("生图工作流本地子目录"))
	config.AddChild(value)
	ui.openDialog("保存接收目录", root, config, "保存", func() {
		if err := ui.receiver.configure(client, root, strings.TrimSpace(value.Text())); err != nil {
			ui.openDialog("接收配置未保存", err.Error(), nil, "关闭", nil)
			return
		}
		ui.receiver.attach(client)
		ui.drawReceiver()
	})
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
	root, mapping, problem, records := ui.receiver.snapshot(receiverKey(client))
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
	fmt.Fprint(&signature, receiverKey(client), root, mapping, problem)
	for _, item := range records {
		fmt.Fprint(&signature, item.ID, item.Cursor, item.Status, item.Error, item.Received)
	}
	if signature.String() == ui.receiverSignature {
		return
	}
	ui.receiverSignature = signature.String()
	rows.RemoveAllChildren()
	action := row(2)
	fill(action, false)
	if root == "" {
		action.AddChild(receiverLine("请先为 " + client.account.Username + " 选择接收基准目录。"))
		action.AddChild(button("选择目录", func() { ui.configureReceiver(client, "", "") }))
		rows.AddChild(action)
		rows.MarkForLayoutAndRedraw()
		return
	}
	action.AddChild(receiverLine(client.account.Username + " · " + filepath.Join(root, filepath.FromSlash(mapping))))
	action.AddChild(button("更改接收目录", func() { ui.configureReceiver(client, root, mapping) }))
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
		entry.AddChild(receiverLine(description))
		status := label(item.Status)
		if item.Error != "" {
			status.Tooltip = unison.NewTooltipWithText(item.Error)
		}
		entry.AddChild(status)
		file := button("删除文件", func() { ui.confirmRemoveReceived(client, item, false) })
		folder := button("删除所在目录", func() { ui.confirmRemoveReceived(client, item, true) })
		file.SetEnabled(item.Received != "")
		folder.SetEnabled(item.Received != "")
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
	ui.openDialog("删除接收到本地的内容", "本地 "+filepath.Join(item.Root, target)+"\n服务器 "+remote, options, "确认删除", func() {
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
