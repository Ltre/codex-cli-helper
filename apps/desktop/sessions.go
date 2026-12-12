package main

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

type storedSession struct{ Origin, Cookie string }
type storedDevice struct {
	Origin, Username, Cookie string
	Expires                  time.Time
}

func readDevices(filename string) []storedDevice {
	data, err := os.ReadFile(filename + ".totp")
	if err != nil {
		return nil
	}
	decoded, err := protectSessions(data, true)
	if err != nil {
		return nil
	}
	defer clear(decoded)
	var devices []storedDevice
	if json.Unmarshal(decoded, &devices) != nil {
		return nil
	}
	return devices
}

func deviceFor(filename, origin, username string) string {
	for _, device := range readDevices(filename) {
		if device.Origin == origin && device.Username == username && device.Expires.After(time.Now()) {
			return device.Cookie
		}
	}
	return ""
}

func saveDevice(filename string, client *webClient) error {
	cookie := client.device
	if cookie == nil || cookie.Name != deviceCookieName(client.account.Username) {
		return nil
	}
	origin, username, now := client.origin.String(), client.account.Username, time.Now()
	devices := []storedDevice{{Origin: origin, Username: username, Cookie: cookie.Value, Expires: now.Add(time.Duration(cookie.MaxAge) * time.Second)}}
	for _, known := range readDevices(filename) {
		if known.Expires.After(now) && (known.Origin != origin || known.Username != username) {
			devices = append(devices, known)
		}
	}
	return writeProtected(filename+".totp", devices)
}

func readSessions(filename, origin string) ([]*webClient, bool) {
	data, err := os.ReadFile(filename)
	if err != nil {
		return nil, true
	}
	decoded, err := protectSessions(data, true)
	if err != nil {
		return nil, false
	}
	defer clear(decoded)
	var saved []storedSession
	if json.Unmarshal(decoded, &saved) != nil {
		return nil, false
	}
	var clients []*webClient
	allChecked := true
	for _, item := range saved {
		if item.Origin != origin || item.Cookie == "" {
			continue
		}
		client, err := newWebClient(item.Origin)
		if err != nil {
			continue
		}
		client.client.Jar.SetCookies(client.origin, []*http.Cookie{{Name: "session", Value: item.Cookie, Path: "/", HttpOnly: true, Secure: client.origin.Scheme == "https"}})
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		err = client.identity(ctx, http.MethodGet, "/api/me", nil)
		cancel()
		if err == nil {
			clients = append(clients, client)
		} else if status, ok := err.(*webResponseError); !ok || status.code != 401 {
			allChecked = false
		}
	}
	return clients, allChecked
}

func saveSessions(filename string, clients []*webClient) error {
	var sessions []storedSession
	for _, client := range clients {
		for _, cookie := range client.client.Jar.Cookies(client.origin) {
			if cookie.Name == "session" {
				sessions = append(sessions, storedSession{Origin: client.origin.String(), Cookie: cookie.Value})
			}
		}
	}
	return writeProtected(filename, sessions)
}

func writeProtected(filename string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	defer clear(data)
	encoded, err := protectSessions(data, false)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(filename), 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(filepath.Dir(filename), ".sessions-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(encoded)
	if err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), filename)
}
