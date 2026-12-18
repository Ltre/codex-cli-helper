package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestDirectoryDownloadKeepsSmallFilesAndSkipsLinks(t *testing.T) {
	const folder = "FolderSyncTest/node_modules"
	const selected = "FolderSyncTest"
	var downloaded, current, peak atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		remote := req.URL.Query().Get("path")
		switch req.URL.Path {
		case "/api/files":
			var entries []fileInfo
			limit := 2000
			switch remote {
			case selected:
				entries = []fileInfo{{Name: "node_modules", Path: folder, Directory: true}}
			case folder:
				offset, _ := strconv.Atoi(req.URL.Query().Get("offset"))
				for n := offset; n < min(3501, offset+limit); n++ {
					name := fmt.Sprintf("file-%04d.d.ts", n)
					entries = append(entries, fileInfo{Name: name, Path: path.Join(folder, name), Size: 1, Unsupported: n == 3500})
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"files": entries, "limit": limit})
		case "/api/transfers":
			_, _ = w.Write([]byte("{}"))
		case "/api/files/download":
			active := current.Add(1)
			for old := peak.Load(); old < active && !peak.CompareAndSwap(old, active); old = peak.Load() {
			}
			defer current.Add(-1)
			if strings.HasSuffix(remote, "-0040.d.ts") {
				http.Error(w, "fixture error", http.StatusConflict)
				return
			}
			time.Sleep(5 * time.Millisecond)
			_, _ = w.Write([]byte("x"))
			downloaded.Add(1)
		default:
			http.NotFound(w, req)
		}
	}))
	defer server.Close()
	client, err := newWebClient(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	task := transferTask{client: client, local: dir, entry: fileInfo{Path: selected, Directory: true}}
	var preparations []string
	plan, skipped, err := task.plan(ctx, root, func(directory string) {
		preparations = append(preparations, directory)
	})
	if err != nil || len(plan) != 3502 || skipped != 1 {
		t.Fatalf("plan contains %d entries (%d skipped): %v", len(plan), skipped, err)
	}
	if strings.Join(preparations, "|") != "/"+selected+"|/"+folder {
		t.Fatalf("unexpected preparation progress: %v", preparations)
	}
	var completed transferProgress
	update := func(p transferProgress) { completed = p }
	err = task.downloadPlan(ctx, root, plan[:42], "fixture", transferProgress{totalFiles: 40, totalBytes: 40}, update)
	if err != nil || completed.files != 40 || completed.bytes != 40 || downloaded.Load() != 40 || peak.Load() < 2 || peak.Load() > 4 {
		t.Fatalf("downloaded=%d peak=%d completed=%+v error=%v", downloaded.Load(), peak.Load(), completed, err)
	}
	contents, err := os.ReadFile(filepath.Join(dir, folder, "file-0039.d.ts"))
	if err != nil || string(contents) != "x" {
		t.Fatalf("unexpected downloaded file: %q (%v)", contents, err)
	}
	err = task.downloadPlan(ctx, root, plan[42:48], "fixture", transferProgress{totalFiles: 6, totalBytes: 6}, update)
	if err == nil || !strings.Contains(err.Error(), "file-0040.d.ts") {
		t.Fatalf("expected the specific transfer failure, got %v", err)
	}
	if _, err = client.files(ctx, "", selected); err != nil {
		t.Fatalf("directory navigation after failure: %v", err)
	}
}
