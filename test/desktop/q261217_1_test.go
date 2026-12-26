package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestWorkspacePreferenceRestartAndLateAccount(t *testing.T) {
	root := t.TempDir()
	newUI := func() *desktopUI {
		ui := &desktopUI{dataDir: root, checking: true}
		ui.loadWorkspaceLocation()
		ui.loadLocalFolders()
		return ui
	}
	client := func(id int) *webClient {
		c, err := newWebClient("https://fixture.example")
		if err != nil {
			t.Fatal(err)
		}
		c.account = customer{ID: id, Environments: []environment{{ID: "first"}, {ID: "second"}}}
		return c
	}
	if err := os.WriteFile(filepath.Join(root, "last-workspace.json"), []byte(`{"Origin":"https://fixture.example","Account":2,"Environment":"second"}`), 0600); err != nil {
		t.Fatal(err)
	}
	ui := newUI()
	ui.restoreAccount(client(1))
	ui.restoreAccount(client(2))
	if ui.current.client.account.ID != 2 || ui.current.selected.ID != "second" {
		t.Fatal("legacy location was lost")
	}
	ui.current = ui.accounts[0]
	ui.current.selected = ui.current.environments()[1]
	ui.saveSelection()
	ui.restoreAccount(client(3))
	if ui.current.client.account.ID != 1 || ui.current.selected.ID != "second" {
		t.Fatal("late account replaced manual selection")
	}
	for _, account := range ui.accounts[:2] {
		for _, env := range account.environments() {
			scope := account.client.key().scope() + "|" + env.ID
			ui.rememberLocalFolder(scope, filepath.Join(root, scope[len(scope)-8:]))
		}
	}
	for _, order := range [][]int{{1, 2}, {2, 1}} {
		restarted := newUI()
		for _, id := range order {
			restarted.restoreAccount(client(id))
		}
		if restarted.current.client.account.ID != 1 || restarted.current.selected.ID != "second" {
			t.Fatal("account and environment did not survive restart")
		}
		for _, account := range restarted.accounts {
			if account.selected.ID != "second" {
				t.Fatal("account selection was reset")
			}
			for _, env := range account.environments() {
				scope := account.client.key().scope() + "|" + env.ID
				if restarted.localFolders[scope] != ui.localFolders[scope] || restarted.localFolders[scope] == "" {
					t.Fatal("local directory was not restored")
				}
			}
		}
	}
	restarted := newUI()
	removed := client(1)
	removed.account.Environments = removed.account.Environments[:1]
	restarted.restoreAccount(removed)
	if restarted.current.selected.ID != "first" {
		t.Fatal("missing environment did not fall back")
	}
}

func TestRestoredSessionCanBrowseAndWriteWhileOtherAccountIsSlow(t *testing.T) {
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		cookie, _ := req.Cookie("session")
		if cookie == nil {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if cookie.Value == "slow" {
			select {
			case <-req.Context().Done():
			case <-release:
			}
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch req.URL.Path {
		case "/api/me":
			if req.URL.Query().Get("_desktop") == "" || req.Header.Get("Cache-Control") != "no-cache" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"csrf": "fresh", "account": customer{ID: 2, Username: "fixture", Environments: []environment{{ID: "env"}}}})
		case "/api/files", "/api/files/folder", "/api/files/content":
			if cookie.Value != "active" || req.URL.Query().Get("environment") != "env" || req.Header.Get("X-CSRF-Token") != "fresh" {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"files": []fileInfo{{Name: "existing.txt"}}})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	defer close(release)
	ready := make(chan *webClient, 2)
	go restoreSessions([]storedSession{{Origin: server.URL, Cookie: "slow"}, {Origin: server.URL, Cookie: "active"}}, server.URL,
		func(client *webClient) { ready <- client })
	var client *webClient
	select {
	case client = <-ready:
	case <-time.After(2 * time.Second):
		t.Fatal("valid account waited for the unrelated slow account")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	env := client.account.Environments[0].ID
	files, err := client.files(ctx, env, "")
	if err != nil || len(files) != 1 || files[0].Name != "existing.txt" {
		t.Fatalf("restored directory: %v, %v", files, err)
	}
	if err := client.fileAction(ctx, env, "/api/files/folder", map[string]string{"path": "new"}); err != nil {
		t.Fatalf("restored write: %v", err)
	}
}
