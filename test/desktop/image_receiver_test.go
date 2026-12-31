package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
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

func TestReceiverExplorerButtonUsesCurrentAccountsConfiguredRoot(t *testing.T) {
	client, err := newWebClient("https://receiver.example")
	if err != nil {
		t.Fatal(err)
	}
	client.account.ID, client.account.Username = 15, "first"
	other, unconfigured := *client, *client
	other.account.ID, other.account.Username = 16, "second"
	unconfigured.account.ID = 17
	receiver, err := loadImageReceiver(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	firstRoot := filepath.Join(t.TempDir(), "第一个 接收目录")
	secondRoot := filepath.Join(t.TempDir(), "第二个 接收目录")
	for owner, root := range map[*webClient]string{client: firstRoot, &other: secondRoot} {
		if err := os.Mkdir(root, 0700); err != nil {
			t.Fatal(err)
		}
		if err := receiver.configure(owner, root); err != nil {
			t.Fatal(err)
		}
	}
	ui := &desktopUI{receiver: receiver, receiverRows: row(1)}
	toolbar := func(account *webClient) []*unison.Panel {
		ui.current = &accountView{client: account}
		ui.drawReceiver()
		return ui.receiverRows.Children()[0].Children()
	}
	title := func(panel *unison.Panel) string { return panel.Self.(*unison.Button).Text.String() }
	if controls := toolbar(&unconfigured); len(controls) != 2 || title(controls[1]) != "选择目录" {
		t.Fatal("未配置的账号必须只提供选择目录入口")
	}
	controls := toolbar(client)
	if len(controls) != 3 || title(controls[1]) != "打开接收目录" || title(controls[2]) != "更改接收目录" ||
		controls[1].Self.(*unison.Button).BackgroundInk != unison.RGB(255, 222, 105) {
		t.Fatal("黄色快捷按钮应位于更改接收目录的相邻左侧")
	}
	var opened string
	open := func(target string) error { opened = target; return nil }
	if err := receiver.openDirectory(client, open); err != nil || opened != firstRoot {
		t.Fatalf("首个账号的打开路径错误: %q, %v", opened, err)
	}
	if err := receiver.openDirectory(&other, open); err != nil || opened != secondRoot {
		t.Fatalf("切换账号后必须打开对应的接收根目录: %q, %v", opened, err)
	}
	if err := receiver.openDirectory(&unconfigured, open); err == nil {
		t.Fatal("未配置时不应打开任何账号的目录")
	}
	launchFailure := errors.New("fixture Explorer launch failure")
	if err := receiver.openDirectory(client, func(string) error { return launchFailure }); !errors.Is(err, launchFailure) {
		t.Fatalf("启动失败原因丢失: %v", err)
	}
	if err := os.Remove(firstRoot); err != nil {
		t.Fatal(err)
	}
	if err := receiver.openDirectory(client, open); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("目录已不存在时应说明原因: %v", err)
	}
}

func TestReceiverRetriesUnconfirmedReceiptWithoutDownloadingAgain(t *testing.T) {
	content := []byte("verified local image bytes")
	item := imageDelivery{ID: strings.Repeat("d", 64), Digest: fmt.Sprintf("%x", sha256.Sum256(content)),
		Path: "批次/会话-1/图片.jpg", Directory: "批次/会话-1", Cursor: 1,
		State: "available", Version: "fixture-v1", Bytes: int64(len(content))}
	var downloads, receipts atomic.Int32
	var receiverID string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch req.URL.Path {
		case "/workflow/api/deliveries":
			var items []imageDelivery
			if req.URL.Query().Get("after") == "0" {
				items = []imageDelivery{item}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"items": items, "cursor": item.Cursor})
		case "/workflow/api/deliveries/" + item.ID + "/file":
			downloads.Add(1)
			w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-%d/%d", len(content)-1, len(content)))
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(content)
		case "/workflow/api/deliveries/" + item.ID + "/receipt":
			var data map[string]string
			if err := json.NewDecoder(req.Body).Decode(&data); err != nil || data["digest"] != item.Digest || data["version"] != item.Version || data["receiver"] != receiverID {
				t.Errorf("错误的回执参数: %v, %v", data, err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if receipts.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"fixture receipt unavailable"}`))
				return
			}
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			http.NotFound(w, req)
		}
	}))
	defer server.Close()
	client, err := newWebClient(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	client.account.ID = 3
	state := t.TempDir()
	receiver, err := loadImageReceiver(state)
	if err != nil {
		t.Fatal(err)
	}
	root, key := t.TempDir(), receiverKey(client)
	if err := receiver.configure(client, root); err != nil {
		t.Fatal(err)
	}
	receiverID = receiver.profiles[key].Receiver
	if err := receiver.poll(context.Background(), key, client); err != nil {
		t.Fatal(err)
	}
	_, _, items := receiver.snapshot(key)
	if len(items) != 1 || items[0].Received == "" || items[0].Acknowledged || !strings.Contains(items[0].Error, "fixture receipt unavailable") {
		t.Fatalf("落盘成功且回执失败时必须保留待同步的接收记录: %+v", items)
	}
	actual, err := os.ReadFile(filepath.Join(root, items[0].Target))
	if err != nil || string(actual) != string(content) {
		t.Fatalf("本地文件应保留已核对的内容: %q, %v", actual, err)
	}
	receiver, err = loadImageReceiver(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := receiver.poll(context.Background(), key, client); err != nil {
		t.Fatal(err)
	}
	_, _, synced := receiver.snapshot(key)
	if len(synced) != 1 || !synced[0].Acknowledged || synced[0].Error != "" || downloads.Load() != 1 || receipts.Load() != 2 {
		t.Fatalf("重启后应补报回执并复用本地文件: %+v, 下载 %d 次, 回执 %d 次", synced, downloads.Load(), receipts.Load())
	}
}
