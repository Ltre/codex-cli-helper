package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type artifactMove struct {
	To, Location, Base string
	Archive            bool
}

func validArtifactHex(value string, length int) bool {
	return len(value) == length && strings.IndexFunc(value, func(c rune) bool {
		return !(c >= 'a' && c <= 'f' || c >= '0' && c <= '9')
	}) == -1
}

func validArtifactEnvironment(id string) bool { return validArtifactHex(id, 32) }
func validArtifactID(id string) bool          { return validArtifactHex(id, 64) }

func artifactComponent(value string) bool {
	if !portable(value) || strings.Contains(value, "/") {
		return false
	}
	stem, _, _ := strings.Cut(strings.ToUpper(value), ".")
	stem = strings.TrimRight(stem, " ")
	switch stem {
	case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
		return false
	}
	for _, prefix := range []string{"COM", "LPT"} {
		if number, ok := strings.CutPrefix(stem, prefix); ok && len([]rune(number)) == 1 && strings.Contains("123456789¹²³", number) {
			return false
		}
	}
	return true
}

func artifactRelative(value string) bool {
	if !fs.ValidPath(value) || value == "." {
		return false
	}
	for component := range strings.SplitSeq(value, "/") {
		if !artifactComponent(component) {
			return false
		}
	}
	return true
}

func artifactLabel(value, fallback string) string {
	var result strings.Builder
	for _, c := range value {
		if c < 32 || c == 127 || strings.ContainsRune("\\/:*?\"<>|", c) {
			continue
		}
		if result.Len()+len(string(c)) > 190 {
			break
		}
		result.WriteRune(c)
	}
	name := strings.TrimRight(result.String(), ". ")
	if name == "" {
		return fallback
	}
	if !artifactComponent(name) {
		return "_" + name
	}
	return name
}

var artifactTimezone = time.FixedZone("Asia/Singapore", 8*60*60)

func artifactLocation(job *artifactJob, remote artifactSession) (string, error) {
	created, err := time.Parse(time.RFC3339Nano, remote.Created)
	if err != nil || !validArtifactEnvironment(job.environment.ID) {
		return "", errors.New("无法核对会话创建时间或运行环境")
	}
	name := created.In(artifactTimezone).Format("20060102_150405") + "-" + artifactLabel(remote.Title, "未命名会话")
	return artifactLabel(job.client.account.Username, "Web账号") + "/" + job.environment.ID[:7] + "/" + name, nil
}

func openArtifactRoot(directory string) (*os.Root, error) {
	if !filepath.IsAbs(directory) {
		return nil, errors.New("接收目录必须是绝对路径")
	}
	resolved, err := filepath.EvalSymlinks(directory)
	if err != nil {
		return nil, err
	}
	if !strings.EqualFold(resolved, directory) {
		return nil, errors.New("接收目录路径已改变，请重新选择")
	}
	return os.OpenRoot(directory)
}

// Check each component before using it so links inside the receiving directory
// cannot redirect one account or session into another.
func artifactDirectory(root *os.Root, name string, create bool) error {
	if name == "." {
		return nil
	}
	if !artifactRelative(name) {
		return errors.New("本地目录路径无效")
	}
	current := ""
	for component := range strings.SplitSeq(name, "/") {
		current = filepath.Join(current, component)
		info, err := root.Lstat(current)
		if create && errors.Is(err, os.ErrNotExist) {
			if err = root.Mkdir(current, 0700); err != nil && !errors.Is(err, os.ErrExist) {
				return err
			}
			info, err = root.Lstat(current)
		}
		if err != nil {
			return err
		}
		if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%s 不是普通本地目录", current)
		}
	}
	return nil
}

func artifactRecordKey(job *artifactJob) string { return strings.ToLower(job.root) + "\x00" + job.key }

func (s *artifactSync) current(ctx context.Context, job *artifactJob) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.jobs[job.key] != job {
		return context.Canceled
	}
	return nil
}

// Keep the move recorded until its destination and the new mapping have been saved.
// A restart between the rename and the second save resumes the same move.
func (s *artifactSync) finishArtifactMove(root *os.Root, record *savedArtifactSession) error {
	move := record.Move
	from, to := filepath.FromSlash(record.Location), filepath.FromSlash(move.To)
	fromInfo, fromErr := root.Lstat(from)
	toInfo, toErr := root.Lstat(to)
	switch {
	case fromErr == nil && (!fromInfo.IsDir() || fromInfo.Mode()&os.ModeSymlink != 0):
		return errors.New("原产物位置不是普通目录")
	case fromErr != nil && !errors.Is(fromErr, os.ErrNotExist):
		return fromErr
	case toErr != nil && !errors.Is(toErr, os.ErrNotExist):
		return toErr
	case fromErr == nil && toErr == nil && !os.SameFile(fromInfo, toInfo):
		return errors.New("本地产物目标目录已存在")
	case fromErr == nil:
		if err := root.Rename(from, to); err != nil {
			return err
		}
	case toErr == nil && (!toInfo.IsDir() || toInfo.Mode()&os.ModeSymlink != 0):
		return errors.New("本地产物目标位置不是普通目录")
	}
	previous := *record
	record.Base, record.Location, record.Move = move.Base, move.Location, nil
	if move.Archive {
		record.Entries = make(map[string]savedArtifact)
	}
	if err := s.save(); err != nil {
		*record = previous
		return err
	}
	return nil
}

func artifactArchive(root *os.Root, location string, now time.Time) (string, error) {
	parent, name := artifactParent(location), filepath.Base(location)
	label := name[strings.Index(name, "-")+1:]
	stamp := now.In(artifactTimezone).Format("20060102-150405")
	folder, err := root.Open(filepath.FromSlash(parent))
	if err != nil {
		return "", err
	}
	defer folder.Close()
	entries, err := folder.Readdirnames(-1)
	if err != nil {
		return "", err
	}
	var highest int
	for _, name := range entries {
		if tail, ok := strings.CutPrefix(name, "【旧版-"); ok {
			number, _, _ := strings.Cut(tail, "】")
			if n, err := strconv.Atoi(number); err == nil && n > highest {
				highest = n
			}
		}
	}
	return fmt.Sprintf("%s/【旧版-%d】%s-%s", parent, highest+1, stamp, label), nil
}

func artifactParent(value string) string {
	if split := strings.LastIndexByte(value, '/'); split >= 0 {
		return value[:split]
	}
	return "."
}

func (s *artifactSync) prepareArtifactLocation(ctx context.Context, root *os.Root, job *artifactJob, remote artifactSession) (*savedArtifactSession, error) {
	location, err := artifactLocation(job, remote)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.current(ctx, job); err != nil {
		return nil, err
	}
	key, owner := artifactRecordKey(job), job.client.key().scope()
	parent := artifactParent(location)
	account := artifactParent(parent)
	for otherKey, other := range s.state.Sessions {
		if otherKey == key || !strings.HasPrefix(otherKey, strings.ToLower(job.root)+"\x00") {
			continue
		}
		othParent := artifactParent(other.Location)
		if strings.EqualFold(account, artifactParent(othParent)) && other.Owner != owner ||
			strings.EqualFold(parent, othParent) && other.Environment != job.environment.ID || strings.EqualFold(location, other.Location) ||
			other.Move != nil && strings.EqualFold(location, other.Move.Location) {
			return nil, errors.New("产物目录名称与其他账号、运行环境或会话冲突")
		}
	}
	if err := artifactDirectory(root, parent, true); err != nil {
		return nil, err
	}
	record := s.state.Sessions[key]
	if record == nil {
		record = &savedArtifactSession{Owner: owner, Environment: job.environment.ID, Base: remote.Directory, Location: location,
			Entries: make(map[string]savedArtifact), Temporary: make(map[string]bool)}
		s.state.Sessions[key] = record
		if err := s.save(); err != nil {
			delete(s.state.Sessions, key)
			return nil, err
		}
	}
	if !artifactRelative(record.Location) || !strings.EqualFold(artifactParent(record.Location), parent) {
		return nil, errors.New("本地产物映射与账号或运行环境不符")
	}
	for temporary := range record.Temporary {
		if err := clearArtifactTemporary(root, record, temporary); err != nil {
			return nil, fmt.Errorf("无法清理未完成的产物：%w", err)
		}
	}
	if record.Move != nil {
		if err := s.finishArtifactMove(root, record); err != nil {
			return nil, err
		}
	}
	if record.Base != remote.Directory || record.Location != location {
		move := &artifactMove{Base: remote.Directory, Location: location, To: location, Archive: record.Base != remote.Directory}
		if move.Archive {
			move.To, err = artifactArchive(root, record.Location, time.Now())
			if err != nil {
				return nil, err
			}
		}
		record.Move = move
		if err := s.save(); err != nil {
			record.Move = nil
			return nil, err
		}
		if err := s.finishArtifactMove(root, record); err != nil {
			return nil, fmt.Errorf("无法移动原产物目录：%w", err)
		}
	}
	if err := artifactDirectory(root, location, true); err != nil {
		return nil, err
	}
	if job.view.Location != filepath.Join(job.root, filepath.FromSlash(location)) {
		job.view.Location = filepath.Join(job.root, filepath.FromSlash(location))
		job.view.Entries = nil
		s.revision++
	}
	return record, nil
}

func clearArtifactTemporary(root *os.Root, record *savedArtifactSession, temporary string) error {
	if !strings.HasPrefix(temporary, record.Location+"/") || !strings.HasPrefix(filepath.Base(temporary), ".codex-transfer-") {
		return errors.New("临时产物路径无效")
	}
	err := artifactDirectory(root, artifactParent(temporary), false)
	if err == nil {
		err = root.Remove(filepath.FromSlash(temporary))
	}
	if err == nil || errors.Is(err, os.ErrNotExist) {
		delete(record.Temporary, temporary)
		return nil
	}
	return err
}
