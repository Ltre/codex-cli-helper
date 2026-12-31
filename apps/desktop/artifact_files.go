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
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	artifactPending = "未下载"
	artifactWriting = "等待文件稳定"
	artifactActive  = "下载中"
	artifactReady   = "已下载"
	artifactRetry   = "等待重试"
	artifactInvalid = "无法同步"
	artifactDeleted = "服务器文件已删除"
)

func (s *artifactSync) reconcile(ctx context.Context, job *artifactJob, current artifactSession, priority string, audit bool) (bool, error) {
	listing, cancel := context.WithTimeout(ctx, 2*time.Minute)
	manifest, err := job.manifest(listing, current.ID)
	cancel()
	if err != nil {
		return true, err
	}
	if manifest.ID != current.ID || manifest.Directory != current.Directory || manifest.Title != current.Title {
		return true, errors.New("会话产物目录已变化，等待重新核对")
	}
	root, err := openArtifactRoot(job.root)
	if err != nil {
		return true, fmt.Errorf("无法打开产物接收目录：%w", err)
	}
	defer root.Close()
	record, err := s.prepareArtifactLocation(ctx, root, job, manifest.artifactSession)
	if err != nil {
		return true, err
	}
	s.mu.Lock()
	previous := maps.Clone(record.Entries)
	s.mu.Unlock()
	rows, desired := artifactRows(manifest.Entries)
	byName, reusable := make(map[string]string, len(previous)), make(map[string][]string)
	var obsolete []string
	for name, entry := range previous {
		folded := strings.ToLower(name)
		byName[folded] = name
		if _, exists := desired[folded]; !exists {
			obsolete = append(obsolete, name)
			if !entry.Directory {
				reusable[entry.SHA256] = append(reusable[entry.SHA256], name)
			}
		}
	}
	slices.SortFunc(obsolete, func(a, b string) int { return strings.Count(b, "/") - strings.Count(a, "/") })
	set := func(index int, state, detail string) {
		s.mu.Lock()
		defer s.mu.Unlock()
		rows[index].State, rows[index].Detail = state, detail
		if s.current(ctx, job) == nil && len(job.view.Entries) == len(rows) && job.view.Entries[index] != rows[index] {
			job.view.Entries[index] = rows[index]
			s.revision++
		}
	}
	s.mu.Lock()
	if err := s.current(ctx, job); err != nil {
		s.mu.Unlock()
		return false, err
	}
	// Keep successful rows in place while verifying the new manifest.
	known := make(map[string]artifactRow, len(job.view.Entries))
	for _, row := range job.view.Entries {
		known[row.Path] = row
	}
	for i, row := range rows {
		if old, ok := known[row.Path]; ok && row.artifactNode == old.artifactNode && row.State == artifactPending {
			rows[i].State, rows[i].Detail = old.State, old.Detail
		}
	}
	if !slices.Equal(job.view.Entries, rows) {
		job.view.Entries = slices.Clone(rows)
		s.revision++
	}
	s.mu.Unlock()

	// Resolve type changes before creating children. Only previously managed paths may be removed.
	for _, row := range rows {
		if row.State == artifactInvalid || row.Writing {
			continue
		}
		if old := byName[strings.ToLower(row.Path)]; old != "" && previous[old].Directory != row.Directory {
			for _, name := range obsolete {
				if strings.HasPrefix(name, old+"/") {
					_ = s.removeArtifact(ctx, root, job, record, name)
				}
			}
			_ = s.removeArtifact(ctx, root, job, record, old)
		}
	}
	var files []int
	for index, row := range rows {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		if row.State == artifactInvalid || row.Writing {
			continue
		}
		local := record.Location + "/" + row.Path
		priorName := byName[strings.ToLower(row.Path)]
		if row.Directory {
			err := s.manageArtifact(ctx, job, func() error {
				if priorName != "" && priorName != row.Path && previous[priorName].Directory {
					if err := renameArtifact(root, record.Location+"/"+priorName, local); err != nil && !errors.Is(err, os.ErrNotExist) {
						return err
					}
					delete(record.Entries, priorName)
				}
				if err := artifactDirectory(root, local, true); err != nil {
					return err
				}
				record.Entries[row.Path] = savedArtifact{Directory: true, Identity: row.Identity}
				return nil
			})
			if err != nil {
				set(index, artifactRetry, err.Error())
			} else {
				set(index, artifactReady, "")
			}
			continue
		}
		if priorName != "" && priorName != row.Path && !previous[priorName].Directory {
			if err := s.reuseArtifact(ctx, root, job, record, priorName, row.artifactNode); err == nil {
				set(index, artifactReady, "")
				continue
			}
		}
		reused := false
		for _, old := range reusable[row.SHA256] {
			if err := s.reuseArtifact(ctx, root, job, record, old, row.artifactNode); err == nil {
				set(index, artifactReady, "")
				reused = true
				break
			}
		}
		if !reused {
			files = append(files, index)
		}
	}
	if priority != "" {
		priorityOf := func(index int) bool {
			return rows[index].Path == priority || strings.HasPrefix(rows[index].Path, priority+"/")
		}
		slices.SortStableFunc(files, func(a, b int) int {
			if priorityOf(a) == priorityOf(b) {
				return 0
			}
			if priorityOf(a) {
				return -1
			}
			return 1
		})
	}
	queue := make(chan int)
	var receivers sync.WaitGroup
	for range min(cap(s.downloads), len(files)) {
		receivers.Go(func() {
			for index := range queue {
				entry := rows[index].artifactNode
				local := record.Location + "/" + entry.Path
				prior := previous[entry.Path]
				info, err := localArtifact(ctx, root, local, entry, prior, audit)
				if err == nil && info == nil {
					set(index, artifactPending, "")
					err = s.downloadArtifact(ctx, root, job, record, current.ID, entry, func() { set(index, artifactActive, "") })
				} else if err == nil {
					err = s.manageArtifact(ctx, job, func() error {
						record.Entries[entry.Path] = artifactSaved(entry, info)
						return nil
					})
				}
				if err != nil {
					set(index, artifactRetry, err.Error())
				} else {
					set(index, artifactReady, "")
				}
			}
		})
	}
enqueue:
	for _, index := range files {
		select {
		case queue <- index:
		case <-ctx.Done():
			break enqueue
		}
	}
	close(queue)
	receivers.Wait()
	retry := slices.ContainsFunc(rows, func(row artifactRow) bool { return row.State == artifactWriting || row.State == artifactRetry })
	for _, name := range obsolete {
		if err := s.removeArtifact(ctx, root, job, record, name); err != nil {
			rows = append(rows, artifactRow{artifactNode: artifactNode{Path: name, Directory: previous[name].Directory}, State: artifactDeleted, Detail: err.Error()})
			retry = true
		}
	}
	return retry, s.manageArtifact(ctx, job, func() error {
		if !slices.Equal(job.view.Entries, rows) {
			job.view.Entries = rows
			s.revision++
		}
		return s.save()
	})
}

func artifactRows(entries []artifactNode) ([]artifactRow, map[string]int) {
	rows := make([]artifactRow, len(entries))
	desired, conflicts := make(map[string]int, len(entries)), make(map[string]bool)
	for i, entry := range entries {
		key := strings.ToLower(entry.Path)
		if _, exists := desired[key]; exists {
			conflicts[key] = true
		}
		desired[key] = i
		rows[i] = artifactRow{artifactNode: entry, State: artifactPending}
	}
	for i, entry := range entries {
		invalid := entry.Error
		if !artifactRelative(entry.Path) {
			invalid = "路径不能在 Windows 接收目录中创建"
		}
		for name := entry.Path; name != "."; name = artifactParent(name) {
			if conflicts[strings.ToLower(name)] {
				invalid = "服务器文件名在 Windows 上冲突"
				break
			}
		}
		if !entry.Directory && !entry.Writing && invalid == "" && (!validArtifactHex(entry.SHA256, 64) || !validArtifactHex(entry.Version, 64) || entry.Size < 0 || entry.Size == int64(1<<63-1)) {
			invalid = "服务器未提供有效的文件版本或摘要"
		}
		if invalid != "" {
			rows[i].State, rows[i].Detail = artifactInvalid, invalid
		} else if entry.Writing {
			rows[i].State = artifactWriting
		}
	}
	slices.SortStableFunc(rows, func(a, b artifactRow) int { return strings.Count(a.Path, "/") - strings.Count(b.Path, "/") })
	return rows, desired
}

func (job *artifactJob) manifest(ctx context.Context, id string) (artifactManifest, error) {
	var manifest artifactManifest
	res, err := job.client.request(ctx, http.MethodGet, "/api/session-artifacts/"+id+"/manifest", url.Values{"environment": {job.environment.ID}}, nil, "", 0)
	if err != nil {
		return manifest, err
	}
	defer res.Body.Close()
	err = json.NewDecoder(res.Body).Decode(&manifest)
	return manifest, err
}

func (s *artifactSync) manageArtifact(ctx context.Context, job *artifactJob, apply func() error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.current(ctx, job); err != nil {
		return err
	}
	return apply()
}

func artifactSaved(entry artifactNode, info os.FileInfo) savedArtifact {
	return savedArtifact{Version: entry.Version, Identity: entry.Identity, SHA256: entry.SHA256, Size: entry.Size, LocalModified: info.ModTime().UnixNano()}
}

func localArtifact(ctx context.Context, root *os.Root, name string, entry artifactNode, prior savedArtifact, audit bool) (os.FileInfo, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := artifactDirectory(root, artifactParent(name), false); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	path := filepath.FromSlash(name)
	info, err := root.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("本地产物位置不是普通文件")
	}
	if info.Size() != entry.Size {
		return nil, nil
	}
	if !audit && prior.SHA256 == entry.SHA256 && prior.Size == entry.Size && prior.LocalModified == info.ModTime().UnixNano() {
		return info, nil
	}
	file, err := root.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !os.SameFile(info, opened) {
		return nil, errors.New("本地文件正在变化")
	}
	hash := sha256.New()
	written, err := io.Copy(hash, io.LimitReader(file, entry.Size+1))
	if err != nil {
		return nil, err
	}
	after, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if written == entry.Size && opened.ModTime() == after.ModTime() && hex.EncodeToString(hash.Sum(nil)) == entry.SHA256 {
		return after, nil
	}
	return nil, nil
}

func renameArtifact(root *os.Root, source, target string) error {
	if err := artifactDirectory(root, artifactParent(source), false); err != nil {
		return err
	}
	if err := artifactDirectory(root, artifactParent(target), false); err != nil {
		return err
	}
	from, err := root.Lstat(filepath.FromSlash(source))
	if err != nil {
		return err
	}
	if !from.IsDir() && !from.Mode().IsRegular() || from.Mode()&os.ModeSymlink != 0 {
		return errors.New("本地产物不是普通文件或目录")
	}
	to, err := root.Lstat(filepath.FromSlash(target))
	if err == nil && !os.SameFile(from, to) {
		return errors.New("本地产物目标位置已存在")
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err == nil && !strings.EqualFold(source, target) {
		return errors.New("本地产物目标位置已存在")
	}
	return root.Rename(filepath.FromSlash(source), filepath.FromSlash(target))
}

func (s *artifactSync) reuseArtifact(ctx context.Context, root *os.Root, job *artifactJob, record *savedArtifactSession, old string, entry artifactNode) error {
	from, to := record.Location+"/"+old, record.Location+"/"+entry.Path
	info, err := localArtifact(ctx, root, from, entry, savedArtifact{}, true)
	if err != nil || info == nil {
		return errors.New("原产物与服务器文件不一致")
	}
	return s.manageArtifact(ctx, job, func() error {
		if _, owned := record.Entries[old]; !owned {
			return errors.New("原产物已移走")
		}
		if err := renameArtifact(root, from, to); err != nil {
			return err
		}
		delete(record.Entries, old)
		record.Entries[entry.Path] = artifactSaved(entry, info)
		return nil
	})
}

func (s *artifactSync) removeArtifact(ctx context.Context, root *os.Root, job *artifactJob, record *savedArtifactSession, name string) error {
	return s.manageArtifact(ctx, job, func() error {
		entry, owned := record.Entries[name]
		if !owned {
			return nil
		}
		local := record.Location + "/" + name
		if !artifactRelative(local) {
			return errors.New("本地产物路径无效")
		}
		err := artifactDirectory(root, artifactParent(local), false)
		if err == nil {
			local = filepath.FromSlash(local)
			var info os.FileInfo
			info, err = root.Lstat(local)
			if err == nil && info.Mode()&os.ModeSymlink == 0 && (entry.Directory && info.IsDir() || !entry.Directory && info.Mode().IsRegular()) {
				if entry.Directory {
					directory, err := root.Open(local)
					if err != nil {
						return err
					}
					children, readErr := directory.Readdirnames(1)
					_ = directory.Close()
					if readErr != nil && readErr != io.EOF {
						return readErr
					}
					if len(children) > 0 {
						return errors.New("本地目录仍有内容，已保留")
					}
				}
				err = root.Remove(local)
			}
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		delete(record.Entries, name)
		return nil
	})
}

func (s *artifactSync) downloadArtifact(ctx context.Context, root *os.Root, job *artifactJob, record *savedArtifactSession, id string, entry artifactNode, started func()) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case s.downloads <- struct{}{}:
	}
	defer func() { <-s.downloads }()
	started()
	local := record.Location + "/" + entry.Path
	parent := artifactParent(local)
	if err := artifactDirectory(root, parent, false); err != nil {
		return err
	}
	partial := parent + "/.codex-transfer-" + rand.Text()
	if err := s.manageArtifact(ctx, job, func() error {
		record.Temporary[partial] = true
		return s.save()
	}); err != nil {
		return err
	}
	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if record.Temporary[partial] && clearArtifactTemporary(root, record, partial) == nil {
			_ = s.save()
		}
	}()
	request, cancel := context.WithTimeout(ctx, 30*time.Minute)
	defer cancel()
	query := url.Values{"environment": {job.environment.ID}, "directory": {record.Base}, "path": {entry.Path}, "expected": {entry.Version}}
	route := "/api/session-artifacts/" + id + "/file"
	res, err := job.client.request(request, http.MethodGet, route, query, nil, "", 0)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	var file *os.File
	err = s.manageArtifact(ctx, job, func() error {
		var openErr error
		file, openErr = root.OpenFile(filepath.FromSlash(partial), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		return openErr
	})
	if err != nil {
		return err
	}
	hash := sha256.New()
	written, streamErr := io.Copy(io.MultiWriter(file, hash), io.LimitReader(res.Body, entry.Size+1))
	if streamErr == nil && (written != entry.Size || hex.EncodeToString(hash.Sum(nil)) != entry.SHA256) {
		streamErr = errors.New("下载的产物大小或 SHA-256 与服务器清单不符")
	}
	if streamErr == nil {
		streamErr = file.Sync()
	}
	if err := errors.Join(streamErr, file.Close()); err != nil {
		return err
	}
	query.Set("verify", "1")
	verify, stop := context.WithTimeout(ctx, 15*time.Second)
	verified, err := job.client.request(verify, http.MethodGet, route, query, nil, "", 0)
	if err != nil {
		stop()
		return err
	}
	_ = verified.Body.Close()
	stop()
	return s.manageArtifact(ctx, job, func() error {
		if err := artifactDirectory(root, parent, false); err != nil {
			return err
		}
		partialName, localName := filepath.FromSlash(partial), filepath.FromSlash(local)
		info, err := root.Lstat(partialName)
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() || info.Size() != entry.Size {
			return errors.New("临时产物已变化")
		}
		target, err := root.Lstat(localName)
		if err == nil && !target.Mode().IsRegular() {
			return errors.New("本地产物位置不是普通文件")
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if err := root.Rename(partialName, localName); err != nil {
			return err
		}
		delete(record.Temporary, partial)
		record.Entries[entry.Path] = artifactSaved(entry, info)
		return s.save()
	})
}
