# R01 人工反馈｜桌面 Worker 辅助程序更新回执

- 反馈来源为用户在目标 VPS 的 root 终端。原始执行及发送时间未提供，记录时间为 2026-12-06T22:53:44+08:00。
- 关联 Q-261206-2 第 11 条、R01/M1，基线 `dev/2612-s2 / a8493f1ef00eabd9d0d8f2de8727b97221da52d8` 加既有未提交差异。服务器发布 `771fdc54f68e4ae890d9f49058004e3e`。

## 用户反馈原文

```text
已经在服务器上执行成功：
root@localhost:~# (
set -eu
stage=$(mktemp /opt/codex-web-provision/.manage-services.XXXXXX)
trap 'rm -f -- "$stage"' 0
install -o root -g root -m 0700 -- /opt/codex-web-monitor/.review/q-261206-2/manage-services.sh "$stage"
printf '%s  %s\n' 425b1cbd01de8d724a7addec3d8352de9d63fd98d0be453918c582a349fda72e "$stage" | sha256sum -c -
/bin/bash -n "$stage"
mv -f -T -- "$stage" /opt/codex-web-provision/manage-services
)
/opt/codex-web-provision/.manage-services.v8NBq4: OK
```

用户确认同目录临时文件校验、Bash 语法和原子置换成功。后续 Deploy 核对已安装文件为 root:root、0700、26712 字节，与候选一致。受管 Worker 刷新、运行状态和未执行项见[自动复验](20261206-R01-auto-Q-261206-2前后台与桌面复验.md)。本回执确认辅助程序已换入，实际 Worker 挂载及桌面传输待验。
