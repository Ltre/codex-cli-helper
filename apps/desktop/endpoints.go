package main

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/richardwilkes/unison"
)

//go:embed endpoints.json
var embeddedEndpoints []byte

type endpointLine struct {
	ID   string `json:"id,omitempty"`
	Name string `json:"name"`
	API  string `json:"api"`
}

func (line endpointLine) String() string { return line.Name + " · " + line.API }

type endpointSettings struct {
	Selected string         `json:"selected"`
	Custom   []endpointLine `json:"custom"`
}

func endpointChoices(saved endpointSettings) []endpointLine {
	var shipped []endpointLine
	_ = json.Unmarshal(embeddedEndpoints, &shipped)
	lines := make([]endpointLine, 0, len(shipped)+len(saved.Custom))
	for _, line := range append(shipped, saved.Custom...) {
		endpoint, err := workbenchURL(line.API)
		if err != nil {
			continue
		}
		line.API = endpoint.String()
		lines = append(lines, line)
	}
	return lines
}

func chooseEndpoint(choices []endpointLine, saved, override string) string {
	if override != "" {
		return override
	}
	if saved != "" {
		if endpoint, err := workbenchURL(saved); err == nil {
			return endpoint.String()
		}
	}
	for _, line := range choices {
		if line.ID == "main" {
			return line.API
		}
	}
	return "http://127.0.0.1:13577/"
}

func endpointSessionFile(directory, origin string) string {
	key := sha256.Sum256([]byte(origin))
	return filepath.Join(directory, "sessions-"+hex.EncodeToString(key[:12])+".dat")
}

func (ui *desktopUI) saveEndpointSettings(settings endpointSettings) error {
	if err := os.MkdirAll(ui.dataDir, 0700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(settings, "", "  ")
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(ui.dataDir, ".endpoints-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(data)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), filepath.Join(ui.dataDir, "endpoints.json"))
}

func (ui *desktopUI) switchEndpoint(raw string, custom *endpointLine) {
	if ui.checking || ui.updating {
		ui.openDialog("接口暂不可切换", "请等待当前登录检查完成。", nil, "关闭", nil)
		return
	}
	endpoint, err := workbenchURL(raw)
	if err != nil {
		ui.openDialog("接口地址无效", err.Error(), nil, "关闭", nil)
		return
	}
	settings := endpointSettings{Selected: endpoint.String(), Custom: append([]endpointLine(nil), ui.endpointSettings.Custom...)}
	if custom != nil {
		settings.Custom = append(settings.Custom, *custom)
	}
	if err := ui.saveEndpointSettings(settings); err != nil {
		ui.openDialog("接口未保存", err.Error(), nil, "关闭", nil)
		return
	}
	ui.endpointSettings = settings
	if settings.Selected == ui.address {
		return
	}
	ui.address = settings.Selected
	ui.config = endpointSessionFile(ui.dataDir, ui.address)
	for _, account := range ui.accounts {
		ui.artifacts.detach(account.client)
	}
	ui.accounts, ui.current = nil, nil
	ui.username.SetText("")
	ui.password.SetText("")
	ui.signingIn, ui.showingQueue = false, false
	ui.checkSessions()
	ui.display()
}

func (ui *desktopUI) showEndpointSettings() {
	list := row(1)
	fill(list, false)
	switcher := unison.NewPopupMenu[endpointLine]()
	fill(switcher, false)
	choices := endpointChoices(ui.endpointSettings)
	selected := -1
	for index, line := range choices {
		switcher.AddItem(line)
		if line.API == ui.address {
			selected = index
		}
	}
	if selected < 0 {
		switcher.AddItem(endpointLine{Name: "当前接口", API: ui.address})
		selected = len(choices)
	}
	switcher.SelectIndex(selected)
	list.AddChild(switcher)
	add := flatButton("添加接口", iconNewFile, func() {
		address := field()
		ui.openDialog("添加自定义接口", "输入 Web 前台根地址。", address, "保存并使用", func() {
			endpoint, err := workbenchURL(address.Text())
			if err != nil {
				ui.openDialog("接口地址无效", err.Error(), nil, "关闭", nil)
				return
			}
			for _, line := range choices {
				if line.API == endpoint.String() {
					ui.switchEndpoint(line.API, nil)
					return
				}
			}
			line := endpointLine{Name: endpoint.Host, API: endpoint.String()}
			ui.switchEndpoint(line.API, &line)
		})
	})
	list.AddChild(add)
	ui.openDialog("接口线路", "当前接口  "+ui.address, list, "使用所选接口", func() {
		if line, ok := switcher.Selected(); ok {
			ui.switchEndpoint(line.API, nil)
		}
	})
}
