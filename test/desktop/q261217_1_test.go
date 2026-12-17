package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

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
