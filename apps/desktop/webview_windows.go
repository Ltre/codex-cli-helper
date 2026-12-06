package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"unsafe"

	"github.com/jchv/go-webview2/pkg/edge"
	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"golang.org/x/sys/windows"
)

var windowAPI = windows.NewLazySystemDLL("user32.dll")
var activeWindow = windowAPI.NewProc("GetActiveWindow")
var getWindowRect = windowAPI.NewProc("GetClientRect")
var createWindow = windowAPI.NewProc("CreateWindowExW")
var destroyWindow = windowAPI.NewProc("DestroyWindow")
var moveWindow = windowAPI.NewProc("MoveWindow")
var showWindow = windowAPI.NewProc("ShowWindow")
var getWindowDPI = windowAPI.NewProc("GetDpiForWindow")
var initializeCOM = windows.NewLazySystemDLL("ole32.dll").NewProc("CoInitializeEx")

type workbenchView struct {
	parent, child uintptr
	browser       *edge.Chromium
	address       string
	bar           *unison.Panel
	profile       string
	loading       bool
	visible       bool
}

func (v *workbenchView) show(owner *unison.Window, bar *unison.Panel, address string) error {
	if v.loading {
		return nil
	}
	if v.browser == nil {
		v.loading = true
		defer func() { v.loading = false }()
		parent, _, _ := activeWindow.Call()
		if parent == 0 {
			return errors.New("请激活桌面窗口后再打开工作台")
		}
		hr, _, _ := initializeCOM.Call(0, 2)
		if int32(hr) < 0 {
			return fmt.Errorf("WebView2 初始化失败（0x%08x）", uint32(hr))
		}
		class, _ := windows.UTF16PtrFromString("STATIC")
		const wsChild, wsClipChildren, wsClipSiblings = 0x40000000, 0x02000000, 0x04000000
		child, _, err := createWindow.Call(0, uintptr(unsafe.Pointer(class)), 0, wsChild|wsClipChildren|wsClipSiblings,
			0, 0, 1, 1, parent, 0, 0, 0)
		if child == 0 {
			return fmt.Errorf("无法建立 WebView2 容器：%w", err)
		}
		profile := v.profile
		if profile == "" {
			cache, err := os.UserCacheDir()
			if err != nil {
				destroyWindow.Call(child)
				return err
			}
			profile = filepath.Join(cache, "CodexDesktop", "WebView2")
		}
		chromium := edge.NewChromium()
		chromium.DataPath = profile
		if !chromium.Embed(child) {
			destroyWindow.Call(child)
			return errors.New("工作台无法加载 Microsoft Edge WebView2 运行时")
		}
		if settings, err := chromium.GetSettings(); err == nil {
			_ = settings.PutIsWebMessageEnabled(false)
			_ = settings.PutAreDevToolsEnabled(false)
		}
		v.parent, v.child, v.browser, v.bar = parent, child, chromium, bar
		owner.ResizedCallback = v.layout
	}
	if address != v.address {
		v.browser.Navigate(address)
		v.address = address
	}
	v.visible = true
	v.layout()
	showWindow.Call(v.child, 5)
	_ = v.browser.Show()
	v.browser.Focus()
	return nil
}

func (v *workbenchView) layout() {
	if !v.visible || v.browser == nil {
		return
	}
	var rect struct{ left, top, right, bottom int32 }
	if ok, _, _ := getWindowRect.Call(v.parent, uintptr(unsafe.Pointer(&rect))); ok == 0 {
		return
	}
	dpi, _, _ := getWindowDPI.Call(v.parent)
	if dpi == 0 {
		dpi = 96
	}
	frame := v.bar.FrameRect()
	bottomOfBar := v.bar.PointToRoot(geom.NewPoint(0, frame.Height)).Y
	top := min(int32((bottomOfBar+6)*float32(dpi)/96), rect.bottom)
	moveWindow.Call(v.child, 0, uintptr(top), uintptr(rect.right), uintptr(rect.bottom-top), 1)
	v.browser.Resize()
}

func (v *workbenchView) hide() {
	if v.browser != nil {
		v.visible = false
		_ = v.browser.Hide()
		showWindow.Call(v.child, 0)
	}
}
