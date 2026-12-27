package main

import (
	"context"
	"os"
	"time"

	"github.com/richardwilkes/unison"
)

const directoryRefreshInterval = 4 * time.Second

func equalPaneEntries(current, next []fileInfo) bool {
	if len(current) != len(next) {
		return false
	}
	old := make(map[string]fileInfo, len(current))
	for _, item := range current {
		old[item.Path] = item
	}
	for _, item := range next {
		previous, found := old[item.Path]
		if !found || !samePaneEntry(previous, item) {
			return false
		}
	}
	return true
}

func samePaneEntry(a, b fileInfo) bool {
	if (a.identity == nil) != (b.identity == nil) ||
		a.identity != nil && !os.SameFile(a.identity, b.identity) {
		return false
	}
	a.identity, b.identity = nil, nil
	return a == b
}

func (pane *filePane) updateEntries(entries []fileInfo) {
	next := make(map[string]fileInfo, len(entries))
	for _, item := range entries {
		next[item.Path] = item
	}
	for _, item := range pane.entries {
		if !pane.marked[item.Path] && pane.anchor != item.Path {
			continue
		}
		replacement, exists := next[item.Path]
		if !exists || replacement.Unsupported || item.Directory != replacement.Directory ||
			(item.identity != nil && (replacement.identity == nil || !os.SameFile(item.identity, replacement.identity))) ||
			(item.Version != "" && item.Version != replacement.Version) {
			delete(pane.marked, item.Path)
			if pane.anchor == item.Path {
				pane.anchor = ""
			}
		}
	}
	pane.entries = entries
	for relative, measurement := range pane.directorySizes {
		if current, ok := next[relative]; !ok || !samePaneEntry(current, measurement.entry) {
			delete(pane.directorySizes, relative)
		}
	}
	for relative := range pane.directorySizeLabels {
		if _, ok := next[relative]; !ok {
			delete(pane.directorySizeLabels, relative)
		}
	}
	navigateSelection(pane)
}

type paneEntryView struct {
	entry    fileInfo
	panel    *unison.Panel
	selected bool
	striped  bool
}

func paintFileRow(line *unison.Panel, selected, striped bool) {
	line.DrawCallback = nil
	if selected {
		surface(line, selectionColor, 5)
	} else if striped {
		surface(line, unison.RGB(248, 250, 253), 4)
	}
}

func (pane *filePane) drawEntries(grid bool, children []*unison.Panel, makeView func(fileInfo, bool, bool) *unison.Panel) {
	next := make(map[string]paneEntryView, len(pane.entries))
	for i, entry := range pane.entries {
		view, found := pane.entryViews[entry.Path]
		selected := pane.marked[entry.Path]
		striped := !grid && !selected && i%2 != 0
		if !found || pane.renderedGrid != grid || selected != view.selected || !samePaneEntry(view.entry, entry) {
			view = paneEntryView{entry: entry, panel: makeView(entry, selected, striped), selected: selected, striped: striped}
		} else if striped != view.striped {
			paintFileRow(view.panel, selected, striped)
			view.striped = striped
		}
		next[entry.Path] = view
		children = append(children, view.panel)
	}
	pane.entryViews, pane.renderedGrid = next, grid
	keep := make(map[*unison.Panel]bool, len(children))
	for _, child := range children {
		keep[child] = true
	}
	current := pane.rows.Children()
	for i := len(current) - 1; i >= 0; i-- {
		if !keep[current[i]] {
			pane.rows.RemoveChildAtIndex(i)
		}
	}
	for i, child := range children {
		current := pane.rows.Children()
		if i >= len(current) || current[i] != child {
			pane.rows.AddChildAtIndex(child, i)
		}
	}
}

func (ui *desktopUI) refreshVisiblePanes() {
	if !ui.window.IsValid() {
		return
	}
	unison.InvokeTaskAfter(ui.refreshVisiblePanes, directoryRefreshInterval)
	if ui.current == nil || ui.signingIn || ui.showingQueue || ui.overlay != nil || ui.accountPopup != nil {
		return
	}
	if ui.workspace != nil {
		ui.workspace.refresh()
		return
	}
	ui.refreshVisiblePane(ui.local, nil, environment{})
	if env := ui.current.selected; env.ID != "" {
		pane := ui.remotePane(ui.current)
		ui.refreshVisiblePane(pane, ui.current, env)
		ui.scanDirectorySizes(pane, ui.current, env)
	}
}

func (ui *desktopUI) refreshVisiblePane(pane *filePane, account *accountView, env environment) {
	if pane.loading || pane.refreshing {
		return
	}
	if !pane.loaded {
		if account != nil {
			ui.loadPane(pane, account, env, pane.directory, true)
		}
		return
	}
	pane.refreshing = true
	directory, version := pane.directory, pane.navigationVersion
	var client *webClient
	if account != nil {
		client = account.client
	}
	go func() {
		var files []fileInfo
		var err error
		if account == nil {
			files, err = localFiles(directory)
		} else {
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			files, err = client.files(ctx, env.ID, directory)
		}
		unison.InvokeTask(func() {
			pane.refreshing = false
			if err != nil || !ui.window.IsValid() || ui.current == nil || ui.signingIn || ui.showingQueue ||
				ui.overlay != nil || ui.accountPopup != nil || pane.navigationVersion != version || pane.loading ||
				(account != nil && (ui.current != account || account.client != client || account.selected.ID != env.ID)) {
				return
			}
			ui.clearDirectoryNetworkError(pane)
			if equalPaneEntries(pane.entries, files) {
				return
			}
			h, v := pane.viewport.Position()
			pane.updateEntries(files)
			ui.drawPane(pane, account, env)
			pane.panel.ValidateLayout()
			pane.viewport.SetPosition(h, v)
		})
	}()
}

func (ui *desktopUI) showDirectoryNetworkError(pane *filePane, err error) {
	ui.directoryNoticeVersion++
	version := ui.directoryNoticeVersion
	ui.directoryNotice = pane
	ui.directoryNoticeText = err.Error()
	ui.notice.OnBackgroundInk = desktopText
	if ui.directoryNoticeText == "请先登录" {
		ui.notice.OnBackgroundInk = unison.RGB(181, 38, 38)
	}
	ui.notice.SetTitle(ui.directoryNoticeText)
	unison.InvokeTaskAfter(func() {
		if ui.window.IsValid() && ui.directoryNoticeVersion == version {
			ui.clearDirectoryNetworkError(pane)
		}
	}, time.Minute)
}

func (ui *desktopUI) clearDirectoryNetworkError(pane *filePane) {
	if ui.directoryNotice != pane {
		return
	}
	if ui.notice.String() == ui.directoryNoticeText {
		ui.notice.SetTitle("")
	}
	ui.notice.OnBackgroundInk = desktopText
	ui.directoryNotice = nil
}
