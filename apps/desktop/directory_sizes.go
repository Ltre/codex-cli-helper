package main

import (
	"context"
	"time"

	"github.com/richardwilkes/unison"
)

type directoryMeasurement struct {
	entry   fileInfo
	bytes   *int64
	refresh time.Time
}

type directorySizeJob struct {
	pane    *filePane
	client  *webClient
	version uint64
	cancel  context.CancelFunc
}

func (pane *filePane) measuredDirectorySize(entry fileInfo) string {
	if size, ok := pane.directorySizes[entry.Path]; ok && samePaneEntry(size.entry, entry) && size.bytes != nil {
		return byteLabel(*size.bytes)
	}
	return "—"
}

func (ui *desktopUI) scanDirectorySizes(pane *filePane, account *accountView, env environment) {
	if job := ui.directorySizeJob; job != nil {
		if job.pane != pane || job.client != account.client || job.version != pane.navigationVersion {
			job.cancel()
		}
		return
	}
	if !ui.window.IsValid() || ui.current != account || account.selected.ID != env.ID || pane.loading || !pane.loaded ||
		ui.showingQueue || ui.overlay != nil || ui.signingIn {
		return
	}
	now := time.Now()
	for _, entry := range pane.entries {
		if !entry.Directory || entry.Unsupported {
			continue
		}
		if known, ok := pane.directorySizes[entry.Path]; ok && samePaneEntry(known.entry, entry) && now.Before(known.refresh) {
			continue
		}
		if cell := pane.directorySizeLabels[entry.Path]; cell != nil && pane.measuredDirectorySize(entry) == "—" {
			cell.SetTitle("统计中…")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 80*time.Second)
		job := &directorySizeJob{pane: pane, client: account.client, version: pane.navigationVersion, cancel: cancel}
		ui.directorySizeJob = job
		go func() {
			defer cancel()
			bytes, err := job.client.directorySize(ctx, env.ID, entry.Path)
			unison.InvokeTask(func() {
				ui.directorySizeJob = nil
				if !ui.window.IsValid() || ui.current != account || account.selected.ID != env.ID || account.client != job.client || pane.navigationVersion != job.version {
					return
				}
				for _, current := range pane.entries {
					if current.Path != entry.Path || !samePaneEntry(current, entry) {
						continue
					}
					if pane.directorySizes == nil {
						pane.directorySizes = make(map[string]directoryMeasurement)
					}
					ttl := 2 * time.Minute
					if bytes == nil || err != nil {
						ttl = 20 * time.Second
						bytes = pane.directorySizes[entry.Path].bytes
					}
					pane.directorySizes[entry.Path] = directoryMeasurement{entry: entry, bytes: bytes, refresh: time.Now().Add(ttl)}
					if cell := pane.directorySizeLabels[entry.Path]; cell != nil {
						cell.SetTitle(pane.measuredDirectorySize(entry))
						cell.MarkForLayoutAndRedraw()
					}
					break
				}
				if err == nil {
					unison.InvokeTaskAfter(func() { ui.scanDirectorySizes(pane, account, env) }, 200*time.Millisecond)
				}
			})
		}()
		return
	}
}
