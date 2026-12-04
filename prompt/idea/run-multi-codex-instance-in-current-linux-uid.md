# 同一 Linux 用户下运行多个不同 OpenAI 账号的 Codex 实例

## 原理

Codex 的认证和配置存放在 `CODEX_HOME` 目录（默认为 `~/.codex`）。
每个实例使用独立的 `CODEX_HOME` 路径，即可实现多账号并行运行，互不干扰。

## 操作步骤

### 1. 启动第二个实例（首次）

```bash
CODEX_HOME=~/.codex-account2 codex
```

首次运行时该目录为空，Codex 会引导登录流程，登录第二个 OpenAI 账号。

### 2. 日常使用（不污染当前 shell）

**单次赋值（推荐，仅当前命令生效）**

```bash
CODEX_HOME=~/.codex-account2 codex
```

**别名（写入 ~/.bashrc 或 ~/.zshrc）**

```bash
alias codex2='CODEX_HOME=~/.codex-account2 codex'
```

之后 `source` 一次，`codex` 走账号1，`codex2` 走账号2。

### 3. 长期同时运行

用 tmux 或不同终端窗口，各自独立设置环境：

```bash
# 终端1 / tmux window 1（账号1，默认）
codex

# 终端2 / tmux window 2（账号2）
export CODEX_HOME=~/.codex-account2
codex
```

## 注意事项

- **不要用 `export CODEX_HOME=...` 在共享 shell 中修改**，否则后续在该 shell 里执行 `codex` 都会指向被修改后的目录。
- 单次赋值 `CODEX_HOME=... codex` 和别名方式都只作用于目标进程，不改变 shell 状态。
- 每个 `CODEX_HOME` 目录独立存储认证 token、会话历史等，删除对应目录即可清除该账号的本地数据。
