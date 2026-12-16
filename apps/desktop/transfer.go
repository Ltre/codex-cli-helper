package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const maxFileSize = 100 << 20
const maxFiles = 3000

func portable(relative string) bool {
	if !fs.ValidPath(relative) || relative == "." || len(relative) > 2048 || strings.Count(relative, "/") >= 24 {
		return false
	}
	for component := range strings.SplitSeq(relative, "/") {
		if !filepath.IsLocal(component) || len(component) > 255 || strings.ContainsAny(component, "\\:*?\"<>|") ||
			strings.HasPrefix(component, ".codex-transfer-") || strings.HasPrefix(component, ".upload-") || strings.HasSuffix(component, ".") || strings.HasSuffix(component, " ") {
			return false
		}
		for _, char := range component {
			if char < 32 || char == 127 {
				return false
			}
		}
	}
	return true
}

type transferTask struct {
	client                     *webClient
	environment, local, remote string
	entry                      fileInfo
	selection                  []fileInfo
	localIdentity              fs.FileInfo
	upload                     bool
	gate                       *transferGate
}

type transferGate struct {
	mu     sync.Mutex
	paused chan struct{}
}

func (gate *transferGate) set(paused bool) {
	gate.mu.Lock()
	defer gate.mu.Unlock()
	if paused && gate.paused == nil {
		gate.paused = make(chan struct{})
	}
	if !paused && gate.paused != nil {
		close(gate.paused)
		gate.paused = nil
	}
}

func (gate *transferGate) wait(ctx context.Context) error {
	if gate == nil {
		return ctx.Err()
	}
	gate.mu.Lock()
	paused := gate.paused
	gate.mu.Unlock()
	if paused == nil {
		return ctx.Err()
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-paused:
		return nil
	}
}

type transferProgress struct {
	files, directories, totalFiles, totalDirectories int
	bytes, totalBytes                                int64
}

func (task transferTask) plan(ctx context.Context, root *os.Root) ([]fileInfo, error) {
	var plan []fileInfo
	var visit func(fileInfo) error
	visit = func(item fileInfo) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		switch {
		case !portable(item.Path):
			return fmt.Errorf("路径无法在本机安全使用：%s", item.Path)
		case item.Unsupported:
			return fmt.Errorf("不能传输链接或特殊文件：%s", item.Path)
		case len(plan) >= maxFiles:
			return fmt.Errorf("任务超过 %d 个文件或目录，请分批传输：%s", maxFiles, item.Path)
		case !item.Directory && (item.Size < 0 || task.upload && item.Size > maxFileSize):
			return fmt.Errorf("上传文件大小不符合限制：%s", item.Path)
		}
		plan = append(plan, item)
		if !item.Directory {
			return nil
		}
		if task.upload {
			info, err := root.Lstat(filepath.FromSlash(item.Path))
			if err != nil || !info.IsDir() || (item.identity != nil && !os.SameFile(info, item.identity)) {
				return errors.New("上传目录已变化，请刷新后再提交")
			}
			dir, err := root.Open(filepath.FromSlash(item.Path))
			if err != nil {
				return err
			}
			entries, err := dir.ReadDir(maxFiles + 1)
			dir.Close()
			if err != nil && !errors.Is(err, io.EOF) {
				return err
			}
			for _, entry := range entries {
				info, err := entry.Info()
				if err != nil {
					return err
				}
				child := fileInfo{Name: entry.Name(), Path: path.Join(item.Path, entry.Name()), Size: info.Size(), Directory: info.IsDir(), Unsupported: !info.IsDir() && !info.Mode().IsRegular(), identity: info}
				if err := visit(child); err != nil {
					return err
				}
			}
		} else {
			request, cancel := context.WithTimeout(ctx, 12*time.Second)
			children, err := task.client.files(request, task.environment, path.Join(task.remote, item.Path))
			cancel()
			if err != nil {
				return err
			}
			for _, child := range children {
				if child.Path != path.Join(task.remote, item.Path, child.Name) || !portable(child.Name) || strings.Contains(child.Name, "/") {
					return errors.New("服务器目录返回无效路径")
				}
				child.Path = path.Join(item.Path, child.Name)
				if err := visit(child); err != nil {
					return err
				}
			}
		}
		return nil
	}
	items := task.selection
	if len(items) == 0 {
		items = []fileInfo{task.entry}
	}
	for _, item := range items {
		if err := visit(item); err != nil {
			return nil, err
		}
	}
	return plan, nil
}

type transferReader struct {
	reader io.Reader
	count  func(int)
}

func (r transferReader) Read(p []byte) (int, error) {
	n, err := r.reader.Read(p)
	if n != 0 {
		r.count(n)
	}
	return n, err
}

func receiveFile(root *os.Root, name string, size int64, reader io.Reader) error {
	temporary := filepath.Join(filepath.Dir(name), ".codex-transfer-"+rand.Text())
	file, err := root.OpenFile(temporary, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(temporary)
	written, err := io.Copy(file, io.LimitReader(reader, size+1))
	if err == nil && written != size {
		err = errors.New("下载大小与目录清单不一致")
	}
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return root.Link(temporary, name)
}

func (task transferTask) run(ctx context.Context, update func(transferProgress)) (transferError error) {
	root, err := os.OpenRoot(task.local)
	if err != nil {
		return err
	}
	defer root.Close()
	if task.localIdentity != nil {
		directory, err := root.Stat(".")
		if err != nil || !os.SameFile(directory, task.localIdentity) {
			return errors.New("本地目录已变化，传输未开始")
		}
	}
	plan, err := task.plan(ctx, root)
	if err != nil {
		return err
	}
	progress := transferProgress{}
	for _, item := range plan {
		if item.Directory {
			progress.totalDirectories++
		} else {
			progress.totalFiles++
			progress.totalBytes += item.Size
		}
	}
	update(progress)
	billing := ""
	if progress.totalFiles > 0 {
		var token [16]byte
		if _, err := rand.Read(token[:]); err != nil {
			return err
		}
		raw := hex.EncodeToString(token[:])
		billing = raw[:8] + "-" + raw[8:12] + "-" + raw[12:16] + "-" + raw[16:20] + "-" + raw[20:]
		direction := "down"
		if task.upload {
			direction = "up"
		}
		err := task.client.fileAction(ctx, task.environment, "/api/transfers", map[string]any{"id": billing, "direction": direction, "expected": progress.totalFiles})
		if err != nil {
			var response *webResponseError
			if !errors.As(err, &response) || response.code != 404 {
				return err
			}
			billing = ""
		}
	}
	if billing != "" {
		defer func() {
			if transferError != nil {
				finish, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				_ = task.client.fileAction(finish, task.environment, "/api/transfers/"+billing+"/end", nil)
			}
		}()
	}
	var last time.Time
	for _, item := range plan {
		if err := task.gate.wait(ctx); err != nil {
			return err
		}
		local, remote := filepath.FromSlash(item.Path), path.Join(task.remote, item.Path)
		if item.Directory {
			if task.upload {
				err = task.client.fileAction(ctx, task.environment, "/api/files/folder", map[string]string{"path": remote})
			} else {
				err = root.Mkdir(local, 0700)
			}
			if err != nil {
				return fmt.Errorf("创建 %s：%w", item.Path, err)
			}
			progress.directories++
			update(progress)
			continue
		}
		loaded := int64(0)
		reader := func(input io.Reader) io.Reader {
			return transferReader{reader: input, count: func(n int) {
				loaded += int64(n)
				if time.Since(last) < 100*time.Millisecond {
					return
				}
				last = time.Now()
				current := progress
				current.bytes += min(loaded, item.Size)
				update(current)
			}}
		}
		if task.upload {
			var info fs.FileInfo
			info, err = root.Lstat(local)
			if err == nil && (!info.Mode().IsRegular() || info.Size() != item.Size || (item.identity != nil && (!os.SameFile(info, item.identity) || info.ModTime() != item.identity.ModTime()))) {
				err = errors.New("本地文件已变化")
			}
			if err == nil {
				var file *os.File
				file, err = root.Open(local)
				if err == nil {
					err = task.client.uploadFile(ctx, task.environment, remote, item.Size, reader(file), billing)
					file.Close()
				}
			}
		} else {
			var body io.ReadCloser
			body, err = task.client.downloadFile(ctx, task.environment, remote, item.Version, billing)
			if err == nil {
				err = receiveFile(root, local, item.Size, reader(body))
				body.Close()
			}
		}
		if err != nil {
			return fmt.Errorf("传输 %s：%w", item.Path, err)
		}
		progress.files++
		progress.bytes += item.Size
		update(progress)
	}
	return nil
}
