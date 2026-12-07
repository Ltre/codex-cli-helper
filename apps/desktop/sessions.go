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
	data, err := json.Marshal(sessions)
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
