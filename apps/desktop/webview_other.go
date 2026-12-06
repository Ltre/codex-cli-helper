//go:build !windows

package main

import (
	"errors"

	"github.com/richardwilkes/unison"
)

type workbenchView struct{}

func (*workbenchView) show(*unison.Window, *unison.Panel, string) error {
	return errors.New("此构建未接入所在平台的内嵌 WebView")
}

func (*workbenchView) hide() {}
