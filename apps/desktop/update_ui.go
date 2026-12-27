package main

import (
	"context"
	"time"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
	"github.com/richardwilkes/unison/enums/mod"
)

const updateIdleTime = 5 * time.Minute
const updateCheckInterval = time.Minute

type updateStatus struct {
	address, stage       string
	lastInput, nextCheck time.Time
	cancel               context.CancelFunc
	installing           bool
	prompt               *unison.Button
	space                *unison.Panel
}

func (ui *desktopUI) configureUpdates(address string) {
	if desktopUpdateKey == "" || !buildFormat.MatchString(desktopBuild) {
		return
	}
	u := &ui.update
	u.address = address
	u.lastInput = time.Now()
	u.prompt = button("检测到更新！", ui.installUpdate)
	u.prompt.BackgroundInk, u.prompt.OnBackgroundInk, u.prompt.EdgeInk = desktopAccent, desktopCard, desktopAccent
	u.prompt.Font = unison.EmphasizedSystemFont.Face().Font(14)
	u.prompt.SetTitle("检测到更新！")
	u.prompt.SetLayoutData(&unison.FlexLayoutData{HAlign: align.End, HGrab: true, VAlign: align.Middle})
	u.prompt.Tooltip = unison.NewTooltipWithText("立即更新并重启")
	window := ui.window
	activity := func() bool { u.lastInput = time.Now(); return false }
	mouseDown := window.MouseDownCallback
	window.MouseDownCallback = func(where geom.Point, button, count int, mods mod.Modifiers) bool {
		activity()
		return mouseDown != nil && mouseDown(where, button, count, mods)
	}
	window.MouseMoveCallback = func(geom.Point, mod.Modifiers) bool { return activity() }
	window.MouseDragCallback = func(geom.Point, int, mod.Modifiers) bool { return activity() }
	window.MouseWheelCallback = func(geom.Point, geom.Point, mod.Modifiers) bool { return activity() }
	window.KeyDownCallback = func(unison.KeyCode, mod.Modifiers, bool) bool { return activity() }
	window.AllowCloseCallback = func() bool {
		if u.stage == "" {
			return true
		}
		ui.installUpdate()
		return false
	}
	unison.InvokeTaskAfter(ui.pollUpdates, time.Second)
}

func (ui *desktopUI) placeUpdatePrompt() {
	u := &ui.update
	if u.stage == "" {
		return
	}
	space := u.space
	if ui.current == nil || ui.signingIn {
		space = ui.loginHeader.Children()[1]
	}
	if space != nil && u.prompt.Parent() != space {
		space.AddChild(u.prompt)
		ui.contents.MarkForLayoutAndRedraw()
	}
}

func (ui *desktopUI) pollUpdates() {
	if !ui.window.IsValid() {
		return
	}
	unison.InvokeTaskAfter(ui.pollUpdates, time.Second)
	ui.checkForUpdate(time.Now())
}

func (ui *desktopUI) checkForUpdate(now time.Time) {
	u := &ui.update
	if u.stage != "" {
		if now.Sub(u.lastInput) > updateIdleTime && !u.installing {
			for _, task := range ui.tasks {
				if task.state == "传输中" {
					return
				}
			}
			ui.installUpdate()
		}
		return
	}
	if ui.current == nil || u.cancel != nil || now.Before(u.nextCheck) {
		return
	}
	u.nextCheck = now.Add(updateCheckInterval)
	client := ui.current.client
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	u.cancel = cancel
	go func() {
		defer cancel()
		stage, err := client.downloadUpdate(ctx, ui.dataDir)
		if err == nil && stage != "" && ctx.Err() != nil {
			removeUpdate(stage)
			return
		}
		unison.InvokeTask(func() {
			u.cancel = nil
			if err != nil || stage == "" {
				return
			}
			if !ui.window.IsValid() {
				removeUpdate(stage)
				return
			}
			u.stage = stage
			ui.placeUpdatePrompt()
			ui.checkForUpdate(time.Now())
		})
	}()
}

func (ui *desktopUI) installUpdate() {
	u := &ui.update
	if u.stage == "" || u.installing {
		return
	}
	u.installing = true
	ui.saveWorkspaceLocation()
	u.prompt.SetEnabled(false)
	u.prompt.SetTitle("正在更新…")
	go func() {
		err := launchDesktopUpdate(u.stage, u.address)
		unison.InvokeTask(func() {
			if !ui.window.IsValid() {
				return
			}
			u.installing = false
			u.lastInput = time.Now()
			u.prompt.SetEnabled(true)
			u.prompt.SetTitle("检测到更新！")
			ui.openDialog("更新未完成", "请检查客户端目录的写入权限后重试。", nil, "关闭", nil)
			if err != nil {
				ui.notice.SetTitle("更新失败：" + err.Error())
			}
		})
	}()
}
