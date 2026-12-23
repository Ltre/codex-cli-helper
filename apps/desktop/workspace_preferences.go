package main

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"time"

	"github.com/richardwilkes/unison"
)

const environmentRefreshInterval = 15 * time.Second

type workspaceLocation struct {
	Origin      string
	Account     int
	Environment string
}

func (ui *desktopUI) loadWorkspaceLocation() {
	data, err := os.ReadFile(filepath.Join(ui.dataDir, "last-workspace.json"))
	if err == nil {
		_ = json.Unmarshal(data, &ui.lastWorkspace)
	}
}

func (ui *desktopUI) restoreWorkspaceLocation() {
	for _, account := range ui.accounts {
		key := account.client.key()
		if key.origin != ui.lastWorkspace.Origin || key.id != ui.lastWorkspace.Account {
			continue
		}
		for _, env := range account.environments() {
			if env.ID == ui.lastWorkspace.Environment {
				account.selected = env
				break
			}
		}
		ui.current = account
		return
	}
}

func (ui *desktopUI) saveWorkspaceLocation() {
	if ui.checking || ui.current == nil {
		return
	}
	key := ui.current.client.key()
	location := workspaceLocation{key.origin, key.id, ui.current.selected.ID}
	if location == ui.lastWorkspace {
		return
	}
	data, err := json.Marshal(location)
	if err == nil {
		err = writeWorkspacePreference(ui.dataDir, "last-workspace.json", data)
	}
	if err == nil {
		ui.lastWorkspace = location
	}
}

func (account *accountView) environments() []environment {
	if account.latestEnvironments != nil {
		return account.latestEnvironments
	}
	return account.client.account.Environments
}

func (ui *desktopUI) refreshEnvironments() {
	if !ui.window.IsValid() {
		return
	}
	unison.InvokeTaskAfter(ui.refreshEnvironments, environmentRefreshInterval)
	account := ui.current
	if account == nil || ui.signingIn || account.readingEnvironments {
		return
	}
	account.readingEnvironments = true
	client, accountID := account.client, account.client.account.ID
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		var response struct{ Account customer }
		err := client.json(ctx, http.MethodGet, "/api/me", nil, nil, &response)
		unison.InvokeTask(func() {
			account.readingEnvironments = false
			if err != nil || !ui.window.IsValid() || account != ui.current || account.client != client ||
				response.Account.ID != accountID || response.Account.Admin ||
				slices.Equal(response.Account.Environments, account.environments()) {
				return
			}
			account.latestEnvironments = append([]environment{}, response.Account.Environments...)
			found := slices.IndexFunc(account.latestEnvironments, func(env environment) bool { return env.ID == account.selected.ID })
			switch {
			case found >= 0:
				account.selected = account.latestEnvironments[found]
			case len(account.latestEnvironments) > 0:
				account.selected = account.latestEnvironments[0]
			default:
				account.selected = environment{}
			}
			ui.display()
		})
	}()
}

func (ui *desktopUI) loadLocalFolders() {
	ui.localFolders = make(map[string]string)
	var saved map[string]string
	data, err := os.ReadFile(filepath.Join(ui.dataDir, "local-folders.json"))
	if err == nil && json.Unmarshal(data, &saved) == nil && saved != nil {
		ui.localFolders = saved
	}
}

func (ui *desktopUI) restoreLocalFolder() {
	if ui.local == nil {
		return
	}
	scope := ""
	if ui.current != nil && !ui.signingIn && ui.current.selected.ID != "" {
		account := ui.current.client.key()
		scope = account.origin + "|" + strconv.Itoa(account.id) + "|" + ui.current.selected.ID
	}
	if scope == ui.localScope {
		return
	}
	ui.localScope = scope
	directory := ui.localFolders[scope]
	if directory == "" {
		directory = ui.localHome
	}
	pane := ui.local
	pane.navigationVersion++
	pane.directory, pane.loaded, pane.loading = directory, false, false
	pane.previous, pane.next, pane.entries, pane.entryViews = nil, nil, nil, nil
	clear(pane.marked)
	pane.anchor = ""
	pane.rows.RemoveAllChildren()
	pane.address.SetText(directory)
	ui.updateSelectionButtons(pane)
}

func (ui *desktopUI) rememberLocalFolder(scope, directory string) {
	ui.localFolders[scope] = directory
	if err := ui.writeLocalFolders(); err != nil {
		ui.notice.SetTitle("本地目录偏好保存失败")
	}
}

func (ui *desktopUI) writeLocalFolders() error {
	data, err := json.Marshal(ui.localFolders)
	if err != nil {
		return err
	}
	return writeWorkspacePreference(ui.dataDir, "local-folders.json", data)
}

func writeWorkspacePreference(directory, name string, data []byte) error {
	if err := os.MkdirAll(directory, 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(directory, ".workspace-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), filepath.Join(directory, name))
}
