package main

import (
	"context"
	"slices"
	"time"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
	"github.com/richardwilkes/unison/enums/mod"
)

const updateIdleTime = 5 * time.Minute
const updateCheckInterval = time.Minute
const updatePromptGrace = 2 * time.Second

type updateStatus struct {
	address, stage       string
	lastInput, nextCheck time.Time
	readyAt              time.Time
	cancel               context.CancelFunc
	installing           bool
	installRequested     bool
	closing, failed      bool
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
		if u.failed && !u.installing {
			removeUpdate(u.stage)
			u.stage = ""
			return true
		}
		u.closing = true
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
		space.MarkForLayoutRecursivelyUpward()
		ui.contents.MarkForRedraw()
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
	if u.installing {
		return
	}
	if u.stage != "" && !u.failed && now.Sub(u.lastInput) > updateIdleTime && now.Sub(u.readyAt) >= updatePromptGrace &&
		!slices.ContainsFunc(ui.tasks, func(task *queuedTask) bool { return task.state == "传输中" }) {
		ui.installUpdate()
		return
	}
	if ui.current == nil || u.cancel != nil || now.Before(u.nextCheck) {
		return
	}
	u.nextCheck = now.Add(updateCheckInterval)
	client := ui.current.client
	previousStage := u.stage
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	u.cancel = cancel
	go func() {
		defer cancel()
		stage, err := client.downloadUpdate(ctx, ui.dataDir, previousStage)
		if err == nil && stage != "" && ctx.Err() != nil {
			removeUpdate(stage)
			stage = ""
		}
		unison.InvokeTask(func() {
			u.cancel = nil
			if ui.window.IsValid() && u.installRequested {
				u.installRequested = false
				defer ui.installUpdate()
			}
			if err != nil || stage == "" {
				return
			}
			if !ui.window.IsValid() || u.installing || u.stage != previousStage {
				removeUpdate(stage)
				return
			}
			u.stage = stage
			u.failed = false
			u.readyAt = time.Now()
			ui.placeUpdatePrompt()
			if previousStage != "" {
				removeUpdate(previousStage)
			}
		})
	}()
}

func (ui *desktopUI) installUpdate() {
	u := &ui.update
	if u.stage == "" || u.installing {
		return
	}
	if u.cancel != nil {
		// Finish cleaning up any partial download before the helper can stop this process.
		u.installRequested = true
		u.cancel()
		return
	}
	u.installing = true
	ui.saveWorkspaceLocation()
	u.prompt.SetEnabled(false)
	u.prompt.SetTitle("正在更新…")
	stage := u.stage
	go func() {
		err := launchDesktopUpdate(stage, u.address)
		unison.InvokeTask(func() {
			if !ui.window.IsValid() {
				return
			}
			u.installing = false
			u.failed = true
			if u.closing {
				ui.window.AttemptClose()
				return
			}
			u.lastInput = time.Now()
			u.nextCheck = u.lastInput
			u.prompt.SetEnabled(true)
			u.prompt.SetTitle("检测到更新！")
			message := "更新进程退出，客户端仍在运行。"
			if err != nil {
				message = err.Error()
			}
			ui.openDialog("更新未完成", message, nil, "关闭", nil)
		})
	}()
}
