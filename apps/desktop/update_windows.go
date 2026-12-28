//go:build windows

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var replacedDesktopName = regexp.MustCompile(`(?i)^CodexCH\.exe~RF[0-9a-f]+\.TMP$`)

func inheritedProcess(rights uint32) (windows.Handle, error) {
	self := windows.CurrentProcess()
	var handle windows.Handle
	err := windows.DuplicateHandle(self, self, self, &handle, rights, true, 0)
	return handle, err
}

func updateCommand(exe, address string, handles ...windows.Handle) *exec.Cmd {
	cmd := exec.Command(exe)
	if address != "" {
		cmd.Args = append(cmd.Args, "-url="+address)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NEW_PROCESS_GROUP, HideWindow: true}
	for _, handle := range handles {
		cmd.SysProcAttr.AdditionalInheritedHandles = append(cmd.SysProcAttr.AdditionalInheritedHandles, syscall.Handle(handle))
	}
	return cmd
}

func launchDesktopUpdate(stage, address string) error {
	image, err := processImage(windows.CurrentProcess())
	if err != nil {
		return fmt.Errorf("读取当前客户端映像：%w", err)
	}
	helper := filepath.Join(stage, updateHelper)
	if err := copyDesktopFile(image, helper); err != nil {
		return fmt.Errorf("准备更新进程：%w", err)
	}
	defer os.Remove(helper)
	parent, err := inheritedProcess(windows.PROCESS_TERMINATE | windows.PROCESS_QUERY_LIMITED_INFORMATION | windows.SYNCHRONIZE)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(parent)
	cmd := updateCommand(helper, address, parent)
	cmd.Args = append(cmd.Args, "-apply-update="+strconv.FormatUint(uint64(parent), 10))
	output, err := cmd.CombinedOutput()
	if err != nil && len(output) > 0 {
		return fmt.Errorf("%s", strings.TrimSpace(string(output)))
	}
	return err
}

// Only a process handle inherited from the launching client is accepted. The
// executable path is obtained from Windows, never from a command-line path.
func parentImage(parent windows.Handle) (string, error) {
	id, err := windows.GetProcessId(parent)
	if err != nil || int(id) != os.Getppid() {
		return "", errors.New("更新进程来源无效")
	}
	return processImage(parent)
}

func processImage(process windows.Handle) (string, error) {
	name := make([]uint16, 32768)
	size := uint32(len(name))
	if err := windows.QueryFullProcessImageName(process, 0, &name[0], &size); err != nil {
		return "", err
	}
	return windows.UTF16ToString(name[:size]), nil
}

func updateStage(helper string) (string, error) {
	dir, err := desktopDataPath()
	if err != nil {
		return "", err
	}
	stage := filepath.Dir(helper)
	if !strings.EqualFold(filepath.Base(helper), updateHelper) || !strings.HasPrefix(filepath.Base(stage), updateFolderPrefix) ||
		!strings.EqualFold(filepath.Dir(stage), dir) {
		return "", errors.New("更新临时目录无效")
	}
	return stage, nil
}

func desktopFileHash(file string) ([]byte, error) {
	input, err := os.Open(file)
	if err != nil {
		return nil, err
	}
	defer input.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, input); err != nil {
		return nil, err
	}
	return hash.Sum(nil), nil
}

func stageDesktopImage(source, directory string, release *desktopRelease) (string, error) {
	input, err := os.Open(source)
	if err != nil {
		return "", err
	}
	defer input.Close()
	output, err := os.CreateTemp(directory, ".codexch-*.exe")
	if err != nil {
		return "", err
	}
	if release != nil {
		err = release.writeVerified(input, output)
	} else {
		_, err = io.Copy(output, input)
		if err == nil {
			err = output.Sync()
		}
	}
	if closeErr := output.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(output.Name())
		return "", err
	}
	return output.Name(), nil
}

func applyDesktopUpdate(handle uint64, address string) error {
	parent := windows.Handle(handle)
	defer windows.CloseHandle(parent)
	image, err := parentImage(parent)
	if err != nil {
		return err
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	stage, err := updateStage(self)
	if err != nil {
		return err
	}
	// Prepare both files on the target volume before stopping the client.
	data, err := os.ReadFile(filepath.Join(stage, updateManifestFile))
	if err != nil {
		return err
	}
	var release desktopRelease
	if err = json.Unmarshal(data, &release); err != nil {
		return err
	}
	if err = release.verify(); err != nil {
		return err
	}
	directory := filepath.Dir(image)
	original := image
	// The publisher can replace its local output while the previous image is
	// mapped. Windows then reports the old map's temporary filename as the
	// process image. Relaunch the canonical output only if it is this release.
	published := replacedDesktopName.MatchString(filepath.Base(image))
	if published {
		original = filepath.Join(directory, "CodexCH.exe")
		current, err := desktopFileHash(original)
		if err != nil || hex.EncodeToString(current) != release.SHA256 {
			return errors.New("发布目录的客户端与已下载版本不同，请等待检查新版后重试")
		}
	}
	incoming, err := stageDesktopImage(filepath.Join(stage, updateExe), directory, &release)
	if err != nil {
		return fmt.Errorf("校验并暂存新版：%w", err)
	}
	defer os.Remove(incoming)
	backup, err := stageDesktopImage(image, directory, nil)
	if err != nil {
		return fmt.Errorf("备份正在运行的版本：%w", err)
	}
	defer func() {
		if backup != "" {
			_ = os.Remove(backup)
		}
	}()
	old, err := desktopFileHash(backup)
	if err != nil {
		return err
	}
	actual, err := desktopFileHash(self)
	if err != nil || !slices.Equal(actual, old) {
		return errors.New("更新进程与原客户端不一致")
	}
	if current, err := parentImage(parent); err != nil || !strings.EqualFold(current, image) {
		return errors.New("客户端文件在更新准备期间发生变化，请重试")
	}
	if err = windows.TerminateProcess(parent, 0); err != nil {
		return err
	}
	if result, err := windows.WaitForSingleObject(parent, 20000); err != nil || result != windows.WAIT_OBJECT_0 {
		return errors.New("原客户端未完全退出")
	}
	if !published {
		err = replaceDesktopImage(incoming, original)
	}
	if err == nil {
		if err = startUpdatedDesktop(original, address); err == nil {
			return nil
		}
		if restoreErr := replaceDesktopImage(backup, original); restoreErr != nil {
			path := backup
			backup = ""
			return fmt.Errorf("恢复旧版失败，原程序备份在 %s：%w", path, restoreErr)
		}
		_ = writeWorkspacePreference(filepath.Dir(stage), failedUpdateFile, []byte(release.SHA256))
	}
	if restartErr := startUpdatedDesktop(original, address); restartErr != nil {
		return fmt.Errorf("重启旧版失败：%w", restartErr)
	}
	return err
}

func replaceDesktopImage(source, target string) error {
	var err error
	for attempt := 0; attempt < 20; attempt++ {
		err = os.Rename(source, target)
		if err == nil {
			return nil
		}
		if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) && !errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	return err
}

func startUpdatedDesktop(executable, address string) error {
	ready, err := windows.CreateEvent(&windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), InheritHandle: 1}, 1, 0, nil)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(ready)
	helper, err := inheritedProcess(windows.SYNCHRONIZE | windows.PROCESS_QUERY_LIMITED_INFORMATION)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(helper)
	cmd := updateCommand(executable, address, ready, helper)
	cmd.Args = append(cmd.Args, fmt.Sprintf("-update-ready=%d", ready), fmt.Sprintf("-update-helper=%d", helper))
	if err := cmd.Start(); err != nil {
		return err
	}
	result, err := windows.WaitForSingleObject(ready, 20000)
	if err == nil && result == windows.WAIT_OBJECT_0 {
		_ = cmd.Process.Release()
		return nil
	}
	// Only the child just created above may be stopped during rollback.
	_ = cmd.Process.Kill()
	_ = cmd.Wait()
	return errors.New("启动后未收到客户端就绪信号")
}

func confirmDesktopStartup(ready, helper uint64) {
	if ready == 0 || helper == 0 {
		return
	}
	parent := windows.Handle(helper)
	event := windows.Handle(ready)
	defer windows.CloseHandle(event)
	image, err := parentImage(parent)
	if err != nil {
		windows.CloseHandle(parent)
		return
	}
	stage, err := updateStage(image)
	if err != nil || windows.SetEvent(event) != nil {
		windows.CloseHandle(parent)
		return
	}
	go func() {
		defer windows.CloseHandle(parent)
		if result, err := windows.WaitForSingleObject(parent, 10000); err == nil && result == windows.WAIT_OBJECT_0 {
			removeUpdate(stage)
		}
	}()
}
