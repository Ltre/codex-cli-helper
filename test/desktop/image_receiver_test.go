package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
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
	if err := receiver.configure(client, root, "生图"); err != nil {
		t.Fatal(err)
	}
	other := *client
	other.account.ID = 5
	if err := receiver.configure(&other, root, "生图"); err == nil {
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
	_, _, _, records = restarted.snapshot(key)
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
