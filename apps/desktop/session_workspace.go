package main

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"path"
	"time"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/mod"
)

type workspaceSession struct {
	ID, Title, Workspace string
}

func (session workspaceSession) String() string {
	return shorten(session.Title, 28) + "  ·  " + shorten(session.Workspace, 28)
}

type sessionWorkspace struct {
	ui          *desktopUI
	client      *webClient
	environment string
	session     workspaceSession
	panel       *unison.Panel
	picker      *unison.PopupMenu[workspaceSession]
	up          *unison.Button
	location    *unison.Label
	status      *unison.Label
	pane        *filePane
	revision    string
	cancel      context.CancelFunc
}

func (ui *desktopUI) openWorkspace() {
	if ui.current == nil || ui.current.selected.ID == "" {
		return
	}
	ui.closeWorkspace()
	ui.showingReceiver, ui.artifactUI.visible = false, false
	ui.signingIn, ui.showingQueue = false, false
	w := &sessionWorkspace{ui: ui, client: ui.current.client, environment: ui.current.selected.ID,
		panel: row(1), picker: unison.NewPopupMenu[workspaceSession](), location: label("工作区"),
		status: label("正在读取会话…"), pane: &filePane{rows: row(1)}}
	ui.workspace = w
	fill(w.panel, true)
	bar := row(4)
	fill(bar, false)
	fill(w.picker, false)
	w.picker.SelectionChangedCallback = func(p *unison.PopupMenu[workspaceSession]) {
		if selected, ok := p.Selected(); ok {
			w.session = selected
			w.pane.directory, w.revision = "", ""
			w.pane.entries, w.pane.entryViews = nil, nil
			w.pane.loaded = false
			w.pane.rows.RemoveAllChildren()
			w.location.SetTitle("工作区")
			w.browse("", false)
		}
	}
	w.up = button("上级", func() {
		parent := path.Dir(w.pane.directory)
		if parent == "." {
			parent = ""
		}
		w.browse(parent, false)
	})
	w.up.SetEnabled(false)
	bar.AddChild(label("会话"))
	bar.AddChild(w.picker)
	bar.AddChild(w.up)
	bar.AddChild(button("刷新", func() { w.browse(w.pane.directory, false) }))
	w.panel.AddChild(bar)
	w.panel.AddChild(w.location)
	w.panel.AddChild(w.status)
	w.pane.viewport = scroll(w.pane.rows)
	w.panel.AddChild(w.pane.viewport)
	ui.display()
	w.sessions()
}

func (ui *desktopUI) closeWorkspace() {
	if w := ui.workspace; w != nil {
		if w.cancel != nil {
			w.cancel()
		}
		ui.workspace = nil
	}
}

func (w *sessionWorkspace) sessions() {
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	w.cancel = cancel
	go func() {
		defer cancel()
		var result struct{ Sessions []workspaceSession }
		err := w.client.json(ctx, http.MethodGet, "/api/sessions", url.Values{"environment": {w.environment}}, nil, &result)
		unison.InvokeTask(func() {
			if w.ui.workspace != w || !w.ui.window.IsValid() {
				return
			}
			w.cancel = nil
			if err != nil {
				w.status.SetTitle(err.Error())
				return
			}
			for _, item := range result.Sessions {
				if item.Workspace != "" {
					w.picker.AddItem(item)
				}
			}
			if w.picker.ItemCount() == 0 {
				w.status.SetTitle("当前环境没有指定工作区的会话")
				return
			}
			w.picker.SelectIndex(0)
			w.panel.MarkForLayoutAndRedraw()
		})
	}()
}

func (w *sessionWorkspace) refresh() {
	if w.cancel == nil && w.session.ID != "" {
		w.browse(w.pane.directory, true)
	}
}

func (w *sessionWorkspace) browse(directory string, automatic bool) {
	if w.session.ID == "" {
		if w.cancel == nil {
			w.sessions()
		}
		return
	}
	if w.cancel != nil {
		w.cancel()
	}
	w.pane.navigationVersion++
	version := w.pane.navigationVersion
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	w.cancel = cancel
	after := ""
	if automatic {
		after = w.revision
	} else {
		w.status.SetTitle("正在读取目录…")
	}
	query := url.Values{"environment": {w.environment}, "path": {directory}, "after": {after}}
	route := "/api/sessions/" + url.PathEscape(w.session.ID) + "/workspace-files"
	go func() {
		defer cancel()
		var result struct {
			Workspace, Revision string
			Unchanged           bool
			Files               []fileInfo
		}
		err := w.client.json(ctx, http.MethodGet, route, query, nil, &result)
		unison.InvokeTask(func() {
			if w.ui.workspace != w || !w.ui.window.IsValid() || version != w.pane.navigationVersion {
				return
			}
			w.cancel = nil
			if err == nil && result.Workspace != w.session.Workspace {
				err = errors.New("工作区已变化，请重新选择会话")
			}
			if err != nil {
				w.revision = ""
				w.status.SetTitle(err.Error())
				return
			}
			w.revision = result.Revision
			if !result.Unchanged {
				w.applyListing(directory, result.Files)
			}
			if w.revision != "" {
				unison.InvokeTaskAfter(func() {
					if w.ui.workspace == w && w.ui.window.IsValid() {
						w.refresh()
					}
				}, 200*time.Millisecond)
			}
		})
	}()
}

func (w *sessionWorkspace) applyListing(directory string, entries []fileInfo) {
	pane := w.pane
	for i := range entries {
		entries[i].Path = path.Join(directory, entries[i].Name)
	}
	w.status.SetTitle("")
	if len(entries) == 0 {
		w.status.SetTitle("此目录为空")
	}
	if pane.loaded && pane.directory == directory && equalPaneEntries(pane.entries, entries) {
		return
	}
	if pane.directory != directory {
		pane.entryViews = nil
		pane.directory = directory
		pane.viewport.SetPosition(0, 0)
	}
	pane.loaded = true
	pane.entries = entries
	w.location.SetTitle(path.Join("/工作区", directory))
	w.up.SetEnabled(directory != "")
	pane.drawEntries(false, nil, func(entry fileInfo, selected, striped bool) *unison.Panel {
		line := designRow([]float32{.58, .15, .27}, 34)
		paintFileRow(line, selected, striped)
		name := tableText(shorten(entry.Name, 60))
		name.Tooltip = unison.NewTooltipWithText(entry.Name)
		name.Drawable = graphic(iconFile, "#344155", 17)
		size := byteLabel(entry.Size)
		if entry.Directory {
			name.Drawable = folderIcon(19)
			size = "—"
			line.MouseDownCallback = func(_ geom.Point, mouse, clicks int, _ mod.Modifiers) bool {
				if mouse == unison.ButtonLeft && clicks == 1 {
					w.browse(entry.Path, false)
					return true
				}
				return false
			}
		}
		line.AddChild(name)
		line.AddChild(tableText(size))
		line.AddChild(tableText(shorten(entry.Modified, 19)))
		return line
	})
	pane.rows.MarkForLayoutAndRedraw()
}
