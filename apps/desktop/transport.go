package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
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
	Admin        bool          `json:"admin"`
	Environments []environment `json:"environments"`
}

type fileInfo struct {
	Path      string `json:"path"`
	Directory bool   `json:"directory"`
	Size      int64  `json:"size"`
	SHA256    string `json:"sha256"`
}

type webClient struct {
	origin  *url.URL
	client  *http.Client
	csrf    string
	account customer
}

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

func loginWeb(ctx context.Context, base, username, password string) (*webClient, error) {
	origin, err := workbenchURL(base)
	if err != nil {
		return nil, err
	}
	jar, err := cookiejar.New(nil)
	if err != nil {
		return nil, err
	}
	client := &webClient{origin: origin, client: &http.Client{
		Jar: jar, Timeout: 2 * time.Minute,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
	var out struct {
		CSRF    string   `json:"csrf"`
		Account customer `json:"account"`
	}
	err = client.json(ctx, http.MethodPost, "/api/login", nil, map[string]string{"username": username, "password": password}, &out)
	if err != nil {
		return nil, err
	}
	if out.Account.ID <= 0 || out.Account.Admin || out.CSRF == "" {
		return nil, errors.New("该地址未返回前台客户会话")
	}
	client.csrf, client.account = out.CSRF, out.Account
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
	req.Header.Set("X-CSRF-Token", c.csrf)
	res, err := c.client.Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		return res, nil
	}
	defer res.Body.Close()
	var result struct{ Error string }
	_ = json.NewDecoder(io.LimitReader(res.Body, 16*1024)).Decode(&result)
	if result.Error != "" {
		return nil, errors.New(result.Error)
	}
	return nil, fmt.Errorf("前台服务请求失败（HTTP %d）", res.StatusCode)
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

func (c *webClient) manifest(ctx context.Context, environment, folder string) ([]fileInfo, string, error) {
	var result struct {
		Entries    []fileInfo `json:"entries"`
		RemotePath string     `json:"remotePath"`
	}
	err := c.json(ctx, http.MethodGet, "/api/desktop/manifest", url.Values{"environment": {environment}, "folder": {folder}}, nil, &result)
	return result.Entries, result.RemotePath, err
}

func (c *webClient) mkdir(ctx context.Context, environment, path string) error {
	var result struct{ OK bool }
	return c.json(ctx, http.MethodPut, "/api/desktop/directory", url.Values{"environment": {environment}}, map[string]string{"path": path}, &result)
}

func (c *webClient) upload(ctx context.Context, environment, path, expected string, file fileInfo, input io.Reader) error {
	query := url.Values{"environment": {environment}, "path": {path}, "expected": {expected}, "sha256": {file.SHA256}}
	res, err := c.request(ctx, http.MethodPut, "/api/desktop/file", query, input, "application/octet-stream", file.Size)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	var stored struct{ SHA256 string }
	if err := json.NewDecoder(io.LimitReader(res.Body, 8192)).Decode(&stored); err != nil {
		return err
	}
	if stored.SHA256 != file.SHA256 {
		return errors.New("服务器返回了不一致的文件摘要")
	}
	return nil
}

func (c *webClient) download(ctx context.Context, environment, path string) (io.ReadCloser, error) {
	res, err := c.request(ctx, http.MethodGet, "/api/desktop/file", url.Values{"environment": {environment}, "path": {path}}, nil, "", 0)
	if err != nil {
		return nil, err
	}
	return res.Body, nil
}
