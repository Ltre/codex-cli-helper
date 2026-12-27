//go:build !windows

package main

import "errors"

func launchDesktopUpdate(string, string) error {
	return errors.New("自动更新仅适用于 Windows")
}

func applyDesktopUpdate(uint64, string) error {
	return errors.New("自动更新仅适用于 Windows")
}

func confirmDesktopStartup(uint64, uint64) {}
