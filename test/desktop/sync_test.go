package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func fixtureFile(name, content string) fileInfo {
	sum := sha256.Sum256([]byte(content))
	return fileInfo{Path: name, Size: int64(len(content)), SHA256: hex.EncodeToString(sum[:])}
}

type fixtureRemote struct {
	files   []fileInfo
	bodies  map[string]string
	uploads map[string]string
}

func (r *fixtureRemote) manifest(_ context.Context, _, folder string) ([]fileInfo, string, error) {
	return r.files, "/fixture/" + folder, nil
}

func (*fixtureRemote) mkdir(context.Context, string, string) error { return nil }

func (r *fixtureRemote) upload(_ context.Context, _, key, _ string, _ fileInfo, input io.Reader) error {
	body, err := io.ReadAll(input)
	r.uploads[key] = string(body)
	return err
}

func (r *fixtureRemote) download(_ context.Context, _, key string) (io.ReadCloser, error) {
	return io.NopCloser(strings.NewReader(r.bodies[key])), nil
}

func TestDirectoryTransfersAndConflicts(t *testing.T) {
	local := t.TempDir()
	for file, contents := range map[string]string{"new.txt": "upload", "both.txt": "changed locally", "lost.txt": "keep local"} {
		if err := os.WriteFile(filepath.Join(local, file), []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
	}
	remote := &fixtureRemote{
		files:   []fileInfo{fixtureFile("both.txt", "changed in cloud"), fixtureFile("incoming.txt", "download"), fixtureFile("damaged.txt", "expected")},
		bodies:  map[string]string{"test/incoming.txt": "download", "test/damaged.txt": "corrupt"},
		uploads: make(map[string]string),
	}
	current := mount{Environment: "a", Local: local, Folder: "test", Synced: map[string]string{
		"both.txt": fixtureFile("both.txt", "previous").SHA256,
		"lost.txt": fixtureFile("lost.txt", "keep local").SHA256,
	}}
	final := make(map[string]syncRow)
	observed := make(map[string]bool)
	updated, err := synchronize(context.Background(), remote, current, func(row syncRow) {
		final[row.Path] = row
		observed[row.State] = true
	})
	if err != nil {
		t.Fatal(err)
	}
	if remote.uploads["test/new.txt"] != "upload" || len(remote.uploads) != 1 {
		t.Fatalf("unexpected transfers: %v", remote.uploads)
	}
	body, err := os.ReadFile(filepath.Join(local, "incoming.txt"))
	if err != nil || string(body) != "download" || updated.Synced["incoming.txt"] != remote.files[1].SHA256 {
		t.Fatalf("download did not commit: %s, %v", body, err)
	}
	if _, err := os.Lstat(filepath.Join(local, "damaged.txt")); !os.IsNotExist(err) {
		t.Fatal("checksum failure must not leave a completed file")
	}
	for _, file := range []string{"both.txt", "lost.txt", "damaged.txt"} {
		if final[file].State != "待处理" {
			t.Fatalf("unexpected state for %s: %v", file, final[file])
		}
	}
	if !observed["上传中"] || !observed["下载中"] || !observed["已同步"] {
		t.Fatalf("missing progress events: %v", observed)
	}
}

func TestRemotePathAndURLCannotEscape(t *testing.T) {
	for _, name := range []string{"../escape", "safe/../../escape", "C:/Windows", "/tmp/file", "unsafe\\path", ".codex-transfer-hidden"} {
		if portable(name) {
			t.Fatalf("allowed unsafe path %q", name)
		}
	}
	for _, address := range []string{"http://example.com", "file:///local", "https://user@example.com", "https://example.com/path"} {
		if _, err := workbenchURL(address); err == nil {
			t.Fatalf("allowed unsafe address %q", address)
		}
	}
}
