package main

import (
	"testing"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
	"github.com/richardwilkes/unison/enums/align"
)

func TestWindowCloseStaysInsideTitleBarAcrossAccountChanges(t *testing.T) {
	item := func(width float32) *unison.Panel {
		panel := unison.NewPanel()
		panel.SetSizer(func(geom.Size) (geom.Size, geom.Size, geom.Size) {
			size := geom.NewSize(width, 28)
			return size, size, unison.MaxSize(size)
		})
		return panel
	}
	windowButtons := row(4)
	windowButtons.SetLayout(&unison.FlexLayout{Columns: 4, HSpacing: 12, VAlign: align.Middle})
	closeButton := item(34)
	for _, child := range []*unison.Panel{item(1), item(34), item(34), closeButton} {
		windowButtons.AddChild(child)
	}
	spacer := item(146)
	accountBar := row(3)
	accountBar.SetLayout(titleAccountLayout{})
	account, settings, help := item(70), item(30), item(30)
	title := row(8)
	title.SetBorder(unison.NewEmptyBorder(geom.Insets{Left: 29, Right: 7}))
	title.SetLayout(workspaceTitleLayout{})
	for _, child := range []*unison.Panel{item(205), item(150), item(115), item(145), item(95), spacer, accountBar, windowButtons} {
		title.AddChild(child)
	}
	for _, scenario := range []struct {
		name                string
		width, accountWidth float32
	}{
		{"workspace", 1350, 70},
		{"long account and update prompt", 1236, 440},
		{"narrow resized queue", 1024, 450},
		{"return to another account", 1350, 180},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			if account.Parent() != nil {
				account.RemoveFromParent()
			}
			if len(accountBar.Children()) == 0 {
				accountBar.AddChild(settings)
				accountBar.AddChild(help)
			}
			account = item(scenario.accountWidth)
			accountBar.AddChildAtIndex(account, 0)
			title.SetFrameRect(geom.NewRect(0, 0, scenario.width, 50))
			title.ValidateLayout()
			rect := closeButton.RectToRoot(closeButton.ContentRect(false))
			if rect.Width != 34 || rect.Height != 28 || rect.Right() > scenario.width-7 || rect.X < 0 || rect.Bottom() > 50 {
				t.Fatalf("close button is clipped at %.0f: %v", scenario.width, rect)
			}
		})
	}
}
