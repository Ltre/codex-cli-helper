//go:build !windows

package main

func acquireDesktopInstance() (func(), error) { return func() {}, nil }
