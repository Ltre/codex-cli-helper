//go:build windows

package main

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/richardwilkes/toolbox/v2/geom"
	"github.com/richardwilkes/unison"
)

func TestNativeWorkbenchWindow(t *testing.T) {
	configureRendering()
	requested := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" {
			w.Write([]byte(`<!doctype html><title>Codex Web fixture</title><h1>Workbench fixture</h1><script>fetch('/rendered')</script>`))
		} else if r.URL.Path == "/rendered" {
			select {
			case requested <- struct{}{}:
			default:
			}
		}
	}))
	defer server.Close()
	report := make(chan error, 1)
	finished := make(chan struct{})
	profile := filepath.Join(t.TempDir(), "webview")
	go unison.Start(unison.QuitAfterLastWindowClosedCallback(func() bool { return false }), unison.StartupFinishedCallback(func() {
		window, err := unison.NewWindow("Codex desktop isolated fixture")
		if err != nil {
			report <- err
			return
		}
		panel := row(1)
		nav := row(1)
		nav.AddChild(label("Native fixture navigation"))
		panel.AddChild(nav)
		window.SetContent(panel)
		window.SetContentRect(geom.NewRect(180, 160, 600, 420))
		window.ToFront()
		view := &workbenchView{profile: profile}
		unison.InvokeTaskAfter(func() {
			report <- view.show(window, nav, server.URL)
		}, 500*time.Millisecond)
		go func() {
			<-finished
			unison.InvokeTask(func() {
				view.hide()
				window.Dispose()
			})
		}()
	}))
	defer close(finished)
	select {
	case err := <-report:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("native workbench did not initialize")
	}
	select {
	case <-requested:
	case <-time.After(15 * time.Second):
		t.Fatal("WebView2 did not execute the local HTML fixture")
	}
}
