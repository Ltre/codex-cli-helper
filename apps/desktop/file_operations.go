package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
)

func leafName(name string) bool { return portable(name) && !strings.Contains(name, "/") }

func checkLocalItem(root *os.Root, entry fileInfo) error {
	if !leafName(entry.Name) {
		return errors.New("文件名越界")
	}
	actual, err := root.Lstat(entry.Name)
	if err != nil {
		return err
	}
	if (entry.identity != nil && (!os.SameFile(entry.identity, actual) || entry.identity.ModTime() != actual.ModTime())) ||
		actual.IsDir() != entry.Directory || (!actual.IsDir() && !actual.Mode().IsRegular()) {
		return errors.New("文件或目录已变化，请刷新后再操作")
	}
	return nil
}

func localEdit(root *os.Root, entry fileInfo, action, name string) error {
	if action != "删除" && !leafName(name) {
		return errors.New("名称无效")
	}
	switch action {
	case "新建目录":
		return root.Mkdir(name, 0700)
	case "新建文件":
		file, err := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		return file.Close()
	case "删除", "重命名":
		if entry.identity == nil {
			return errors.New("缺少文件身份，请刷新后再操作")
		}
		if err := checkLocalItem(root, entry); err != nil {
			return err
		}
	default:
		return errors.New("不支持的文件操作")
	}
	if action == "重命名" {
		return renameLocal(root, entry, ".", name)
	}
	var entropy [16]byte
	if _, err := rand.Read(entropy[:]); err != nil {
		return err
	}
	stage := ".codex-transfer-delete-" + hex.EncodeToString(entropy[:])
	if err := root.Mkdir(stage, 0700); err != nil {
		return err
	}
	destination := filepath.Join(stage, "item")
	if err := renameLocal(root, entry, stage, "item"); err != nil {
		_ = root.Remove(stage)
		return err
	}
	selected, err := root.Lstat(destination)
	if err != nil || !os.SameFile(selected, entry.identity) || selected.ModTime() != entry.identity.ModTime() {
		return fmt.Errorf("文件已变化，内容保留在 %s，未删除", destination)
	}
	if err := root.RemoveAll(destination); err != nil {
		return err
	}
	return root.Remove(stage)
}

func (ui *desktopUI) openFileMenu(anchor geom.Point, pane *filePane, account *accountView, env environment, entry fileInfo) {
	ui.closeAccountPopup()
	menu := row(1)
	menu.SetBorder(unison.NewCompoundBorder(unison.NewLineBorder(desktopLine, geom.NewUniformSize(10), geom.NewUniformInsets(1), false), unison.NewEmptyBorder(geom.NewUniformInsets(6))))
	surface(menu, desktopCard, 10)
	add := func(title, icon string, action func()) {
		key := flatButton(title, icon, func() { ui.closeAccountPopup(); action() })
		key.HAlign = align.Start
		fill(key, false)
		menu.AddChild(key)
	}
	verb, direction := "上传到远程目录", iconUpload
	if account != nil {
		verb, direction = "下载到本地目录", iconDownload
	}
	add(verb, direction, func() {
		items := []fileInfo{entry}
		if pane.marked[entry.Path] {
			items = pane.selectedEntries()
		}
		ui.confirmTransfer(pane, account, env, items)
	})
	if len(pane.selectedEntries()) < 2 {
		add("重命名", iconPencil, func() { ui.edit(pane, account, env, entry, "重命名") })
	}
	add("删除", iconTrash, func() {
		items := []fileInfo{entry}
		if pane.marked[entry.Path] {
			items = pane.selectedEntries()
		}
		ui.deleteEntries(pane, account, env, items)
	})
	ui.accountPopup, ui.popupAnchor = menu, &anchor
	ui.contents.AddChildAtIndex(menu, 0)
	ui.contents.MarkForLayoutAndRedraw()
}

func (ui *desktopUI) edit(pane *filePane, account *accountView, env environment, entry fileInfo, action string) {
	if action == "删除" {
		ui.deleteEntries(pane, account, env, []fileInfo{entry})
		return
	}
	directory := pane.directory
	if pane.loading || entry.Unsupported {
		return
	}
	client := (*webClient)(nil)
	if account != nil {
		client = account.client
	}
	var rootIdentity fs.FileInfo
	if client == nil {
		rootIdentity, _ = os.Lstat(directory)
		if rootIdentity == nil || !rootIdentity.IsDir() || rootIdentity.Mode()&os.ModeSymlink != 0 || !os.SameFile(rootIdentity, rootIdentity) {
			ui.notice.SetTitle("本地目录已变化，请重新打开。")
			return
		}
	}
	run := func(name string) {
		if !leafName(name) || name == entry.Name {
			ui.notice.SetTitle("名称无效或未变化")
			return
		}
		if pane.directory != directory || pane.loading || (account != nil && (ui.current != account || account.client != client || account.selected.ID != env.ID)) {
			ui.notice.SetTitle("目录或账号已切换，请重新确认。")
			return
		}
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			var err error
			if client != nil {
				location := path.Join(directory, name)
				switch action {
				case "新建目录":
					err = client.fileAction(ctx, env.ID, "/api/files/folder", map[string]string{"path": location})
				case "新建文件":
					err = client.uploadFile(ctx, env.ID, location, 0, strings.NewReader(""))
				case "重命名":
					err = client.fileAction(ctx, env.ID, "/api/files/rename", map[string]string{"source": entry.Path, "destination": location, "expected": entry.Version})
				}
			} else {
				var root *os.Root
				root, err = os.OpenRoot(directory)
				if err == nil {
					defer root.Close()
					current, identityErr := root.Stat(".")
					if identityErr != nil || !os.SameFile(current, rootIdentity) {
						err = errors.New("本地目录已变化，请重新打开")
					} else {
						err = localEdit(root, entry, action, name)
					}
				}
			}
			unison.InvokeTask(func() {
				if !ui.window.IsValid() {
					return
				}
				if err != nil {
					ui.notice.SetTitle(action + "失败：" + err.Error())
					return
				}
				ui.notice.SetTitle(action + "完成")
				if pane.directory == directory {
					ui.loadPane(pane, account, env, directory, true)
				}
			})
		}()
	}
	input := field()
	input.SetText(entry.Name)
	ui.openDialog(action, paneLocation(account, directory), input, "确定", func() { run(strings.TrimSpace(input.Text())) })
}

func (ui *desktopUI) deleteEntries(pane *filePane, account *accountView, env environment, entries []fileInfo) {
	if !pane.loaded || pane.loading || len(entries) == 0 {
		ui.notice.SetTitle("请先勾选要删除的文件或目录。")
		return
	}
	directory := pane.directory
	entries = append([]fileInfo(nil), entries...)
	var client *webClient
	var identity fs.FileInfo
	if account != nil {
		client = account.client
	} else {
		identity, _ = os.Lstat(directory)
		if identity == nil || !identity.IsDir() || !filepath.IsAbs(directory) {
			ui.notice.SetTitle("本地目录已变化，请重新打开。")
			return
		}
	}
	for _, entry := range entries {
		if entry.Unsupported || !leafName(entry.Name) || (client != nil && (entry.Path != path.Join(directory, entry.Name) || entry.Version == "")) {
			ui.notice.SetTitle("选中项目的路径或版本已变化，请刷新。")
			return
		}
	}
	message := "所选本地文件和文件夹会被永久删除。"
	if client != nil {
		message = "所选项目将移入服务器回收站。"
	}
	summary := entries[0].Name
	if len(entries) > 1 {
		summary = fmt.Sprintf("%s 等 %d 项", summary, len(entries))
	}
	ui.openDialog("删除 "+shorten(summary, 28)+"？", paneLocation(account, directory)+"\n"+message, nil, "确认删除", func() {
		if pane.directory != directory || pane.loading || account != nil && (ui.current != account || account.client != client || account.selected.ID != env.ID) {
			ui.notice.SetTitle("目录或账号已切换，请重新确认。")
			return
		}
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			var root *os.Root
			var problem error
			if client == nil {
				root, problem = os.OpenRoot(directory)
				if problem == nil {
					defer root.Close()
					current, err := root.Stat(".")
					if err != nil || !os.SameFile(current, identity) {
						problem = errors.New("本地目录已变化，请重新打开")
					}
				}
			}
			removed := 0
			for _, entry := range entries {
				if problem != nil {
					break
				}
				if client == nil {
					problem = localEdit(root, entry, "删除", "")
				} else {
					problem = client.fileAction(ctx, env.ID, "/api/files/trash", map[string]string{"path": entry.Path, "expected": entry.Version})
				}
				if problem == nil {
					removed++
				}
			}
			unison.InvokeTask(func() {
				if !ui.window.IsValid() {
					return
				}
				result := fmt.Sprintf("已删除 %d/%d 项", removed, len(entries))
				if problem != nil {
					result += "。其余操作已停止：" + problem.Error()
				}
				ui.notice.SetTitle(result)
				if pane.directory == directory && !pane.loading {
					ui.loadPane(pane, account, env, directory, true)
				}
			})
		}()
	})
}

func (ui *desktopUI) confirmTransfer(pane *filePane, account *accountView, env environment, entries []fileInfo) {
	if ui.current == nil || pane.loading || ui.current.selected.ID == "" {
		return
	}
	upload := account == nil
	view := ui.current
	client := view.client
	remote := ui.remotePane(view)
	if !upload && (view != account || remote != pane || view.selected.ID != env.ID) {
		return
	}
	if !remote.loaded || !ui.local.loaded || remote.loading || ui.local.loading {
		ui.notice.SetTitle("请等待两侧目录读取完成。")
		return
	}
	localName, remoteName := ui.local.directory, remote.directory
	selection := make([]fileInfo, 0, len(entries))
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.Unsupported || !leafName(entry.Name) || (!upload && entry.Path != path.Join(remoteName, entry.Name)) {
			ui.notice.SetTitle("无效选择，请刷新目录。")
			return
		}
		names = append(names, entry.Name)
		entry.Path = entry.Name
		selection = append(selection, entry)
	}
	if len(selection) == 0 {
		return
	}
	identity, err := os.Lstat(localName)
	if err != nil || !identity.IsDir() || !filepath.IsAbs(localName) {
		ui.notice.SetTitle("本地目录已变化，请重新打开。")
		return
	}
	verb, target := "上传", "/"+remoteName
	if !upload {
		verb, target = "下载", localName
	}
	label := strings.Join(names, "、")
	if len(names) > 3 {
		label = fmt.Sprintf("%s 等 %d 项", strings.Join(names[:3], "、"), len(names))
	}
	environment := view.selected.ID
	ui.openDialog("确认"+verb, fmt.Sprintf("确定将 %s %s 到 %s 吗？", label, verb, target), nil, verb, func() {
		if ui.current != view || view.client != client || view.selected.ID != environment || ui.local.directory != localName || remote.directory != remoteName {
			ui.notice.SetTitle("本地目录、运行环境或账号已变化，请重新确认。")
			return
		}
		task := transferTask{client: client, environment: environment, local: localName, remote: remoteName, entry: selection[0], selection: selection, upload: upload, gate: &transferGate{}, localIdentity: identity}
		ui.tasks = append(ui.tasks, &queuedTask{transferTask: task, state: "排队"})
		ui.clearSelection(pane, account, env)
		ui.notice.SetTitle("已加入传输队列：" + label)
		ui.runQueue()
		ui.drawQueue()
	})
}
