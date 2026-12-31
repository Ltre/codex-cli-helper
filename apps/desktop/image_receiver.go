package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

const receiverStateFile = "image-receiver.json"

type imageDelivery struct {
	ID, Batch, Environment, Session, Directory, Path, Digest, Version, State string
	Bytes, Cursor                                                            int64
	Original                                                                 bool
}

type imageReceipt struct {
	imageDelivery
	Root, Target, Received, Status, Error string
	Acknowledged                          bool
}

type receiverProfile struct {
	Root, Receiver string
	Cursor         int64
	Items          map[string]imageReceipt
}

type receiverWorker struct {
	client *webClient
	cancel context.CancelFunc
	done   chan struct{}
}

type imageReceiver struct {
	directory string
	mu        sync.Mutex
	profiles  map[string]*receiverProfile
	workers   map[string]receiverWorker
	failures  map[string]string
}

func loadImageReceiver(directory string) (*imageReceiver, error) {
	receiver := &imageReceiver{directory: directory, profiles: make(map[string]*receiverProfile),
		workers: make(map[string]receiverWorker), failures: make(map[string]string)}
	data, err := os.ReadFile(filepath.Join(directory, receiverStateFile))
	if errors.Is(err, os.ErrNotExist) {
		return receiver, nil
	}
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal(data, &receiver.profiles); err != nil {
		return nil, err
	}
	if receiver.profiles == nil {
		return nil, errors.New("生图接收配置无法读取")
	}
	return receiver, nil
}

func receiverKey(client *webClient) string {
	return client.origin.String() + "|" + strconv.Itoa(client.account.ID)
}

func receiverID() string {
	var raw [16]byte
	_, _ = rand.Read(raw[:])
	encoded := hex.EncodeToString(raw[:])
	return encoded[:8] + "-" + encoded[8:12] + "-" + encoded[12:16] + "-" + encoded[16:20] + "-" + encoded[20:]
}

func (r *imageReceiver) save() error {
	data, err := json.Marshal(r.profiles)
	if err != nil {
		return err
	}
	return writeWorkspacePreference(r.directory, receiverStateFile, data)
}

func receiverPath(value string) (string, error) {
	if value == "" || value == "." || strings.ContainsAny(value, "\\:") || path.Clean(value) != value {
		return "", errors.New("成品路径不受支持")
	}
	return filepath.Localize(value)
}

func equalOrInside(root, other string) bool {
	if runtime.GOOS == "windows" {
		root, other = strings.ToLower(root), strings.ToLower(other)
	}
	relative, err := filepath.Rel(root, other)
	return err == nil && filepath.IsLocal(relative)
}

func receiverTargetKey(root, target string) string {
	name := filepath.Join(root, target)
	if runtime.GOOS == "windows" {
		return strings.ToLower(name)
	}
	return name
}

func (r *imageReceiver) configure(client *webClient, root string) error {
	root, err := filepath.EvalSymlinks(root)
	if err != nil {
		return err
	}
	root, err = filepath.Abs(root)
	if err != nil {
		return err
	}
	handle, err := os.OpenRoot(root)
	if err != nil {
		return err
	}
	defer handle.Close()
	key := receiverKey(client)
	r.mu.Lock()
	defer r.mu.Unlock()
	conflicts := func(other string) bool {
		return other != "" && (equalOrInside(other, root) || equalOrInside(root, other))
	}
	for owner, profile := range r.profiles {
		if owner == key || profile == nil {
			continue
		}
		if conflicts(profile.Root) {
			return errors.New("请选择一个与其他账号互不包含的接收目录")
		}
		for _, item := range profile.Items {
			if item.Status != "已跳过" && conflicts(item.Root) {
				return errors.New("该目录与其他账号已有接收记录的目录重叠")
			}
		}
	}
	probe := ".codexch-receiver-" + receiverID()
	file, err := handle.OpenFile(probe, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return fmt.Errorf("无法写入所选目录：%w", err)
	}
	closeErr := file.Close()
	if err = errors.Join(closeErr, handle.Remove(probe)); err != nil {
		return err
	}
	prior := r.profiles[key]
	profile := &receiverProfile{Root: root, Receiver: receiverID(), Items: make(map[string]imageReceipt)}
	if prior != nil {
		profile.Receiver, profile.Cursor, profile.Items = prior.Receiver, prior.Cursor, prior.Items
	}
	r.profiles[key] = profile
	if err = r.save(); err != nil {
		if prior == nil {
			delete(r.profiles, key)
		} else {
			r.profiles[key] = prior
		}
	}
	return err
}

func (r *imageReceiver) snapshot(key string) (root, problem string, records []imageReceipt) {
	r.mu.Lock()
	defer r.mu.Unlock()
	problem = r.failures[key]
	if profile := r.profiles[key]; profile != nil {
		root = profile.Root
		for _, item := range profile.Items {
			records = append(records, item)
		}
	}
	return
}

func (r *imageReceiver) openDirectory(client *webClient, open func(string) error) error {
	r.mu.Lock()
	var root string
	if profile := r.profiles[receiverKey(client)]; profile != nil {
		root = profile.Root
	}
	r.mu.Unlock()
	if !filepath.IsAbs(root) {
		return errors.New("当前账号没有有效的接收目录")
	}
	folder, err := os.Open(root)
	if err != nil {
		return fmt.Errorf("无法访问接收目录：%w", err)
	}
	_, err = folder.ReadDir(1)
	_ = folder.Close()
	if err != nil && !errors.Is(err, io.EOF) {
		return fmt.Errorf("无法读取接收目录：%w", err)
	}
	return open(root)
}

func (r *imageReceiver) attach(client *webClient) {
	if r == nil {
		return
	}
	key := receiverKey(client)
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.profiles[key] == nil {
		return
	}
	worker, active := r.workers[key]
	if active {
		if worker.client == client {
			return
		}
		worker.cancel()
	}
	ctx, cancel := context.WithCancel(context.Background())
	identity := *client
	done := make(chan struct{})
	r.workers[key] = receiverWorker{client, cancel, done}
	go func() {
		defer close(done)
		if active {
			<-worker.done
		}
		r.run(ctx, key, &identity)
	}()
}

func (r *imageReceiver) detach(client *webClient) {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	key := receiverKey(client)
	if worker, ok := r.workers[key]; ok {
		worker.cancel()
		worker.client = nil
		r.workers[key] = worker
	}
}

func (r *imageReceiver) run(ctx context.Context, key string, client *webClient) {
	for ctx.Err() == nil {
		err := r.poll(ctx, key, client)
		if ctx.Err() != nil {
			return
		}
		r.mu.Lock()
		if err == nil {
			delete(r.failures, key)
		} else {
			r.failures[key] = err.Error()
		}
		r.mu.Unlock()
		delay := 2 * time.Second
		if err != nil {
			delay = 8 * time.Second
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
		case <-timer.C:
		}
		timer.Stop()
	}
}

func (r *imageReceiver) poll(ctx context.Context, key string, client *webClient) error {
	r.mu.Lock()
	profile := r.profiles[key]
	cursor, receiver := profile.Cursor, profile.Receiver
	wait := true
	for _, item := range profile.Items {
		if item.State == "available" && item.Status != "已跳过" && item.Status != "路径不可用" && !item.Acknowledged {
			wait = false
			break
		}
	}
	r.mu.Unlock()
	var feed struct {
		Cursor int64
		Items  []imageDelivery
	}
	query := url.Values{"after": {strconv.FormatInt(cursor, 10)}}
	if wait {
		query.Set("wait", "1")
	}
	request, cancel := context.WithTimeout(ctx, 15*time.Second)
	err := client.json(request, http.MethodGet, "/workflow/api/deliveries", query, nil, &feed)
	cancel()
	if err != nil {
		return err
	}
	records, err := r.merge(key, feed.Cursor, feed.Items)
	if err != nil {
		return err
	}
	for _, item := range records {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if item.State == "missing" || item.Status == "已跳过" || item.Status == "路径不可用" || item.Acknowledged {
			continue
		}
		if item.Status == "传输中断" {
			item.Status, item.Error = "恢复传输", ""
		} else if item.Status != "本地已接收" {
			item.Status, item.Error = "正在传输", ""
		}
		if !r.update(key, item) {
			continue
		}
		fileContext, stop := context.WithTimeout(ctx, 3*time.Minute)
		received, failure := receiveImage(fileContext, client, item)
		stop()
		if failure != nil {
			item.Status, item.Error = "传输中断", failure.Error()
			r.update(key, item)
			continue
		}
		if item.Received == "" {
			item.Received = received
		}
		item.Status = "本地已接收"
		if !r.update(key, item) {
			continue
		}
		request, cancel = context.WithTimeout(ctx, 15*time.Second)
		err = client.json(request, http.MethodPut, "/workflow/api/deliveries/"+item.ID+"/receipt", nil,
			map[string]string{"receiver": receiver, "digest": item.Digest, "version": item.Version}, &struct{}{})
		cancel()
		item.Acknowledged = err == nil
		item.Error = ""
		if err != nil {
			item.Error = "服务器回执同步失败：" + err.Error()
		}
		r.update(key, item)
	}
	return nil
}

func (r *imageReceiver) merge(key string, cursor int64, items []imageDelivery) ([]imageReceipt, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	profile := r.profiles[key]
	previous := profile.Cursor
	owners := make(map[string]string, len(profile.Items))
	for id, prior := range profile.Items {
		if prior.Target != "" && prior.Status != "已跳过" {
			owners[receiverTargetKey(prior.Root, prior.Target)] = id
		}
	}
	for _, item := range items {
		prior, exists := profile.Items[item.ID]
		if item.State == "missing" {
			if exists {
				prior.imageDelivery, prior.Status = item, "服务器文件已不存在"
			} else {
				prior = imageReceipt{imageDelivery: item, Status: "服务器文件已不存在"}
			}
			profile.Items[item.ID] = prior
			continue
		}
		if exists && item.Digest == prior.Digest && item.Version == prior.Version && item.Path == prior.Path && prior.Status != "服务器文件已不存在" {
			if item.Cursor != prior.Cursor {
				prior.Acknowledged = false
			}
			prior.imageDelivery = item
			profile.Items[item.ID] = prior
			continue
		}
		component, err := receiverPath(item.Path)
		if err != nil || !strings.HasPrefix(item.Path, item.Directory+"/") || len(item.ID) != 64 || len(item.Digest) != 64 {
			profile.Items[item.ID] = imageReceipt{imageDelivery: item, Status: "路径不可用"}
			continue
		}
		target := component
		root := profile.Root
		// Existing receipts keep the exact destination, including any legacy subdirectory.
		if exists && prior.Target != "" {
			if item.Path == prior.Path {
				target, root = prior.Target, prior.Root
			} else if path.Dir(item.Path) == path.Dir(prior.Path) {
				target, root = filepath.Join(filepath.Dir(prior.Target), filepath.Base(component)), prior.Root
			}
		}
		ext := filepath.Ext(target)
		stem := strings.TrimSuffix(target, ext)
		for index := 1; ; index++ {
			key := receiverTargetKey(root, target)
			if owner := owners[key]; owner == "" || owner == item.ID {
				owners[key] = item.ID
				break
			}
			target = fmt.Sprintf("%s (%d)%s", stem, index, ext)
		}
		profile.Items[item.ID] = imageReceipt{imageDelivery: item, Root: root, Target: target, Status: "等待下发"}
	}
	profile.Cursor = max(cursor, previous)
	if len(items) != 0 {
		if err := r.save(); err != nil {
			profile.Cursor = previous
			return nil, err
		}
	}
	records := make([]imageReceipt, 0, len(profile.Items))
	for _, item := range profile.Items {
		records = append(records, item)
	}
	return records, nil
}

func (r *imageReceiver) update(key string, item imageReceipt) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	profile := r.profiles[key]
	prior := profile.Items[item.ID]
	if prior.Digest != item.Digest || prior.Version != item.Version || prior.Cursor != item.Cursor || prior.Status == "已跳过" || prior.State != item.State {
		return false
	}
	profile.Items[item.ID] = item
	if err := r.save(); err != nil {
		profile.Items[item.ID] = prior
		r.failures[key] = "无法保存接收进度：" + err.Error()
		return false
	}
	return true
}

func receiverDigest(root *os.Root, name string, size int64) string {
	file, err := root.Open(name)
	if err != nil {
		return ""
	}
	defer file.Close()
	stat, err := file.Stat()
	if err != nil || !stat.Mode().IsRegular() || stat.Size() != size {
		return ""
	}
	sum := sha256.New()
	if _, err = io.Copy(sum, file); err != nil {
		return ""
	}
	return hex.EncodeToString(sum.Sum(nil))
}

func receiveImage(ctx context.Context, client *webClient, item imageReceipt) (string, error) {
	now := func() string { return time.Now().Format(time.RFC3339) }
	root, err := os.OpenRoot(item.Root)
	if err != nil {
		return "", err
	}
	defer root.Close()
	if !filepath.IsLocal(item.Target) || item.Target == "." || item.Bytes <= 0 || (!item.Original && item.Bytes > 100<<20) {
		return "", errors.New("接收目标或大小无效")
	}
	if receiverDigest(root, item.Target, item.Bytes) == item.Digest {
		return now(), nil
	}
	directory := filepath.Dir(item.Target)
	if err := root.MkdirAll(directory, 0700); err != nil {
		return "", err
	}
	partial := filepath.Join(directory, ".codexch-"+item.ID[:16]+"-"+item.Digest[:16]+".part")
	file, err := root.OpenFile(partial, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return "", err
	}
	defer file.Close()
	stat, err := file.Stat()
	if err != nil || !stat.Mode().IsRegular() || stat.Size() > item.Bytes {
		return "", errors.New("本地断点文件无法核对")
	}
	offset := stat.Size()
	if offset < item.Bytes {
		query := url.Values{"offset": {strconv.FormatInt(offset, 10)}, "digest": {item.Digest}}
		response, err := client.request(ctx, http.MethodGet, "/workflow/api/deliveries/"+item.ID+"/file", query, nil, "", 0)
		if err != nil {
			return "", err
		}
		defer response.Body.Close()
		if response.StatusCode != http.StatusPartialContent || response.Header.Get("Content-Range") != fmt.Sprintf("bytes %d-%d/%d", offset, item.Bytes-1, item.Bytes) {
			return "", errors.New("服务器断点响应与交付记录不符")
		}
		if _, err = file.Seek(offset, io.SeekStart); err != nil {
			return "", err
		}
		size, err := io.Copy(file, io.LimitReader(response.Body, item.Bytes-offset+1))
		syncErr := file.Sync()
		if err != nil {
			return "", err
		}
		if syncErr != nil {
			return "", syncErr
		}
		if size != item.Bytes-offset {
			return "", io.ErrUnexpectedEOF
		}
	}
	if err := file.Close(); err != nil {
		return "", err
	}
	if receiverDigest(root, partial, item.Bytes) != item.Digest {
		_ = root.Remove(partial)
		return "", errors.New("成品校验失败，准备重新接收")
	}
	if err := root.Rename(partial, item.Target); err != nil {
		return "", err
	}
	return now(), nil
}

func (r *imageReceiver) remove(client *webClient, item imageReceipt, directory, server bool) (error, error) {
	r.mu.Lock()
	profile := r.profiles[receiverKey(client)]
	notRemoved := func(message string) (error, error) {
		r.mu.Unlock()
		var remote error
		if server {
			remote = errors.New("未执行，请核对接收记录后重试")
		}
		return errors.New(message), remote
	}
	if profile == nil {
		return notRemoved("接收记录已变化，请重新确认")
	}
	current := profile.Items[item.ID]
	if current.Digest != item.Digest || current.Version != item.Version || current.Target != item.Target || current.Root != item.Root ||
		(current.Received == "" && current.Status != "已跳过") {
		return notRemoved("接收记录已变化，请重新确认")
	}
	target, remote := item.Target, item.Path
	if directory {
		target, remote = filepath.Dir(target), path.Dir(remote)
		for _, row := range profile.Items {
			if row.Root == item.Root && equalOrInside(target, row.Target) &&
				(row.Status == "正在传输" || row.Status == "恢复传输") {
				return notRemoved("此目录中还有成品正在接收，请等待接收结束")
			}
		}
	}
	root, localError := os.OpenRoot(item.Root)
	if localError == nil {
		if !filepath.IsLocal(target) || target == "." {
			localError = errors.New("删除路径无效")
		} else if directory {
			localError = root.RemoveAll(target)
		} else {
			localError = root.Remove(target)
		}
		root.Close()
	}
	if current.Status == "已跳过" && !directory && errors.Is(localError, os.ErrNotExist) {
		localError = nil
	}
	if localError == nil {
		for id, row := range profile.Items {
			if row.Root == item.Root && (row.Target == target || directory && equalOrInside(target, row.Target)) {
				row.Status, row.Received = "已跳过", ""
				profile.Items[id] = row
			}
		}
		localError = r.save()
	}
	r.mu.Unlock()
	if !server {
		return localError, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	remoteError := client.json(ctx, http.MethodDelete, "/workflow/api/deliveries/"+item.ID, nil,
		map[string]any{"path": remote, "directory": directory, "version": item.Version}, &struct{}{})
	return localError, remoteError
}
