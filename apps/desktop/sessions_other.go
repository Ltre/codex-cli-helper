//go:build !windows

package main

import "errors"

func protectSessions([]byte, bool) ([]byte, error) {
	return nil, errors.New("当前系统未配置会话凭据存储")
}
