package main

import (
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Set by the Windows publisher. A development build has no trust key.
var desktopBuild = "开发版"
var desktopUpdateKey string
var buildFormat = regexp.MustCompile(`^[0-9]{8}\.[0-9]{6}\.[0-9]{3}$`)

const (
	updateFolderPrefix = ".update-"
	updateManifestFile = "desktop-update.json"
	updateExe          = "incoming.exe"
	updateHelper       = "updater.exe"
	failedUpdateFile   = "desktop-update-failed"
	maxUpdateBytes     = 256 << 20
)

type desktopRelease struct {
	Profile   string `json:"profile"`
	Build     string `json:"build"`
	Size      int64  `json:"size"`
	SHA256    string `json:"sha256"`
	Signature string `json:"signature"`
}

func (r desktopRelease) verify() error {
	profile := strings.TrimPrefix(desktopStateDirectory, "codexch_")
	if r.Profile != profile || !buildFormat.MatchString(r.Build) || r.Build <= desktopBuild ||
		r.Size <= 0 || r.Size > maxUpdateBytes || len(r.SHA256) != 64 {
		return errors.New("更新包的配置、版本或大小无效")
	}
	modulus, err := base64.StdEncoding.DecodeString(desktopUpdateKey)
	if err != nil || len(modulus) != 384 {
		return errors.New("更新签名公钥无效")
	}
	signature, err := base64.StdEncoding.DecodeString(r.Signature)
	if err != nil {
		return err
	}
	payload := fmt.Sprintf("%s\n%s\n%d\n%s", r.Profile, r.Build, r.Size, r.SHA256)
	digest := sha256.Sum256([]byte(payload))
	key := &rsa.PublicKey{N: new(big.Int).SetBytes(modulus), E: 65537}
	return rsa.VerifyPKCS1v15(key, crypto.SHA256, digest[:], signature)
}

func (r desktopRelease) writeVerified(source io.Reader, file *os.File) error {
	hash := sha256.New()
	n, err := io.Copy(io.MultiWriter(file, hash), io.LimitReader(source, r.Size+1))
	if err != nil {
		return err
	}
	if n != r.Size || hex.EncodeToString(hash.Sum(nil)) != r.SHA256 {
		return errors.New("更新包内容校验失败")
	}
	return file.Sync()
}

func (client *webClient) downloadUpdate(ctx context.Context, dataDir, previousStage string) (string, error) {
	var release desktopRelease
	if err := client.json(ctx, http.MethodGet, "/api/desktop/update", nil, nil, &release); err != nil {
		return "", err
	}
	if release.Build == desktopBuild && release.Profile == strings.TrimPrefix(desktopStateDirectory, "codexch_") {
		return "", nil
	}
	if err := release.verify(); err != nil {
		return "", err
	}
	if previousStage != "" {
		data, err := os.ReadFile(filepath.Join(previousStage, updateManifestFile))
		var previous desktopRelease
		if err == nil && json.Unmarshal(data, &previous) == nil && previous == release {
			if file, err := os.Stat(filepath.Join(previousStage, updateExe)); err == nil && file.Size() == release.Size {
				return "", nil
			}
		}
	}
	// A build that already failed to start should not keep replacing a working
	// client. The next signed build has its own digest and can still update.
	if failed, err := os.ReadFile(filepath.Join(dataDir, failedUpdateFile)); err == nil && string(failed) == release.SHA256 {
		return "", nil
	}
	response, err := client.request(ctx, http.MethodGet, "/api/desktop/download", url.Values{"sha256": {release.SHA256}}, nil, "", 0)
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK || response.ContentLength >= 0 && response.ContentLength != release.Size {
		return "", errors.New("更新包下载长度不符")
	}
	stage, err := os.MkdirTemp(dataDir, updateFolderPrefix)
	if err != nil {
		return "", err
	}
	complete := false
	defer func() {
		if !complete {
			removeUpdate(stage)
		}
	}()
	file, err := os.OpenFile(filepath.Join(stage, updateExe), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return "", err
	}
	err = release.writeVerified(response.Body, file)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return "", err
	}
	manifest, err := json.Marshal(release)
	if err != nil {
		return "", err
	}
	if err = os.WriteFile(filepath.Join(stage, updateManifestFile), manifest, 0600); err != nil {
		return "", err
	}
	complete = true
	return stage, nil
}

func removeUpdate(stage string) {
	for _, name := range []string{updateExe, updateManifestFile, updateHelper} {
		_ = os.Remove(filepath.Join(stage, name))
	}
	_ = os.Remove(stage)
}
