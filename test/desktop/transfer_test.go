package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestRemoteFolderReopensAfterConnectionLoss(t *testing.T) {
	var calls atomic.Int32
	var online atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.Query().Get("path") == "denied" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if !online.Load() {
			conn, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			_ = conn.Close()
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"files": []fileInfo{{Name: "report.txt", Path: "work/report.txt"}}, "limit": 2000})
	}))
	defer server.Close()
	client, err := newWebClient(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.files(context.Background(), "test-environment", "work"); err == nil || calls.Load() != 2 {
		t.Fatalf("directory read during outage should fail after one retry: %v, requests %d", err, calls.Load())
	}
	online.Store(true)
	files, err := client.files(context.Background(), "test-environment", "work")
	if err != nil || len(files) != 1 || files[0].Path != "work/report.txt" {
		t.Fatalf("original client could not reopen the folder: %v, %v", files, err)
	}
	before := calls.Load()
	_, err = client.files(context.Background(), "test-environment", "denied")
	var responseError *webResponseError
	if !errors.As(err, &responseError) || responseError.code != 401 || calls.Load() != before+1 {
		t.Fatalf("invalid authentication should require login without a retry: %v", err)
	}
}

func TestDirectoryRefreshDropsOnlyStaleSelections(t *testing.T) {
	dir := t.TempDir()
	getInfo := func(name string) fs.FileInfo {
		t.Helper()
		target := filepath.Join(dir, name)
		if err := os.WriteFile(target, []byte("data"), 0600); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(target)
		if err != nil {
			t.Fatal(err)
		}
		return info
	}
	local, keep := getInfo("original"), getInfo("keep")
	pane := filePane{
		entries: []fileInfo{{Path: "local", identity: local}, {Path: "remote", Version: "1"}, {Path: "keep", identity: keep}},
		marked:  map[string]bool{"local": true, "remote": true, "keep": true},
		anchor:  "local",
	}
	pane.updateEntries([]fileInfo{
		{Path: "local", identity: getInfo("replacement")}, {Path: "remote", Version: "2"}, {Path: "keep", identity: keep},
	})
	if pane.marked["local"] || pane.marked["remote"] || !pane.marked["keep"] || pane.anchor != "" {
		t.Fatalf("refresh transferred a stale selection to a replacement: %v, anchor %q", pane.marked, pane.anchor)
	}
}

func TestDesktopLoginTLSAndRedirectBoundary(t *testing.T) {
	if _, err := workbenchURL("http://example.invalid"); err == nil {
		t.Fatal("an external plaintext login URL was accepted")
	}
	var requests int
	tlsServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		http.Redirect(w, r, "http://example.invalid/untrusted", http.StatusTemporaryRedirect)
	}))
	defer tlsServer.Close()
	if _, err := loginWeb(context.Background(), tlsServer.URL, "fixture", "fixture"); err == nil || requests != 0 {
		t.Fatal("credentials were accepted by a server with an untrusted TLS certificate")
	}
	client, err := newWebClient(tlsServer.URL)
	if err != nil {
		t.Fatal(err)
	}
	client.client.Transport = tlsServer.Client().Transport
	err = client.identity(context.Background(), http.MethodPost, "/api/login", map[string]string{"username": "fixture", "password": "fixture"})
	var remoteError *webResponseError
	if !errors.As(err, &remoteError) || remoteError.code != http.StatusTemporaryRedirect || requests != 1 {
		t.Fatalf("redirect was not rejected in the authenticated connection: %v", err)
	}
}

func TestLocalMutationRejectsStaleAndConflictingTargets(t *testing.T) {
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	write := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("picked.txt", "original")
	write("existing.txt", "keep")
	info, err := root.Lstat("picked.txt")
	if err != nil {
		t.Fatal(err)
	}
	entry := fileInfo{Name: "picked.txt", identity: info}
	if err := localEdit(root, entry, "重命名", "existing.txt"); err == nil {
		t.Fatal("existing file was accepted")
	}
	if err := localEdit(root, entry, "重命名", "../escape.txt"); err == nil {
		t.Fatal("escaped directory")
	}
	if err := root.Rename("picked.txt", "original.txt"); err != nil {
		t.Fatal(err)
	}
	write("picked.txt", "replacement")
	if err := localEdit(root, entry, "删除", ""); err == nil {
		t.Fatal("stale selection was deleted")
	}
	if contents, err := os.ReadFile(filepath.Join(dir, "picked.txt")); err != nil || string(contents) != "replacement" {
		t.Fatalf("replacement changed: %q %v", contents, err)
	}
	info, err = root.Lstat("original.txt")
	if err != nil {
		t.Fatal(err)
	}
	if err := localEdit(root, fileInfo{Name: "original.txt", identity: info}, "删除", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := root.Lstat("original.txt"); !os.IsNotExist(err) {
		t.Fatalf("validated item was not deleted: %v", err)
	}
}

func fakeDesktopAPI(t *testing.T, multiple ...bool) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/api/login" {
			var login struct{ Username string }
			_ = json.NewDecoder(r.Body).Decode(&login)
			http.SetCookie(w, &http.Cookie{Name: "session", Value: login.Username, Path: "/", HttpOnly: true})
		}
		cookie, _ := r.Cookie("session")
		name := "alice"
		if cookie != nil {
			name = cookie.Value
		}
		if r.URL.Path == "/api/login" {
			for _, value := range w.Header().Values("Set-Cookie") {
				if strings.Contains(value, "session=bob") {
					name = "bob"
				}
			}
		}
		if r.URL.Path == "/api/login" || r.URL.Path == "/api/me" {
			id := 1
			if name == "bob" {
				id = 2
			}
			envs := []environment{{ID: "env-" + name, Label: name}}
			if len(multiple) > 0 && multiple[0] {
				envs = append(envs, environment{ID: "second-" + name, Label: "second " + name})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"csrf": "csrf-" + name, "account": customer{ID: id, Username: name, Environments: envs}})
			return
		}
		requested := r.URL.Query().Get("environment")
		valid := requested == "env-"+name || len(multiple) > 0 && multiple[0] && requested == "second-"+name
		if cookie == nil || !valid || r.Header.Get("X-CSRF-Token") != "csrf-"+name {
			http.Error(w, "wrong account", 403)
			return
		}
		switch r.URL.Path {
		case "/api/sessions":
			w.Write([]byte(`{"sessions":[{"id":"plain","title":"No workspace"},{"id":"session","title":"Project","workspace":"333"}]}`))
		case "/api/sessions/session/workspace-files":
			if requested == "env-bob" && len(multiple) > 0 && multiple[0] {
				w.Write([]byte(`{"workspace":"333","revision":"first-environment","files":[{"name":"first-environment.txt"}]}`))
				return
			}
			if requested != "second-bob" {
				http.Error(w, "wrong environment", 403)
				return
			}
			if r.URL.Query().Get("path") == "sub" {
				w.Write([]byte(`{"workspace":"333","files":[{"name":"child.txt"}]}`))
				return
			}
			switch r.URL.Query().Get("after") {
			case "":
				w.Write([]byte(`{"workspace":"333","revision":"first","files":[{"name":"sub","directory":true},{"name":"stable.txt"}]}`))
			case "first":
				w.Write([]byte(`{"workspace":"333","revision":"second","files":[{"name":"new.txt"},{"name":"sub","directory":true},{"name":"stable.txt"}]}`))
			case "second":
				<-r.Context().Done()
			}
		case "/api/files/folder":
			w.Write([]byte(`{"ok":true}`))
		case "/api/files/content":
			data, _ := io.ReadAll(r.Body)
			if name != "alice" || string(data) != "local payload" || r.URL.Query().Get("path") != "remote/tree/example.txt" {
				http.Error(w, "wrong upload", 400)
				return
			}
			_ = json.NewEncoder(w).Encode(fileInfo{Path: r.URL.Query().Get("path"), Size: int64(len(data))})
		case "/api/files":
			entries := []fileInfo{{Name: "report.txt", Path: "sub/tree/report.txt", Size: 11, Version: requested}, {Name: "empty", Path: "sub/tree/empty", Directory: true}}
			if r.URL.Query().Get("path") == "sub/tree/empty" {
				entries = nil
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"files": entries, "limit": 2000})
		case "/api/files/download":
			if name != "bob" || r.URL.Query().Get("path") != "sub/tree/report.txt" {
				http.Error(w, "wrong download", 400)
				return
			}
			w.Write([]byte("server data"))
		default:
			http.NotFound(w, r)
		}
	}))
}

func TestDesktopTwoAccountsDirectoryTransfers(t *testing.T) {
	server := fakeDesktopAPI(t)
	defer server.Close()
	ctx := context.Background()
	alice, err := loginWeb(ctx, server.URL, "alice", "fixture")
	if err != nil {
		t.Fatal(err)
	}
	bob, err := loginWeb(ctx, server.URL, "bob", "fixture")
	if err != nil {
		t.Fatal(err)
	}
	local := t.TempDir()
	if err := os.Mkdir(filepath.Join(local, "tree"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(local, "tree", "example.txt"), []byte("local payload"), 0600); err != nil {
		t.Fatal(err)
	}
	var progress transferProgress
	update := func(next transferProgress) { progress = next }
	upload := transferTask{client: alice, environment: "env-alice", local: local, remote: "remote", entry: fileInfo{Name: "tree", Path: "tree", Directory: true}, upload: true}
	if err := upload.run(ctx, update); err != nil {
		t.Fatal(err)
	}
	if progress.files != 1 || progress.directories != 1 || progress.bytes != 13 || progress.totalBytes != 13 {
		t.Fatalf("upload progress: %+v", progress)
	}
	down := transferTask{client: bob, environment: "env-bob", local: t.TempDir(), remote: "sub", entry: fileInfo{Name: "tree", Path: "tree", Directory: true}}
	if err := down.run(ctx, update); err != nil {
		t.Fatal(err)
	}
	if progress.files != 1 || progress.directories != 2 || progress.bytes != 11 || progress.totalBytes != 11 {
		t.Fatalf("download progress: %+v", progress)
	}
	data, err := os.ReadFile(filepath.Join(down.local, "tree", "report.txt"))
	if err != nil || string(data) != "server data" {
		t.Fatalf("download: %s, %v", data, err)
	}
	if err := down.run(ctx, update); err == nil {
		t.Fatal("existing directory silently overwritten")
	}
	if info, err := os.Stat(filepath.Join(down.local, "tree", "empty")); err != nil || !info.IsDir() {
		t.Fatal("empty directory missing")
	}
}

func TestShortDownloadNeverPublishes(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := receiveFile(root, "short.txt", 8, strings.NewReader("short")); err == nil {
		t.Fatal("truncated transfer accepted")
	}
	items, err := fs.ReadDir(root.FS(), ".")
	if err != nil || len(items) != 0 {
		t.Fatalf("transfer left partial output: %v", items)
	}
}
