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
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/richardwilkes/unison"
)

func TestImageReceiverRestartsAtOffsetAndLocalDeleteDoesNotCallServer(t *testing.T) {
	content := []byte("fixture image bytes for download")
	const cut = 10
	var requests, deletes atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method == http.MethodDelete {
			deletes.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("{}"))
			return
		}
		offset, err := strconv.Atoi(req.URL.Query().Get("offset"))
		if err != nil || offset < 0 || offset >= len(content) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", offset, len(content)-1, len(content)))
		w.Header().Set("Content-Length", strconv.Itoa(len(content)-offset))
		w.WriteHeader(http.StatusPartialContent)
		if requests.Add(1) == 1 {
			_, _ = w.Write(content[:cut])
			return
		}
		if offset != cut {
			t.Errorf("续传位置 %d, expected %d", offset, cut)
		}
		_, _ = w.Write(content[offset:])
	}))
	defer server.Close()
	client, err := newWebClient(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	client.account.ID = 4
	state, root := t.TempDir(), t.TempDir()
	receiver, err := loadImageReceiver(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := receiver.configure(client, root); err != nil {
		t.Fatal(err)
	}
	other := *client
	other.account.ID = 5
	if err := receiver.configure(&other, root); err == nil {
		t.Fatal("独立账号不应共享接收根目录")
	}
	item := imageDelivery{ID: strings.Repeat("a", 64), Digest: fmt.Sprintf("%x", sha256.Sum256(content)),
		Path: "生图-20261230-123456/会话-2/深层/图片.jpg", Directory: "生图-20261230-123456/会话-2",
		Environment: strings.Repeat("b", 32), State: "available", Version: "1", Bytes: int64(len(content)), Cursor: 1}
	key := receiverKey(client)
	records, err := receiver.merge(key, 1, []imageDelivery{item})
	if err != nil || len(records) != 1 {
		t.Fatalf("manifest: %v %v", records, err)
	}
	record := records[0]
	if record.Target != filepath.FromSlash(item.Path) {
		t.Fatalf("新接收任务必须直接写入选中的根目录: %s", record.Target)
	}
	if _, err := receiveImage(context.Background(), client, record); err == nil {
		t.Fatal("截断传输不应报告成功")
	}
	if _, err := os.Stat(filepath.Join(root, record.Target)); !os.IsNotExist(err) {
		t.Fatalf("断网时不应发布成品: %v", err)
	}
	restarted, err := loadImageReceiver(state)
	if err != nil {
		t.Fatal(err)
	}
	_, _, records = restarted.snapshot(key)
	record = records[0]
	stamp, err := receiveImage(context.Background(), client, record)
	if err != nil {
		t.Fatal(err)
	}
	record.Received, record.Status = stamp, "本地已接收"
	if !restarted.update(key, record) {
		t.Fatal("接收成功记录未保存")
	}
	if local, remote := restarted.remove(client, record, false, false); local != nil || remote != nil || deletes.Load() != 0 {
		t.Fatalf("默认删除仅作用于本地: %v %v requests=%d", local, remote, deletes.Load())
	}
	if _, err := os.Stat(filepath.Join(root, record.Target)); !os.IsNotExist(err) {
		t.Fatalf("本地文件未删除: %v", err)
	}
}

func TestReceiverKeepsLegacyTargetsAndCanRetryServerDelete(t *testing.T) {
	var files, directories atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var body struct {
			Path, Version string
			Directory     bool
		}
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil || req.Method != http.MethodDelete ||
			!strings.HasPrefix(req.URL.Path, "/workflow/api/deliveries/") || body.Version != "v1" {
			t.Errorf("删除请求格式异常: %s %+v %v", req.URL.Path, body, err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if body.Directory {
			directories.Add(1)
			if !strings.HasSuffix(body.Path, "/分组") {
				t.Errorf("服务端目录错误: %s", body.Path)
			}
		} else {
			if files.Add(1) == 1 {
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"error":"夹具冲突"}`))
				return
			}
			if !strings.HasSuffix(body.Path, "/分组/原图.jpg") {
				t.Errorf("服务端文件错误: %s", body.Path)
			}
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer server.Close()
	client, err := newWebClient(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	client.account.ID = 19
	key := receiverKey(client)
	state, root := t.TempDir(), t.TempDir()
	item := imageDelivery{ID: strings.Repeat("a", 64), Digest: strings.Repeat("b", 64), Path: "批次/会话-2/分组/原图.jpg",
		Directory: "批次/会话-2", Cursor: 1, State: "available", Version: "v1", Original: true}
	prior := imageReceipt{imageDelivery: item, Root: root, Target: filepath.Join("生图", filepath.FromSlash(item.Path)),
		Status: "本地已接收", Received: "old", Acknowledged: true}
	legacy := map[string]any{key: map[string]any{"Root": root, "Mapping": "生图", "Receiver": "legacy", "Cursor": 1,
		"Items": map[string]imageReceipt{item.ID: prior}}}
	data, _ := json.Marshal(legacy)
	if err = os.WriteFile(filepath.Join(state, receiverStateFile), data, 0600); err != nil {
		t.Fatal(err)
	}
	receiver, err := loadImageReceiver(state)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Dir(filepath.Join(root, prior.Target)), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, prior.Target), []byte("legacy image"), 0600); err != nil {
		t.Fatal(err)
	}
	if local, remote := receiver.remove(client, prior, false, true); local != nil || remote == nil {
		t.Fatalf("必须分别报告两端的结果: %v, %v", local, remote)
	}
	if local, remote := receiver.remove(client, prior, false, true); local != nil || remote != nil {
		t.Fatalf("应能补做首次失败的服务器删除: %v, %v", local, remote)
	}
	if local, remote := receiver.remove(client, prior, true, true); local != nil || remote != nil || files.Load() != 2 || directories.Load() != 1 {
		t.Fatalf("应能确认删除嵌套目录: %v, %v", local, remote)
	}
	newItem := item
	newItem.ID, newItem.Path, newItem.Cursor = strings.Repeat("c", 64), "批次/会话-2/分组/新成品.jpg", 2
	if _, err = receiver.merge(key, 2, []imageDelivery{newItem}); err != nil {
		t.Fatal(err)
	}
	if target := receiver.profiles[key].Items[newItem.ID].Target; target != filepath.FromSlash(newItem.Path) {
		t.Fatalf("旧配置中新下发的图片必须直接使用已选目录: %s", target)
	}
	if runtime.GOOS == "windows" {
		caseVariant := newItem
		caseVariant.ID, caseVariant.Path, caseVariant.Cursor = strings.Repeat("d", 64), "批次/会话-2/分组/新成品.JPG", 3
		if _, err = receiver.merge(key, 3, []imageDelivery{caseVariant}); err != nil {
			t.Fatal(err)
		}
		if target := receiver.profiles[key].Items[caseVariant.ID].Target; strings.EqualFold(target, filepath.FromSlash(newItem.Path)) {
			t.Fatalf("文件名仅大小写不同时两张图片也要分别接收: %s", target)
		}
	}
}

func TestReceiverPathsWrapWithoutTruncating(t *testing.T) {
	for _, path := range []string{
		`C:\接收目录有空格 folder\生图-20261230-123456\会话-12\` + strings.Repeat("远程成品test", 18) + ".jpg",
		"生图-20261230-123456/会话-12/" + strings.Repeat("abcdefghijk-没有空格的路径", 12) + ".png",
	} {
		font := unison.SystemFont.Face().Font(14)
		text := unison.NewText(path, &unison.TextDecoration{Font: font})
		lines := wrapReceiverText(text, 320)
		if len(lines) < 2 {
			t.Fatalf("长路径需要换行: %q", path)
		}
		var rendered strings.Builder
		for _, line := range lines {
			if line.Width() > 320 {
				t.Fatalf("路径超出布局宽度: %q", line.String())
			}
			rendered.WriteString(line.String())
		}
		if rendered.String() != path {
			t.Fatalf("路径显示不完整: %q", rendered.String())
		}
	}
}
