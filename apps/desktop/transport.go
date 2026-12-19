package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type environment struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

func (e environment) String() string {
	if e.Label == "" {
		return "运行环境"
	}
	return e.Label
}

type customer struct {
	ID           int           `json:"id"`
	Username     string        `json:"username"`
	Admin        bool          `json:"admin"`
	Environments []environment `json:"environments"`
}

type fileInfo struct {
	Name        string `json:"name"`
	Path        string `json:"path"`
	Directory   bool   `json:"directory"`
	Unsupported bool   `json:"unsupported"`
	Modified    string `json:"modified"`
	Size        int64  `json:"size"`
	Version     string `json:"version"`
	identity    fs.FileInfo
}

type webClient struct {
	origin  *url.URL
	client  *http.Client
	csrf    string
	account customer
	device  *http.Cookie
}
type webResponseError struct {
	code    int
	message string
}
type accountKey struct {
	origin string
	id     int
}
type totpChallenge struct {
	client *webClient
	token  string
}

func (c *totpChallenge) Error() string { return "需要 TOTP 两步验证" }
func (c *totpChallenge) verify(ctx context.Context, code string) (*webClient, error) {
	if err := c.client.identity(ctx, http.MethodPost, "/api/login", map[string]string{"challenge": c.token, "totp": code}); err != nil {
		var response *webResponseError
		if errors.As(err, &response) && response.code == http.StatusUnprocessableEntity {
			return nil, &retryTotp{totpChallenge: c, message: err.Error()}
		}
		return nil, err
	}
	return c.client, nil
}

type retryTotp struct {
	*totpChallenge
	message string
}

func (e *retryTotp) Error() string { return e.message }

func (client *webClient) key() accountKey {
	return accountKey{origin: client.origin.String(), id: client.account.ID}
}

func (e *webResponseError) Error() string { return e.message }

func workbenchURL(raw string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" || u.User != nil || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return nil, errors.New("请输入 Web 前台的根地址")
	}
	ip := net.ParseIP(u.Hostname())
	loopback := u.Hostname() == "localhost" || ip != nil && ip.IsLoopback()
	if u.Scheme != "https" && !(u.Scheme == "http" && loopback) {
		return nil, errors.New("仅支持 HTTPS 或本机环回的 SSH 隧道地址")
	}
	u.Path = ""
	return u, nil
}

func newWebClient(base string) (*webClient, error) {
	origin, err := workbenchURL(base)
	if err != nil {
		return nil, err
	}
	jar, err := cookiejar.New(nil)
	if err != nil {
		return nil, err
	}
	return &webClient{origin: origin, client: &http.Client{
		Jar: jar, Timeout: 30 * time.Minute,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

func (client *webClient) identity(ctx context.Context, method, route string, input any) error {
	var out struct {
		CSRF    string   `json:"csrf"`
		Account customer `json:"account"`
	}
	var query url.Values
	if method == http.MethodGet && route == "/api/me" {
		query = url.Values{"_desktop": {strconv.FormatInt(time.Now().UnixNano(), 10)}}
	}
	if err := client.json(ctx, method, route, query, input, &out); err != nil {
		return err
	}
	if out.Account.ID <= 0 || out.Account.Admin || out.CSRF == "" {
		return errors.New("该地址未返回前台客户会话")
	}
	client.csrf, client.account = out.CSRF, out.Account
	return nil
}

func loginWeb(ctx context.Context, base, username, password string) (*webClient, error) {
	return loginWebWithDevice(ctx, base, username, password, "")
}

func deviceCookieName(username string) string {
	digest := sha256.Sum256([]byte(username))
	return fmt.Sprintf("codex_totp_%x", digest[:8])
}

func loginWebWithDevice(ctx context.Context, base, username, password, device string) (*webClient, error) {
	client, err := newWebClient(base)
	if err != nil {
		return nil, err
	}
	if device != "" {
		client.client.Jar.SetCookies(client.origin, []*http.Cookie{{Name: deviceCookieName(username), Value: device, Path: "/api/login", HttpOnly: true, Secure: client.origin.Scheme == "https"}})
	}
	var out struct {
		CSRF         string   `json:"csrf"`
		Account      customer `json:"account"`
		TotpRequired bool     `json:"totpRequired"`
		Challenge    string   `json:"challenge"`
	}
	if err = client.json(ctx, http.MethodPost, "/api/login", nil, map[string]string{"username": username, "password": password}, &out); err != nil {
		return nil, err
	}
	if out.TotpRequired && out.Challenge != "" {
		return nil, &totpChallenge{client: client, token: out.Challenge}
	}
	if out.Account.ID <= 0 || out.Account.Admin || out.CSRF == "" {
		return nil, errors.New("该地址未返回前台客户会话")
	}
	client.csrf, client.account = out.CSRF, out.Account
	if client.account.Username == "" {
		client.account.Username = username
	}
	return client, nil
}

func (c *webClient) request(ctx context.Context, method, path string, query url.Values, input io.Reader, contentType string, size int64) (*http.Response, error) {
	target := *c.origin
	target.Path, target.RawQuery = path, query.Encode()
	req, err := http.NewRequestWithContext(ctx, method, target.String(), input)
	if err != nil {
		return nil, err
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if size > 0 {
		req.ContentLength = size
	}
	req.Header.Set("Accept", "application/json, application/octet-stream")
	if path == "/api/login" {
		req.Header.Set("X-Codex-Client", "desktop")
	}
	if path == "/api/me" {
		req.Header.Set("Cache-Control", "no-cache")
	}
	req.Header.Set("X-CSRF-Token", c.csrf)
	res, err := c.client.Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		if path == "/api/login" {
			for _, cookie := range res.Cookies() {
				if strings.HasPrefix(cookie.Name, "codex_totp_") && cookie.MaxAge > 0 && cookie.Value != "" {
					c.device = cookie
				}
			}
		}
		return res, nil
	}
	defer res.Body.Close()
	var result struct{ Error string }
	_ = json.NewDecoder(io.LimitReader(res.Body, 16*1024)).Decode(&result)
	if result.Error == "" {
		result.Error = fmt.Sprintf("前台服务请求失败（HTTP %d）", res.StatusCode)
	}
	return nil, &webResponseError{code: res.StatusCode, message: result.Error}
}

func (c *webClient) json(ctx context.Context, method, path string, query url.Values, input, output any) error {
	var reader io.Reader
	var mime string
	if input != nil {
		raw, err := json.Marshal(input)
		if err != nil {
			return err
		}
		reader, mime = bytes.NewReader(raw), "application/json"
	}
	res, err := c.request(ctx, method, path, query, reader, mime, 0)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	return json.NewDecoder(io.LimitReader(res.Body, 8*1024*1024)).Decode(output)
}

func (c *webClient) files(ctx context.Context, environment, directory string) ([]fileInfo, error) {
	var entries []fileInfo
	for offset := 0; ; {
		var page struct {
			Files []fileInfo
			Limit int
		}
		query := url.Values{"environment": {environment}, "path": {directory}, "offset": {strconv.Itoa(offset)}}
		err := c.json(ctx, http.MethodGet, "/api/files", query, nil, &page)
		var responseError *webResponseError
		if err != nil && ctx.Err() == nil && (!errors.As(err, &responseError) || responseError.code >= 502 && responseError.code <= 504) {
			c.client.CloseIdleConnections()
			err = c.json(ctx, http.MethodGet, "/api/files", query, nil, &page)
		}
		if err != nil {
			return entries, err
		}
		entries = append(entries, page.Files...)
		if page.Limit <= 0 || len(page.Files) < page.Limit {
			return entries, nil
		}
		offset += len(page.Files)
		if offset >= 20_000 {
			return entries, errors.New("目录超过 20000 项，请进入子目录")
		}
	}
}

func (c *webClient) directorySize(ctx context.Context, environment, directory string) (*int64, error) {
	var result struct{ Bytes *int64 }
	err := c.json(ctx, http.MethodGet, "/api/desktop/directory-size", url.Values{"environment": {environment}, "path": {directory}}, nil, &result)
	return result.Bytes, err
}

func (c *webClient) fileAction(ctx context.Context, environment, route string, input any) error {
	var result json.RawMessage
	return c.json(ctx, http.MethodPost, route, url.Values{"environment": {environment}}, input, &result)
}

func (c *webClient) uploadFile(ctx context.Context, environment, destination string, size int64, input io.Reader, billingTask ...string) error {
	query := url.Values{"environment": {environment}, "path": {destination}}
	if len(billingTask) > 0 && billingTask[0] != "" {
		query.Set("transferTask", billingTask[0])
	}
	res, err := c.request(ctx, http.MethodPut, "/api/files/content", query, input, "application/octet-stream", size)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	var stored fileInfo
	if err := json.NewDecoder(io.LimitReader(res.Body, 8192)).Decode(&stored); err != nil {
		return err
	}
	if stored.Path != destination || stored.Size != size {
		return errors.New("服务器返回的目标路径或大小不符")
	}
	return nil
}

func (c *webClient) downloadFile(ctx context.Context, environment, source, version string, billingTask ...string) (io.ReadCloser, error) {
	query := url.Values{"environment": {environment}, "path": {source}}
	if version != "" {
		query.Set("expected", version)
	}
	if len(billingTask) > 0 && billingTask[0] != "" {
		query.Set("transferTask", billingTask[0])
	}
	res, err := c.request(ctx, http.MethodGet, "/api/files/download", query, nil, "", 0)
	if err != nil {
		return nil, err
	}
	return res.Body, nil
}
