//go:build windows

package main

import (
	"errors"

	"golang.org/x/sys/windows"
)

func acquireDesktopInstance() (func(), error) {
	name, err := windows.UTF16PtrFromString("Local\\CodexCH.Desktop")
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateMutex(nil, false, name)
	if err != nil {
		if handle != 0 {
			_ = windows.CloseHandle(handle)
		}
		if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
			message, _ := windows.UTF16PtrFromString("CodexCH 已在运行。")
			title, _ := windows.UTF16PtrFromString("CodexCH")
			_, _ = windows.MessageBox(0, message, title, windows.MB_OK|windows.MB_ICONINFORMATION)
		}
		return nil, err
	}
	return func() { _ = windows.CloseHandle(handle) }, nil
}
