# ctx-sidebar

一个纯本地的 Claude Code 上下文侧栏插件（mod）：实时显示上下文窗口用量、自动压缩阈值、缓存命中率和会话统计。中文界面，不联网、不调用模型、不产生额外 token 费用。

## 功能

- **上下文**：已用 / 自动压缩窗口（`autoCompactWindow`）、进度条、自动压缩阈值与预留空间；恢复的会话尚未收到响应时用 `~` / `（估算）` 标出本地估算值。
- **缓存命中**：整会话累计命中率、最近一次命中率、最近一次响应的读取 / 写入 / 新增 / 输出 token、请求数、未命中次数、缓存写入量、未命中原因，并在可重建时提示重建缓存成本。
- **缓存状态三态**：`等待首次响应`、`未上报`（服务商未返回缓存 token）、真实命中率。
- **上下文构成**：系统提示、系统工具、MCP、自定义代理、记忆文件、技能、对话消息、压缩预留、剩余空间。
- **会话信息**：模型名、推理强度、会话名、预估费用、限流用量、git 分支。
- **自适应布局**：
  - 全屏且终端够宽时停靠在对话右侧，显示完整版；
  - 终端较窄停不进去时落到输入框上方，自动变成 6 行紧凑版（模型、上下文条、缓存一行、两行分类摘要、提示行）；
  - 20–80 列都不会溢出，中文字符按 2 列宽度对齐。

### 不显示缓存 TTL / 过期倒计时

不同服务商的 prompt cache 保留策略不同，且 Claude Code 状态 JSON 里的 `ttl: "5m"` 只是通用默认值（Anthropic 默认 5 分钟；DeepSeek 官方文档说明不再使用的缓存一般几小时到几天后清空；OpenAI 为分钟级到 24 小时扩展档）。对 DeepSeek 等模型显示 5 分钟倒计时会误报“已过期”，因此面板不显示 `warm / ttl / cold / expired`，只展示响应中真实上报的缓存 token 与命中率。

## 截图/示意（完整版，36 列）

```text
DeepSeek V4.1 Flash · DeepSeek
推理强度 高 · 渗透与漏洞挖掘双项目…
────────────────────────────────────
上下文  52%
140.5k / 272k
███████████████░░░░░░░░░░░░░░░
自动压缩 239k · 预留 33k
缓存命中 84.4%
读取 127.4k  写入 0
新增 13.2k  输出 6.6k
最近一次 90.6%
请求 10 · 未命中 0 · 缓存写 0
上下文构成
系统提示                       2.56k
系统工具                         23k
自定义代理                     2.21k
记忆文件                       4.92k
技能                           2.84k
对话消息                      113.9k
压缩预留                         33k
剩余空间                       89.6k
────────────────────────────────────
预估费用 ≈ $1.57
分支 main
```

紧凑版（输入框上方，34 列，6 行）：

```text
DeepSeek V4.1 Flash · DeepSeek
上下文 52% ███████░░░░░░ 141k/272k
缓存  84.4% · 最近 90.6%
系统 2.6k·工具 23k·代理 2.2k +3
剩余 90k · 预留 33k · $1.57
/ctx-panel 开关 · /tui fullscreen
```

## 目录结构

```text
.
├─ .claude-plugin/plugin.json      插件清单
├─ hooks/hooks.json                声明模块 ./register.js
├─ hooks/register.js               侧栏本体（只读本地数据，不写文件）
├─ bridge/status-bridge.mjs        statusLine 桥接脚本（写到 ~/.claude/cc-sidebar）
└─ README.md
```

## 原理

1. **原生数据**：`$.session.usage({ breakdown: 'summary' })` 读取会话用量、自动压缩窗口、上下文构成、费用和限流。`summary` 是本地估算，不发 token 统计请求。
2. **状态栏桥接**：Claude Code 每次刷新底部状态栏时，会把包含 `model`、`context_window`、`prompt_cache`、`cost`、`rate_limits` 等字段的 JSON 从 stdin 传给 `status-bridge.mjs`。脚本把它覆盖写到 `~/.claude/cc-sidebar/sessions/<session_id>.json`（约 1–2 KB，仅统计快照，不含对话内容），并往 stdout 打印一行 `ctx 52% · cache 84.4%` 作为底部状态栏。
3. **侧栏读取**：插件每秒读取一次该快照（切模型、缓存统计约 1 秒内刷新），结合原生数据渲染面板。
4. 两个进程都不联网、不调用模型、不打开会话 transcript 文件。

### 桥接数据的生命周期

- 每个会话一个 JSON 文件，每次状态刷新整文件覆盖（先写临时文件再重命名），不会随对话变长而增长。
- 活跃时间超过 14 天的会话文件，在之后的某次写入时按 2% 概率懒清理。
- 文件缺失不影响侧栏工作，只是会少掉累计命中率、会话名和模型名等桥接字段。

## 安装

要求：Claude Code（使用 mods API 的版本）与 Node.js。

```powershell
# 1. 把仓库放到 skills 目录
git clone https://github.com/xiaojiax-tech/ctx-sidebar "$HOME\.claude\skills\ctx-sidebar"

# 2. 复制桥接脚本
New-Item -ItemType Directory -Force "$HOME\.claude\cc-sidebar" | Out-Null
Copy-Item "$HOME\.claude\skills\ctx-sidebar\bridge\status-bridge.mjs" "$HOME\.claude\cc-sidebar\status-bridge.mjs"
```

```bash
# macOS / Linux
git clone https://github.com/xiaojiax-tech/ctx-sidebar ~/.claude/skills/ctx-sidebar
mkdir -p ~/.claude/cc-sidebar
cp ~/.claude/skills/ctx-sidebar/bridge/status-bridge.mjs ~/.claude/cc-sidebar/status-bridge.mjs
```

3. 备份 `~/.claude/settings.json` 后，新增顶层字段（路径里的 `<you>` 换成你的用户名；macOS/Linux 用 `~` 或绝对路径）：

```json
"statusLine": {
  "type": "command",
  "command": "node C:/Users/<you>/.claude/cc-sidebar/status-bridge.mjs"
}
```

4. 重启 Claude Code。输入 `/tui fullscreen` 切到全屏，终端宽度足够时面板停靠右侧；窄屏时自动落在输入框上方，显示 6 行紧凑版。

## 命令

| 命令 | 作用 |
|---|---|
| `/ctx-panel` | 打开或关闭侧栏 |
| `/ctx-doctor` | 打印本地数据与桥接诊断快照（不调用模型、不花钱） |
| `/tui fullscreen` | 切换全屏，满足停靠右侧的显示条件 |

## 卸载

1. 删除 `~/.claude/skills/ctx-sidebar` 与 `~/.claude/cc-sidebar` 两个目录。
2. 从 `~/.claude/settings.json` 删除顶层 `statusLine` 字段（或还原安装前的备份）。
3. 重启 Claude Code。

## 兼容性说明

- 数据字段来自 Claude Code 的 statusLine JSON 与 mod API；不同版本的字段可能变化，缺失时面板会显示 `--` 或 `等待首次响应`，不影响 Claude Code 本身。
- 仅对 DeepSeek 等非 Anthropic 模型的缓存 TTL 展示做了适配（直接不显示 TTL）；真实命中率取决于服务商/中转是否在响应的 usage 中返回缓存 token。

## License

[MIT](LICENSE)

