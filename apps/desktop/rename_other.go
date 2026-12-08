//go:build !windows

package main

import (
	"errors"
	"os"
	"path/filepath"
)

func renameLocal(root *os.Root, entry fileInfo, destinationDir, destinationName string) error {
	destination := filepath.Join(destinationDir, destinationName)
	if destinationDir != "." {
		return root.Rename(entry.Name, destination)
	}
	if entry.Directory {
		return errors.New("此版本仅在 Windows 提供本地目录重命名")
	}
	if err := root.Link(entry.Name, destination); err != nil {
		return err
	}
	if err := checkLocalItem(root, entry); err != nil {
		return err
	}
	return root.Remove(entry.Name)
}
