//go:build windows

package main

import (
	"errors"
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

// An NT relative open pins the selected item and both parent directories.
// FileRenameInformation with zero flags must fail if the destination exists.
func renameLocal(root *os.Root, entry fileInfo, destinationDir, destinationName string) error {
	sourceDir, err := root.Open(".")
	if err != nil {
		return err
	}
	defer sourceDir.Close()
	targetDir, err := root.Open(destinationDir)
	if err != nil {
		return err
	}
	defer targetDir.Close()
	sourceName, err := windows.NewNTUnicodeString(entry.Name)
	if err != nil {
		return err
	}
	object := windows.OBJECT_ATTRIBUTES{RootDirectory: windows.Handle(sourceDir.Fd()), ObjectName: sourceName}
	object.Length = uint32(unsafe.Sizeof(object))
	var status windows.IO_STATUS_BLOCK
	var handle windows.Handle
	err = windows.NtCreateFile(&handle, windows.DELETE|windows.FILE_READ_ATTRIBUTES|windows.SYNCHRONIZE, &object, &status, nil, 0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, windows.FILE_OPEN,
		windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT, 0, 0)
	if err != nil {
		return err
	}
	file := os.NewFile(uintptr(handle), entry.Name)
	defer file.Close()
	actual, err := file.Stat()
	if err != nil {
		return err
	}
	var metadata windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &metadata); err != nil {
		return err
	}
	if metadata.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || !os.SameFile(actual, entry.identity) || actual.ModTime() != entry.identity.ModTime() {
		return errors.New("文件或目录已变化，请刷新后再操作")
	}
	name, err := windows.UTF16FromString(destinationName)
	if err != nil {
		return err
	}
	name = name[:len(name)-1]
	type renameInfo struct {
		flags  uint32
		root   windows.Handle
		length uint32
		name   uint16
	}
	offset := unsafe.Offsetof(renameInfo{}.name)
	data := make([]byte, int(offset)+2*len(name))
	info := (*renameInfo)(unsafe.Pointer(&data[0]))
	info.root = windows.Handle(targetDir.Fd())
	info.length = uint32(2 * len(name))
	copy(unsafe.Slice(&info.name, len(name)), name)
	return windows.NtSetInformationFile(handle, &status, &data[0], uint32(len(data)), windows.FileRenameInformation)
}
