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
	windowButtons.SetLayout(&unison.FlexLayout{Columns: 4, HSpacing: 8, VAlign: align.Middle})
	closeButton := item(34)
	for _, child := range []*unison.Panel{item(1), item(34), item(34), closeButton} {
		windowButtons.AddChild(child)
	}
	spacer := item(146)
	accountBar := row(3)
	accountBar.SetLayout(titleAccountLayout{})
	selectors := unison.NewPanel()
	selectors.SetLayout(titleSelectorsLayout{})
	accountBar.AddChild(selectors)
	accountBar.AddChild(item(30))
	accountBar.AddChild(item(30))
	title := row(8)
	title.SetBorder(unison.NewEmptyBorder(geom.Insets{Left: 16, Right: 7}))
	title.SetLayout(workspaceTitleLayout{})
	tabs := []*unison.Panel{item(145), item(85), item(72), item(85), item(100), item(55)}
	for _, child := range append(tabs, spacer, accountBar, windowButtons) {
		title.AddChild(child)
	}
	for _, scenario := range []struct {
		name                          string
		width, accountWidth, envWidth float32
	}{
		{"workspace", 1350, 70, 95},
		{"long labels and update prompt", 1236, 170, 170},
		{"narrow resized queue", 1024, 170, 170},
		{"return to another account", 1350, 100, 75},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			selectors.RemoveAllChildren()
			environment, account := item(scenario.envWidth), item(scenario.accountWidth)
			selectors.AddChild(environment)
			selectors.AddChild(account)
			selectors.MarkForLayoutRecursivelyUpward()
			title.SetFrameRect(geom.NewRect(0, 0, scenario.width, 50))
			title.ValidateLayout()
			envRect := environment.RectToRoot(environment.ContentRect(false))
			accountRect := account.RectToRoot(account.ContentRect(false))
			rect := closeButton.RectToRoot(closeButton.ContentRect(false))
			if rect.Width != 34 || rect.Height != 28 || rect.Right() > scenario.width-7 || rect.X < 0 || rect.Bottom() > 50 {
				t.Fatalf("close button is clipped at %.0f: %v", scenario.width, rect)
			}
			if envRect.Width < min(titleSelectorMin, scenario.envWidth) || accountRect.Width < min(titleSelectorMin, scenario.accountWidth) ||
				accountRect.X-envRect.Right() != titleAccountGap || envRect.X < spacer.FrameRect().Right() ||
				accountRect.Right() > windowButtons.FrameRect().X || spacer.FrameRect().Width < 146 {
				t.Fatalf("selectors or update prompt were clipped or overlapped: %v, %v, %v", envRect, accountRect, spacer.FrameRect())
			}
			if scenario.width >= minimumWindow.Width {
				for i, tab := range tabs {
					_, size, _ := tab.Sizes(geom.Size{})
					gap := workspaceTitleGap
					if i > 0 {
						gap = tab.FrameRect().X - tabs[i-1].FrameRect().Right()
					}
					if tab.FrameRect().Width != size.Width || gap < 4 || gap > workspaceTitleGap {
						t.Fatalf("title item %d is clipped or has excess spacing: %v", i, tab.FrameRect())
					}
				}
			}
		})
	}
}
