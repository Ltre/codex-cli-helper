package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/toolbox/v2/uti"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/drag"
	"github.com/richardwilkes/unison/enums/mod"
)

var localUploadDragType = &uti.DataType{UTI: "org.codex-cli-helper.local-file-paths"}

func (ui *desktopUI) installUploadDrop(panel *unison.Panel, pane *filePane, account *accountView, env environment, folder string) {
	accepts := func(info drag.Info) bool {
		return ui.overlay == nil && pane.loaded && !pane.loading && ui.current == account && account.selected.ID == env.ID &&
			(info.HasFilePaths() || info.HasDataType(localUploadDragType.UTI)) && info.SourceDragOpMask()&drag.Copy != 0
	}
	panel.CanAcceptDropCallback = accepts
	panel.DragEnteredCallback = func(info drag.Info, _ geom.Point, _ mod.Modifiers) drag.Op {
		if accepts(info) {
			return drag.Copy
		}
		return drag.None
	}
	panel.DropCallback = func(info drag.Info, _ geom.Point, _ mod.Modifiers) bool {
		if !accepts(info) {
			return false
		}
		target := folder
		if target == "" {
			target = pane.directory
		} else if !portable(target) || path.Dir(target) != path.Clean(pane.directory) {
			return false
		}
		paths := info.FilePaths()
		if info.HasDataType(localUploadDragType.UTI) {
			payload := info.Data(localUploadDragType.UTI)
			if len(payload) > 1<<20 || json.Unmarshal(payload, &paths) != nil {
				return false
			}
		}
		return ui.confirmDroppedFiles(pane, account, env, target, paths)
	}
}

func (ui *desktopUI) confirmDroppedFiles(pane *filePane, account *accountView, env environment, target string, paths []string) bool {
	if len(paths) == 0 || len(paths) > maxFiles {
		return false
	}
	client, directory := account.client, pane.directory
	taskByParent := make(map[string]*queuedTask)
	seenNames := make(map[string]bool)
	var pending []*queuedTask
	for _, filename := range paths {
		if !filepath.IsAbs(filename) {
			return false
		}
		parent, name := filepath.Dir(filename), filepath.Base(filename)
		if !leafName(name) || seenNames[strings.ToLower(name)] {
			ui.notice.SetTitle("拖放项目含无效名称或重名，请分开上传。")
			return false
		}
		seenNames[strings.ToLower(name)] = true
		info, err := os.Lstat(filename)
		if err != nil || !info.IsDir() && !info.Mode().IsRegular() {
			ui.notice.SetTitle("拖放项目已变化或不支持上传。")
			return false
		}
		item := fileInfo{Name: name, Path: name, Directory: info.IsDir(), Size: info.Size(), identity: info}
		task := taskByParent[parent]
		if task == nil {
			identity, err := os.Lstat(parent)
			if err != nil || !identity.IsDir() {
				ui.notice.SetTitle("拖放项目的本地目录已变化。")
				return false
			}
			task = &queuedTask{state: "排队", transferTask: transferTask{client: client, environment: env.ID,
				local: parent, localIdentity: identity, remote: target, upload: true, entry: item, gate: &transferGate{}}}
			taskByParent[parent] = task
			pending = append(pending, task)
		}
		task.selection = append(task.selection, item)
	}
	ui.openDialog("确认上传", fmt.Sprintf("确定将 %d 个文件或目录上传到 /%s 吗？", len(paths), target), nil, "上传", func() {
		if ui.current != account || account.client != client || account.selected.ID != env.ID || pane.directory != directory || pane.loading {
			ui.notice.SetTitle("目录或运行环境已变化，请重新拖放。")
			return
		}
		ui.clearSelection(ui.local, nil, environment{})
		ui.tasks = append(ui.tasks, pending...)
		ui.notice.SetTitle(fmt.Sprintf("已将 %d 项加入上传队列", len(paths)))
		ui.runQueue()
		ui.drawQueue()
	})
	return true
}
