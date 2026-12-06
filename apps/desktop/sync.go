package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const maxFileSize = 100 << 20
const maxFiles = 3000

type mount struct {
	Origin, Environment, Local, Name, Folder, RemotePath string
	Account                                              int
	Synced                                               map[string]string
}

type syncRow struct {
	Path, State, Problem string
	Percent              int
	Directory            bool
}

type directoryTransport interface {
	manifest(context.Context, string, string) ([]fileInfo, string, error)
	mkdir(context.Context, string, string) error
	upload(context.Context, string, string, string, fileInfo, io.Reader) error
	download(context.Context, string, string) (io.ReadCloser, error)
}

func portable(relative string) bool {
	if !fs.ValidPath(relative) || relative == "." || len(relative) > 2048 || strings.Count(relative, "/") >= 24 {
		return false
	}
	for component := range strings.SplitSeq(relative, "/") {
		if !filepath.IsLocal(component) || len(component) > 255 || strings.ContainsAny(component, "\\:*?\"<>|") ||
			strings.HasPrefix(component, ".codex-transfer-") || strings.HasSuffix(component, ".") || strings.HasSuffix(component, " ") {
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

func fingerprintLocal(root *os.Root, name string) (fileInfo, error) {
	info, err := root.Lstat(name)
	if err != nil {
		return fileInfo{}, err
	}
	if !info.Mode().IsRegular() || info.Size() > maxFileSize {
		return fileInfo{}, errors.New("仅同步不超过 100 MiB 的普通文件")
	}
	f, err := root.Open(name)
	if err != nil {
		return fileInfo{}, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, maxFileSize+1))
	if err != nil {
		return fileInfo{}, err
	}
	if n != info.Size() {
		return fileInfo{}, errors.New("文件大小已变化，请重新同步")
	}
	return fileInfo{Size: n, SHA256: hex.EncodeToString(h.Sum(nil))}, nil
}

func scanLocal(ctx context.Context, root *os.Root) (map[string]fileInfo, error) {
	local := make(map[string]fileInfo)
	err := fs.WalkDir(root.FS(), ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil || name == "." {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if entry.Type()&os.ModeSymlink != 0 || strings.HasPrefix(path.Base(name), ".codex-transfer-") {
			return nil
		}
		if !portable(name) || len(local) >= maxFiles {
			return fmt.Errorf("目录名称或文件数量超出范围：%s", name)
		}
		if entry.IsDir() {
			local[name] = fileInfo{Path: name, Directory: true}
		} else if entry.Type().IsRegular() {
			file, err := fingerprintLocal(root, name)
			if err != nil {
				return fmt.Errorf("%s：%w", name, err)
			}
			file.Path = name
			local[name] = file
		}
		return nil
	})
	return local, err
}

type progressReader struct {
	input     io.Reader
	done      int64
	total     int64
	last      time.Time
	onPercent func(int)
}

func (r *progressReader) Read(p []byte) (int, error) {
	n, err := r.input.Read(p)
	r.done += int64(n)
	if r.total > 0 && (time.Since(r.last) >= 100*time.Millisecond || r.done >= r.total) {
		r.onPercent(min(99, int(r.done*100/r.total)))
		r.last = time.Now()
	}
	return n, err
}

func receive(root *os.Root, name string, file fileInfo, previous string, input io.Reader) error {
	tmp := path.Join(path.Dir(name), ".codex-transfer-"+rand.Text())
	f, err := root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(tmp)
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(input, maxFileSize+1))
	closeErr := f.Close()
	if err != nil || closeErr != nil {
		return errors.Join(err, closeErr)
	}
	if n != file.Size || hex.EncodeToString(h.Sum(nil)) != file.SHA256 {
		return errors.New("下载校验失败，本地文件已保留")
	}
	current, err := fingerprintLocal(root, name)
	if previous == "missing" {
		if !errors.Is(err, fs.ErrNotExist) {
			return errors.New("下载期间本地出现同名文件，已保留")
		}
		// A hard link creates the destination only when it is still missing.
		return root.Link(tmp, name)
	}
	if err != nil || current.SHA256 != previous {
		return errors.New("下载期间本地文件已变化，已保留")
	}
	return root.Rename(tmp, name)
}

func synchronize(ctx context.Context, remote directoryTransport, m mount, update func(syncRow)) (mount, error) {
	root, err := os.OpenRoot(m.Local)
	if err != nil {
		return m, err
	}
	defer root.Close()
	local, err := scanLocal(ctx, root)
	if err != nil {
		return m, err
	}
	rows, remotePath, err := remote.manifest(ctx, m.Environment, m.Folder)
	if err != nil {
		return m, err
	}
	if len(rows) > maxFiles {
		return m, errors.New("云端目录超过可同步的项目数量")
	}
	m.RemotePath = remotePath
	cloud := make(map[string]fileInfo, len(rows))
	keys := make(map[string]struct{})
	caseNames := make(map[string]string)
	for name := range local {
		keys[name] = struct{}{}
		caseNames[strings.ToLower(name)] = name
	}
	for _, file := range rows {
		if !portable(file.Path) || file.Size < 0 || file.Size > maxFileSize {
			return m, errors.New("云端返回了不支持的文件路径或大小")
		}
		key := strings.ToLower(file.Path)
		if other := caseNames[key]; other != "" && other != file.Path {
			return m, fmt.Errorf("存在只差大小写的路径：%s", file.Path)
		}
		caseNames[key] = file.Path
		cloud[file.Path], keys[file.Path] = file, struct{}{}
	}
	if err := remote.mkdir(ctx, m.Environment, m.Folder); err != nil {
		return m, err
	}
	ordered := make([]string, 0, len(keys))
	for key := range keys {
		ordered = append(ordered, key)
	}
	slices.Sort(ordered)
	if m.Synced == nil {
		m.Synced = make(map[string]string)
	}
	for _, name := range ordered {
		if err := ctx.Err(); err != nil {
			return m, err
		}
		left, haveLeft := local[name]
		right, haveRight := cloud[name]
		cloudName := path.Join(m.Folder, name)
		var operationError error
		emit := func(state string, value int) {
			update(syncRow{Path: name, State: state, Percent: value, Directory: left.Directory || right.Directory})
		}
		previous := m.Synced[name]
		switch {
		case haveLeft && haveRight && (left.Directory != right.Directory):
			operationError = errors.New("同一路径的一端是文件，另一端是目录")
		case left.Directory || right.Directory:
			if !haveRight {
				operationError = remote.mkdir(ctx, m.Environment, cloudName)
			} else if !haveLeft {
				operationError = root.MkdirAll(name, 0700)
			}
		case haveLeft && haveRight && left.SHA256 == right.SHA256:
			m.Synced[name] = left.SHA256
		case previous != "" && (!haveLeft || !haveRight):
			operationError = errors.New("一端已删除，另一端文件已保留")
		case haveLeft && (!haveRight || right.SHA256 == previous):
			expect := "missing"
			if haveRight {
				expect = right.SHA256
			}
			emit("上传中", 0)
			f, err := root.Open(name)
			operationError = err
			if err == nil {
				operationError = remote.upload(ctx, m.Environment, cloudName, expect, left, &progressReader{input: f, total: left.Size, onPercent: func(n int) { emit("上传中", n) }})
				f.Close()
			}
			if operationError == nil {
				m.Synced[name] = left.SHA256
			}
		case haveRight && (!haveLeft || left.SHA256 == previous):
			expect := "missing"
			if haveLeft {
				expect = left.SHA256
			}
			emit("下载中", 0)
			reader, err := remote.download(ctx, m.Environment, cloudName)
			operationError = err
			if err == nil {
				operationError = receive(root, name, right, expect, &progressReader{input: reader, total: right.Size, onPercent: func(n int) { emit("下载中", n) }})
				reader.Close()
			}
			if operationError == nil {
				m.Synced[name] = right.SHA256
			}
		default:
			operationError = errors.New("本地和云端都已更改，请核对两份文件")
		}
		if operationError != nil {
			update(syncRow{Path: name, State: "待处理", Problem: operationError.Error(), Directory: left.Directory || right.Directory})
		} else {
			emit("已同步", 100)
		}
	}
	return m, nil
}
