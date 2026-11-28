# dsh-workbuddy-exec

把本机 **WorkBuddy**（腾讯 CodeBuddy 桌面端自带的 `codebuddy` CLI）接成 DeepSeek Harness（DSH）里的一个工具：给一个任务，WorkBuddy 在自己的进程里执行，DSH 拿回结果、token 用量、积分和文件变化。

> 非官方插件。WorkBuddy / CodeBuddy 是腾讯的产品。

## 它做什么

`workbuddy_run` 每次启动一个独立的 `codebuddy` CLI 进程，跑完一轮后返回：

- 回复内容
- 模型、耗时、轮数
- 输入/输出 token（含缓存命中）
- 积分（从 CLI 会话记录里的 `providerData.rawUsage.credit` 汇总）
- 文件变化（有 git 时用 git，没有则用 mtime 快照）
- 运行记录路径（`~/.dsh/workbuddy-runs/`）

## 环境要求

- Windows（默认路径按 Windows 写，macOS/Linux 可用环境变量覆盖）
- 已安装并登录 WorkBuddy 桌面端（本插件复用它的 CLI 和登录凭证）
- DSH 0.2.x
- 可选：git（有 git 时文件变化更准确；没有则退化为 mtime 快照）

在以下版本实测通过：WorkBuddy 5.11.3 / CLI 2.176.0 / DSH 0.2.2-rc.5 / Windows 11。

## 安装

1. 把本仓库放到 DSH profile 的插件目录，例如：

   ```text
   C:\Users\<you>\.dsh\profiles\desktop\plugins\workbuddy-exec
   ```

2. 编辑 profile 的 `cordis.patch.yml`，在数组里追加一条：

   ```yaml
   - insert:
       - id: workbuddy-exec
         name: "C:/Users/<you>/.dsh/profiles/desktop/plugins/workbuddy-exec/index.js"
         config:
           model: "hy4flash-free"
   ```

   `name` 必须是 **index.js 的绝对路径**。保存后 DSH 通常会自动热加载；如果工具没有出现，重启 DSH。

3. 先跑一次只读任务验证：

   ```text
   workbuddy_run(task="列出当前目录的文件", mode="read", cwd="D:\\some\\dir")
   ```

## 配置

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `model` | `hy4flash-free` | 默认模型；每次调用可用 `model` 参数覆盖 |

环境变量（都可选）：

| 变量 | 说明 |
| --- | --- |
| `WORKBUDDY_CLI_BIN` | `codebuddy` 脚本路径，默认自动探测 `D:\codebuddy\WorkBuddy\...\cli\bin\codebuddy` 等常见位置 |
| `WORKBUDDY_NODE` | 用来跑 CLI 的 node.exe；默认找 `~/.workbuddy/binaries/node/versions/*`，找不到则用 DSH 自带 Electron 的 `ELECTRON_RUN_AS_NODE` |
| `WORKBUDDY_AUTH_TOKEN` | 显式指定访问令牌；默认从 `~/.dsh/workbuddy-vault/*/*.json` 的 `auth.accessToken` 读取 |
| `WORKBUDDY_VAULT_ROOT` | 凭证目录，默认 `~/.dsh/workbuddy-vault` |
| `WORKBUDDY_RUNS_DIR` | 运行记录目录，默认 `~/.dsh/workbuddy-runs` |

## 工具参数

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `task` | 是 | 交给 WorkBuddy 的任务 |
| `cwd` | 否 | 工作目录，默认当前会话目录；必须是已存在的绝对路径 |
| `mode` | 否 | `read`（默认，只读）/ `write`（可改文件）/ `plan`（只出计划） |
| `model` | 否 | 覆盖本次模型；不传用配置里的默认 |
| `expert` | 否 | WorkBuddy 专家 id（见下文） |
| `timeout_secs` | 否 | 超时秒数，10–1800，默认 600 |
| `max_turns` | 否 | 最大轮数，1–100，默认 30 |
| `session_id` | 否 | 续接已有 CLI 会话 |

## 权限与安全

三种模式映射到 CLI 的 `--permission-mode`：

- `read` → `dontAsk`：需要授权的写文件、跑命令、联网等操作默认被拒绝，适合先摸清情况。
- `write` → `acceptEdits`：**CLI 可以在没有逐次确认的情况下修改文件**。只在你信任的目录用；建议先提交或备份。
- `plan` → `plan`：只出计划。

插件**不会**使用 `bypassPermissions`。

边界：DSH 只能控制“是否启动这次调用”和“用哪种权限模式”，看不到 CLI 内部每一次读写；这是外部 CLI 的固有限制，不是插件能绕过的。

令牌只从本地 vault 或环境变量读取，不写进运行记录，也不应提交到仓库。

## 痕迹

每次调用写：

```text
~/.dsh/workbuddy-runs/<ISO 时间>-<session>.json
~/.dsh/workbuddy-runs/index.jsonl
```

记录里包含：任务、工作目录、模式、模型、命令、tokens、积分、文件变化、被拒工具、transcript 路径。CLI 自己的会话在：

```text
~/.codebuddy/projects/<工作目录 slug>/<session>.jsonl
```

## 专家（可选）

WorkBuddy 的“专家”本质是插件目录里的 `agents/*.md` persona。传 `expert` 时，插件会：

1. 读 `~/.workbuddy/plugins/marketplaces/experts/plugins/<id>/.codebuddy-plugin/plugin.json`
2. 取出 `agentName`
3. 给 CLI 加 `--plugin-dir <专家目录> --agent <agentName>`

专家里的 skills / MCP 是否一起生效取决于该专家插件本身的内容；本插件只负责把插件目录和 agent 名传进去。

## 模型

默认 `hy4flash-free`（免费，实测 0 积分）。付费示例：`glm-5.3-flash`（实测约 0.38 积分/次）。`auto` 由 CLI 自己路由，不保证免费。

账号可用模型以 CLI 报错时列出的清单为准；传错 id 会把清单带回来。

## 已知限制

- 以 Windows 为先；其他平台需要自己配 `WORKBUDDY_CLI_BIN`。
- 没有 git 时文件变化用 mtime 快照，可能漏掉“内容没变但被重写”的文件。
- 每次调用一个新进程，没有池化；适合“派一个活、等结果”，不适合高频短任务。
- 积分是 CLI 自己上报的，折扣/退款可能和账单有差异。
- 只跑一轮任务；需要连续对话时用 `session_id`（取决于 CLI 版本是否支持续接）。

## License

MIT
