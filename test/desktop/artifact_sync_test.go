package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func fixtureArtifact(name, content string) artifactNode {
	return artifactNode{Path: name, Version: fmt.Sprintf("%x", sha256.Sum256([]byte(name+content))), Identity: name,
		SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(content))), Size: int64(len(content))}
}

func TestArtifactSynchronization(t *testing.T) {
	storage, inbox := t.TempDir(), t.TempDir()
	manager, err := loadArtifactSync(storage)
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.configure(inbox); err != nil {
		t.Fatal(err)
	}
	remote := artifactSession{ID: strings.Repeat("a", 64), Directory: "batch/a", Title: "录入:结果", Created: "2026-12-31T01:02:03Z"}
	env := environment{ID: strings.Repeat("b", 32), Label: "测试环境"}
	var lock sync.Mutex
	first, next := "deep/sub/note.txt", "deep/sub/renamed.txt"
	content := map[string]string{first: "first version"}
	manifest := artifactManifest{artifactSession: remote, Entries: []artifactNode{{Path: "deep", Directory: true},
		{Path: "deep/sub", Directory: true}, {Path: "deep/sub/empty", Directory: true}, fixtureArtifact(first, content[first])}}
	var downloads atomic.Int32
	var badStream, rejectVersion bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lock.Lock()
		defer lock.Unlock()
		if r.Method != http.MethodGet || r.URL.Query().Get("environment") != env.ID {
			t.Error("unexpected request", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/manifest") {
			_ = json.NewEncoder(w).Encode(manifest)
			return
		}
		if r.URL.Query().Get("directory") != manifest.Directory {
			w.WriteHeader(http.StatusConflict)
			return
		}
		if r.URL.Query().Get("verify") == "1" {
			if rejectVersion {
				w.WriteHeader(http.StatusConflict)
			}
			return
		}
		downloads.Add(1)
		if badStream {
			_, _ = w.Write([]byte("partial"))
			return
		}
		_, _ = w.Write([]byte(content[r.URL.Query().Get("path")]))
	}))
	defer server.Close()
	client, err := newWebClient(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	client.account = customer{ID: 1, Username: "测试客户"}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	job := &artifactJob{ctx: ctx, cancel: cancel, client: client, environment: env, root: manager.root(), key: "fixture",
		view: artifactSessionView{artifactSession: remote}}
	manager.jobs[job.key] = job
	reconcile := func(wantedRetry bool) {
		t.Helper()
		retry, err := manager.reconcile(ctx, job, remote, "", true)
		if err != nil || retry != wantedRetry {
			t.Fatalf("reconcile retry=%v error=%v", retry, err)
		}
	}
	check := func(file, expected string) {
		t.Helper()
		data, err := os.ReadFile(file)
		if err != nil || string(data) != expected {
			t.Fatalf("%s: %q %v", file, data, err)
		}
	}
	reconcile(false)
	location := filepath.Join(manager.root(), "测试客户", "bbbbbbb", "20261231_090203-录入结果")
	check(filepath.Join(location, first), "first version")
	if info, err := os.Stat(filepath.Join(location, "deep/sub/empty")); err != nil || !info.IsDir() {
		t.Fatal("empty directory missing", err)
	}
	reconcile(false)
	if got := downloads.Load(); got != 1 {
		t.Fatal("matching content downloaded again", got)
	}
	lock.Lock()
	manifest.Entries[3] = fixtureArtifact(next, content[first])
	content[next] = content[first]
	delete(content, first)
	lock.Unlock()
	reconcile(false)
	check(filepath.Join(location, next), "first version")
	if _, err := os.Stat(filepath.Join(location, first)); !os.IsNotExist(err) || downloads.Load() != 1 {
		t.Fatal("rename did not reuse local file", err)
	}
	lock.Lock()
	content[next] = "new official version"
	manifest.Entries[3] = fixtureArtifact(next, content[next])
	badStream = true
	lock.Unlock()
	reconcile(true)
	check(filepath.Join(location, next), "first version")
	lock.Lock()
	badStream, rejectVersion = false, true
	lock.Unlock()
	reconcile(true)
	check(filepath.Join(location, next), "first version")
	lock.Lock()
	rejectVersion = false
	lock.Unlock()
	reconcile(false)
	check(filepath.Join(location, next), "new official version")
	if err := os.WriteFile(filepath.Join(location, next), []byte("corrupted locally"), 0600); err != nil {
		t.Fatal(err)
	}
	reconcile(false)
	check(filepath.Join(location, next), "new official version")
	lock.Lock()
	remote.Title, manifest.Title = "新标题", "新标题"
	lock.Unlock()
	beforeRename := downloads.Load()
	reconcile(false)
	if _, err := os.Stat(location); !os.IsNotExist(err) || downloads.Load() != beforeRename {
		t.Fatalf("title did not rename existing files: %v", err)
	}
	location = job.view.Location
	check(filepath.Join(location, next), "new official version")
	if err := os.WriteFile(filepath.Join(location, "personal.txt"), []byte("keep me"), 0600); err != nil {
		t.Fatal(err)
	}
	lock.Lock()
	manifest.Entries = manifest.Entries[:3]
	lock.Unlock()
	reconcile(false)
	if _, err := os.Stat(filepath.Join(location, next)); !os.IsNotExist(err) {
		t.Fatal("removed server file still exists locally", err)
	}
	check(filepath.Join(location, "personal.txt"), "keep me")
	lock.Lock()
	remote.Directory, manifest.Directory = "batch/b", "batch/b"
	content["result.txt"] = "different directory"
	manifest.Entries = []artifactNode{fixtureArtifact("result.txt", content["result.txt"])}
	lock.Unlock()
	reconcile(false)
	old, err := filepath.Glob(filepath.Join(filepath.Dir(location), "【旧版-1】*-新标题"))
	if err != nil || len(old) != 1 {
		t.Fatal("archive missing", old, err)
	}
	check(filepath.Join(old[0], "personal.txt"), "keep me")
	check(filepath.Join(location, "result.txt"), "different directory")
	if record, err := loadArtifactSync(storage); err != nil || record.state.Sessions[artifactRecordKey(job)].Base != "batch/b" {
		t.Fatal("persistent mapping missing", err)
	}
	manager.applyListing(ctx, client, manager.root(), env, "fixture", nil, map[string]*artifactJob{remote.ID: job}, false)
	check(filepath.Join(location, "result.txt"), "different directory")
	if _, err := manager.localArtifactPath(job.key, "result.txt", false); err == nil {
		t.Fatal("removed session still listed")
	}
}

func TestArtifactDownloadConcurrencyAndWindowsNames(t *testing.T) {
	var active, highest atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("verify") == "1" {
			return
		}
		now := active.Add(1)
		for prior := highest.Load(); prior < now && !highest.CompareAndSwap(prior, now); prior = highest.Load() {
		}
		time.Sleep(35 * time.Millisecond)
		active.Add(-1)
		_, _ = w.Write([]byte("output"))
	}))
	defer server.Close()
	manager, err := loadArtifactSync(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	client, err := newWebClient(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := root.Mkdir("output", 0700); err != nil {
		t.Fatal(err)
	}
	record := &savedArtifactSession{Location: "output", Base: "sample", Entries: map[string]savedArtifact{}, Temporary: map[string]bool{}}
	job := &artifactJob{key: "test", client: client}
	manager.jobs[job.key] = job
	var files sync.WaitGroup
	for i := range 12 {
		files.Go(func() {
			entry := fixtureArtifact(fmt.Sprintf("file-%d.txt", i), "output")
			if err := manager.downloadArtifact(context.Background(), root, job, record, strings.Repeat("c", 64), entry, func() {}); err != nil {
				t.Error(err)
			}
		})
	}
	files.Wait()
	if highest.Load() != 4 || len(record.Entries) != 12 || len(record.Temporary) != 0 {
		t.Fatalf("max transfers=%d, saved=%d, temporary=%d", highest.Load(), len(record.Entries), len(record.Temporary))
	}
	rows, _ := artifactRows([]artifactNode{
		fixtureArtifact("a.txt", "1"), fixtureArtifact("A.TXT", "2"), fixtureArtifact("../outside", "3"), fixtureArtifact("NUL.txt", "4"),
	})
	for _, row := range rows {
		if row.State != artifactInvalid {
			t.Fatal("invalid Windows path accepted", row)
		}
	}
}
