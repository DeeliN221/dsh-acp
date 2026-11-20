# REPORT-WORK — Copilot ACP 真实 CLI 探测（Phase 1）

生成时间：2026-11-20 12:17 (+08:00)  
任务目录：`/home/zzl/projects/dsh-copilot-acp-validation`（本任务唯一可写范围）  
结论：真实官方 Copilot CLI 的 ACP 服务端已用 SDK 2.8.0 完成 initialize → session/new → 单条 prompt 的端到端探测，回复为 `WORK_ACP_OK`，stopReason `end_turn`；未登录任何新账号、未读取/输出凭据、未批准任何工具权限。**session/new 成功只证明 ACP 会话与当前已登录身份可用，不代表具体套餐/额度。**

## 1. 环境与命令事实

| 项 | 实测值 |
|---|---|
| CLI 路径 | `/home/zzl/.local/bin/copilot`（软链到 `/home/zzl/.local/opt/node-v26.10.0-linux-x64/lib/node_modules/@github/copilot/...`） |
| CLI 版本 | `GitHub Copilot CLI 1.0.114` |
| ACP 入口 | `copilot --acp`（--help 明示 "Start as Agent Client Protocol server"） |
| stdio | `--stdio` 被接受（未知参数会报 unexpected argument；`--stdio` 不报错并保持服务） |
| 启动命令 | `copilot --acp --stdio`（stdin/stdout 走 NDJSON） |
| 网络 | github.com 200；registry.npmjs.org 200 |
| 运行用户 | `zzl`，HOME=`/home/zzl`；复用既有 `~/.copilot` 登录态（未执行 login/logout） |
| 子进程 env | 严格白名单，仅实际传入：`PATH HOME HTTPS_PROXY HTTP_PROXY ALL_PROXY NO_PROXY LANG`；未传 token、未传 `COPILOT_PROVIDER*` |

## 2. ACP 会话实测

- `initialize`
  - protocolVersion: `1`；agentInfo: `{ name: "Copilot", title: "Copilot", version: "1.0.114" }`
  - clientCapabilities（本次发送）: `fs.readTextFile=false, fs.writeTextFile=false, terminal=false`
  - agent capabilities: `loadSession=true`，`mcpCapabilities.http=true, .sse=true`，`promptCapabilities.image=true, .audio=false, .embeddedContext=true`，`sessionCapabilities.close / .list`，`auth.logout`
  - authMethods: 仅 `copilot-login`（"Log in with Copilot CLI"，无 env var 方式）；本次未触发登录流程，说明既有登录态有效
- `session/new`
  - cwd = 任务目录，mcpServers = []
  - sessionId: `40f689da-3953-4020-9026-e1fb52abf8e8`
  - modes: `agent`（当前）/ `plan` / `autopilot`
  - configOptions: `mode`、`model`、`reasoning_effort`、`allow_all`
    - **真实 model（实际 config value）**: `claude-sonnet-5.5`（"Claude Sonnet 5.5 · Versatile · Medium cost"，共 32 个 model 选项）
    - reasoning_effort: `medium`；allow_all: `off`（默认要求审批，符合"不批准工具"策略）
- `session/prompt`
  - 文本: `Reply exactly WORK_ACP_OK. Do not use tools.`
  - agent_message_chunk ×2，同一 messageId `df1ef058-eb62-42f1-88e2-aaf768eedcef`：`"WORK_ACP_"` + `"OK"` → 合计 **`WORK_ACP_OK`**
  - stopReason: `end_turn`；本回合耗时 10.7s
  - 其他 session/update：`available_commands_update ×2`、`session_info_update ×1`、`config_option_update ×1`、`usage_update ×1`
  - config_option_update 的完整 model 值：`claude-sonnet-5.5`（与 session/new 一致）
- 权限：`session/request_permission` 调用次数 **0**（简单 prompt 未使用工具）；若发生，客户端固定返回 `{ outcome: "cancelled" }`，不批准任何模型工具操作
- SDK 2.8.0 回调 shape：处理器参数为 `{ method, params, signal, agent }`，脚本按 `({ params })` 解构（已核对 d.ts，非旧版 `(params, conn)`）

## 3. 证据与脱敏

- `evidence/work-official-probe.json`（24 KB）：CLI/命令、env 白名单、initialize、session/new、prompt chunks、config_option_update、update 计数、权限记录、子进程清理状态
- 脱敏规则：递归删除 `_meta`、token 类键；字符串层替换 `gh*_/github_pat_/sk-/Bearer` 形态；thought chunk 只记类型不存正文
- 机械扫描：evidence 文件对 `ghu_|gho_|ghs_|github_pat_|Bearer |_meta|accessToken` 匹配数 = 0
- 探测脚本：`probe/work-probe.mjs`（可重跑：`node probe/work-probe.mjs`）

## 4. 子进程清理

- finish 时对本任务 CLI 子进程 `SIGKILL`，记录 pid 3015942，`killedByClient: true`
- 探测结束后 `pgrep -af copilot` 无残留

## 5. 工具链与后续网页验收准备条件（仅记录，未启动任何实例）

| 工具 | 路径 | 版本/可用性 |
|---|---|---|
| dsh | `/home/zzl/.local/bin/dsh` | `0.2.2-rc.1` |
| node | `/home/zzl/.local/bin/node` | `v26.10.0` |
| npm | `/home/zzl/.local/bin/npm` | `11.19.1` |
| pnpm | `/home/zzl/.local/bin/pnpm` | `11.9.0` |
| Playwright | PATH 中无 `playwright` 命令；DSH 检出内自带 `playwright@1.63.0-alpha-2026-08-31`（`.../node_modules/.pnpm/playwright@.../node_modules/playwright/cli.js`） | 浏览器缓存在 `~/.cache/ms-playwright`（`chromium_headless_shell-1208` 已校验）；任务内需隔离安装后再驱动浏览器 |

独立 DSH 实例（任务内，loopback 3208 优先，端口当前空闲）：

```bash
# 专用 HOME，绝不改 production 的 /home/zzl/.dsh 与 https://work.xbugs.site/
export DSH_HOME=/home/zzl/projects/dsh-copilot-acp-validation/.dsh-home
dsh --profile copilot-acp --from-default-profile web \
    --host 127.0.0.1 --port 3208 --no-open
```

- bundle 已就位：`.runtime/nas-transfer/dsh-copilot-acp-0.1.1.tgz`（`dsh-copilot-acp@0.1.1`，依赖 `@agentclientprotocol/sdk 2.8.0`，peer `@deepseek-ai/cordis >=4.0.1 <5`）
- 隔离配置：用 bundle 内 `examples/isolated.patch.yml` 覆盖 `workspaceRoot` / `stateDir` 到任务目录（`./.runtime/copilot-workspaces`、`./.runtime/copilot-state`），避免写 production 状态
- 仅准备：本轮未创建 profile、未启动 3208、未重启 production DSH

## 6. 未证明 / 边界

- `session/new` + 一次回复成功 **不代表** 具体订阅套餐、额度或计费归属；套餐需另有官方证据
- 未使用 Magpie / BYOK；未修改现有计费
- 未读取、复制、输出任何 token/凭据正文；未登录其它账号
- 本轮未执行 allow/reject/cancel/refresh 网页验收（等 NAS 校验后的已安装 bundle 到达后执行）

## 7. 下一步

收到 NAS 校验后的已安装 bundle 后：在任务内独立 DSH_HOME + 3208 启动实例，用 Playwright 完成真实网页的 allow / reject / cancel / refresh 四项验收，证据落 `evidence/`，不改产品代码。
