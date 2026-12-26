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

type workspacePreferences struct {
	Accounts     map[string]int
	Environments map[string]string
}

func (key accountKey) scope() string {
	return key.origin + "|" + strconv.Itoa(key.id)
}

func (ui *desktopUI) loadWorkspaceLocation() {
	ui.lastWorkspace = workspacePreferences{make(map[string]int), make(map[string]string)}
	data, err := os.ReadFile(filepath.Join(ui.dataDir, "last-workspace.json"))
	if err != nil {
		return
	}
	var saved workspacePreferences
	if json.Unmarshal(data, &saved) == nil && saved.Accounts != nil && saved.Environments != nil {
		ui.lastWorkspace = saved
		return
	}
	// The previous file stored a single location, including its API origin.
	var old struct {
		Origin      string
		Account     int
		Environment string
	}
	if json.Unmarshal(data, &old) == nil && old.Origin != "" && old.Account > 0 {
		ui.lastWorkspace.Accounts[old.Origin] = old.Account
		ui.lastWorkspace.Environments[accountKey{old.Origin, old.Account}.scope()] = old.Environment
	}
}

func (ui *desktopUI) selectSavedEnvironment(account *accountView) {
	account.selected = environment{}
	envs := account.environments()
	if len(envs) == 0 {
		return
	}
	account.selected = envs[0]
	want := ui.lastWorkspace.Environments[account.client.key().scope()]
	for _, env := range envs {
		if env.ID == want {
			account.selected = env
			return
		}
	}
}

func (ui *desktopUI) restoreAccount(client *webClient) {
	previous := ui.current
	ui.addAccount(client)
	key := client.key()
	if ui.manualSelection || previous != nil && ui.lastWorkspace.Accounts[key.origin] != key.id {
		ui.current = previous
	}
}

func (ui *desktopUI) saveSelection() {
	ui.manualSelection = true
	ui.saveWorkspaceLocation()
}

func (ui *desktopUI) saveWorkspaceLocation() {
	if ui.current == nil || (ui.checking || ui.restoreIncomplete) && !ui.manualSelection {
		return
	}
	key := ui.current.client.key()
	ui.lastWorkspace.Accounts[key.origin] = key.id
	ui.lastWorkspace.Environments[key.scope()] = ui.current.selected.ID
	data, err := json.Marshal(ui.lastWorkspace)
	if err == nil {
		err = writeWorkspacePreference(ui.dataDir, "last-workspace.json", data)
	}
	if err != nil && ui.notice != nil {
		ui.notice.SetTitle("账号及运行环境保存失败：" + err.Error())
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
	if ui.current != nil && ui.current.selected.ID != "" {
		scope = ui.current.client.key().scope() + "|" + ui.current.selected.ID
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
	if err := ui.writeLocalFolders(); err != nil && ui.notice != nil {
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
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), filepath.Join(directory, name))
}
