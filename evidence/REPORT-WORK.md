# REPORT-WORK — Copilot ACP 真实 CLI 探测 + 独立 DSH 网页全验收

生成时间：2026-11-20 12:40 (+08:00)
任务目录：`/home/zzl/projects/dsh-copilot-acp-validation`（本任务唯一可写范围；产品 bundle 只读安装）
结论：**两阶段均通过。** 官方 Copilot CLI 的 ACP 服务端真实可用；NAS 交付的 `dsh-copilot-acp@0.1.1` 在任务内独立 DSH 实例中经真实网页完成 stream/model、allow/reject 文件写入、取消与 stale 审批拒绝、刷新一致性与续问验收，全程未批准 shell、未自动全批、未改产品代码、未动 production profile。

---

## Phase 1 — 官方 CLI ACP 真实探测（已完成）

| 项 | 实测 |
|---|---|
| CLI | `/home/zzl/.local/bin/copilot`，`GitHub Copilot CLI 1.0.114` |
| ACP 入口 | `copilot --acp --stdio`（`--acp` 有官方 help；`--stdio` 被接受） |
| 网络 | github.com 200、registry.npmjs.org 200 |
| env | 仅 `PATH HOME HTTPS_PROXY HTTP_PROXY ALL_PROXY NO_PROXY LANG`；未转发 token / `COPILOT_PROVIDER*` |
| initialize | protocolVersion `1`；agentInfo Copilot 1.0.114；loadSession、mcp http/sse、prompt image/embeddedContext、session close/list、auth.logout |
| session/new | ACP session `40f689da-3953-4020-9026-e1fb52abf8e8`；modes agent/plan/autopilot；model 当前值 `claude-sonnet-5.5`（32 选项）；reasoning_effort `medium`；allow_all `off` |
| prompt | "Reply exactly WORK_ACP_OK. Do not use tools." → chunk `"WORK_ACP_"`+`"OK"`=`WORK_ACP_OK`，stopReason `end_turn`，10.7s |
| 权限 | request_permission 调用 0 次；策略固定返回 `{outcome:"cancelled"}` |
| SDK | `@agentclientprotocol/sdk@2.8.0`，回调按 `({ params })` 解构（已核对 d.ts） |
| 清理 | CLI 子进程 SIGKILL，无残留 |

证据：`evidence/work-official-probe.json`、`probe/work-probe.mjs`。

---

## Phase 2 — NAS bundle 安装与独立 DSH 网页全验收

### 2.1 Bundle 校验（只读）

| 项 | 值 |
|---|---|
| 路径 | `.runtime/nas-transfer/dsh-copilot-acp-0.1.1.tgz` |
| 大小 | `12001 bytes`（与 NAS 声明一致） |
| SHA256 | `fb49ae72e52d3956bd3908bf4c43ec1113b39a053613d4b510a3a9bf63408fd8`（**完全匹配**） |
| 版本 | `dsh-copilot-acp@0.1.1`，依赖 `@agentclientprotocol/sdk 2.8.0` |
| 安装方式 | `dsh plugin --profile copilotacp add file:<tgz>`，未解包改写产品源码 |

### 2.2 Manifest / dump-config

- 专用 `DSH_HOME=/home/zzl/projects/dsh-copilot-acp-validation/.dsh-home`，profile `copilotacp` 由 shipped `web` 模板创建。
- `$DSH_HOME/profiles/copilotacp/package.json`：保留基础 bundles `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`，追加 `dsh-copilot-acp`。
- profile patch 指定实际 CLI 与任务内路径；`dsh copilotacp --dump-config` 退出码 0、无 "skipping profile bundle"，插件节点实测为：

```yaml
- id: dsh-copilot-acp
  name: dsh-copilot-acp
  config:
    executable: /home/zzl/.local/bin/copilot
    args: ['--acp', '--stdio']
    workspaceRoot: /home/zzl/projects/dsh-copilot-acp-validation/.runtime/copilot-workspaces
    stateDir: /home/zzl/projects/dsh-copilot-acp-validation/.runtime/copilot-state
```

### 2.3 独立实例

- 启动：`DSH_HOME=$PWD/.dsh-home dsh copilotacp --host 127.0.0.1 --port 3208 --no-open`，托管为后台 job
- URL：`http://127.0.0.1:3208/`（带一次性访问 token，**token 正文未写入任何证据/报告**）
- 验收结束后 job 已停止：3208 端口释放，无 `dsh copilotacp` / `copilot --acp` 残留
- production `/home/zzl/.dsh/profiles/web` 的 package.json / cordis.patch.yml mtime 仍为 2026-11-19，未被修改

### 2.4 网页验收结果（全部通过）

会话：plugin ID `2b4777f8-5ddb-47b7-83f5-8b72ce17a4d5`，ACP ID `7e84f089-83b9-4632-9b19-6b2d8dd8cb69`，cwd 在 `.runtime/copilot-workspaces/2b4777f8-…`。

| # | 场景 | 结果 |
|---|---|---|
| 1 | Native Preview Notice | 弹窗 `Preview Notice` 出现，点击 **Continue** 关闭；随后出现 DSH 自身 `Get started` 登录/API Key 门（本实例未配置任何 provider），用 Escape 关闭，未配置账号/BYOK/Magpie |
| 2 | 正常 stream | 发送 "Reply exactly WORK_WEB_ACP_OK…" → `WORK_WEB_ACP_` + `ACP_OK` 两 chunk（4.6s）、stopReason `end_turn`；**模型 claude-sonnet-5.5** |
| 3 | 页面详情一致 | 会话详情显示 `ACP ID: 7e84f089…`、`模型: claude-sonnet-5.5`、测试目录；与 snapshot/ACP 实测一致 |
| 4 | 拒绝写入 | create 工具（kind edit）请求 `denied.txt` → 网页点 **拒绝本次** → `Operation cancelled by user`，文件不存在 |
| 5 | 允许写入 | `allowed.txt` 请求 → 网页点 **允许本次** → 文件存在，11 bytes，内容 `ALLOWED_ACP` |
| 6 | 错误 ACP session | 待批时用随机 `acpSessionId` 调 approve → `ok:false`，错误 `Permission is stale or belongs to another session/turn`，权限仍 pending |
| 7 | 网页取消 | 点 **取消任务** → stopReason `cancelled`，pending 0，`pending.txt` 不存在 |
| 8 | stale ID | 取消后用旧 `requestId/turnId` approve → 同样 `ok:false` 拒绝 |
| 9 | 刷新一致性 | 刷新前后 plugin ID / ACP ID / seq(43) / 计数(prompts 4, tools 3, chunks 11) / `allowed.txt`(11B, mtime 1795149376104.3828) 全部相等 |
| 10 | 刷新后续问 | 发送 "Reply exactly REFRESH_CONTINUED…" → `REFRESH_CONTINUED`，`end_turn`；最终可见性见截图 12（state archived / Session closed by user） |
| 11 | 官方路由（只读） | advertised 命令 86 条，含 `usage`、`session`、`model`；**只核查未执行**，未改模型/权限/计费 |

补充：全程无 shell 工具请求被批准；`allow_all` 保持 `off`，未使用自动全批；浏览器 console 无错误。

### 2.5 证据

- `evidence/work-web-acceptance.json`（22 KB，已递归剔除 `_meta`/token 类字段；机械扫描 0 命中）
- `evidence/preview-notice.json`
- `evidence/replay-final-visible.json`（最终可见性回放记录）
- 截图 13 张：`evidence/screenshots/00-native-preview-notice.png` … `12-final-continued-visible.png`（12 为最终可见性补拍，11 为流式时序截图）
- 脚本：`probe/web-acceptance.mjs`（主验收）、`probe/web-notice.mjs`、`probe/web-close-all.mjs`、`probe/web-replay-final.mjs`

### 2.6 工具链与隔离处理

| 工具 | 状态 |
|---|---|
| dsh | `/home/zzl/.local/bin/dsh` `0.2.2-rc.1` |
| node / npm / pnpm | v26.10.0 / 11.19.1 / 11.9.0 |
| Playwright | 任务内隔离安装 `1.63.0-alpha-2026-08-31`（与缓存 chromium 同源） |
| Chromium | `~/.cache/ms-playwright/chromium_headless_shell-1208`（145.0.7632.6） |
| 系统库 | 缺 `libnspr4/libnss3/libasound2`；从 Ubuntu 包**解包到任务内** `.runtime/syslibs`，以 `LD_LIBRARY_PATH` 加载，未改系统/共享 runtime |

### 2.7 观察项（报 NAS，非阻断）

1. 拒绝场景的 permission `toolCall.title` 为空（allow 场景为 "Create file"）；网页会退化为显示 toolCallId，建议 pending 展示时回退到工具名/rawInput。
2. `config_option_update` 的 model 选项里出现两条重复 `auto`（上游 CLI 数据），插件无需处理。
3. 未登录 DSH 的独立实例会弹 `Get started`（Add API Key / Sign in）门，属 DSH 自身 onboarding，与 Copilot 插件无关；Escape 可绕过。
4. 产品 bundle 的 `/usage`、`/session`、`/model` 命令仅由 CLI advertised，面板未提供入口；本轮按要求只读核查，未执行。

### 2.8 未证明 / 边界

- session/new + 回复成功仍**不代表**具体订阅套餐/额度/计费归属。
- 未使用 Magpie / BYOK；未改现有计费；未读取或输出任何 token/凭据正文。
- 未执行 `/usage`、`/model` 等会改变状态或产生计费解读的命令。
- 本轮未改产品代码；未重启 production DSH（`https://work.xbugs.site/` 未受影响）。

### 2.9 运行元数据（URL / PID / job / stop）

| 项 | 实测值 |
|---|---|
| 实例 URL | `http://127.0.0.1:3208/`（访问 token 未写入证据/报告） |
| 进程 | PID `3040511`，`node .../@deepseek-ai/dsh/lib/bin.js copilotacp --host 127.0.0.1 --port 3208 --no-open` |
| 托管 job | 回放实例 `bash-9b660793f3f449c0`；主验收 `bash-70791070cbd3423b`；Preview Notice 重放 `bash-0b2c028930e34d98` |
| 启动 / 停止 | 2026-11-20 12:42:33 / 12:43:27 (+08:00) |
| stop 方式 | `job_kill`；3208 已释放，无 dsh / copilot / chromium 残留 |
| 验收会话 | plugin `2b4777f8-5ddb-47b7-83f5-8b72ce17a4d5`，ACP `7e84f089-83b9-4632-9b19-6b2d8dd8cb69` |

### 2.10 已 advertised 只读 usage / provider 来源

- advertised 命令 86 条（来源 `session/update available_commands_update`，持久化在 `.runtime/copilot-state/display.jsonl`），明确包含 `usage`、`session`、`model`；**只读核查名称/描述，未执行任何命令**，未改模型/权限/计费。
- provider 来源：官方 CLI `/home/zzl/.local/bin/copilot` `1.0.114`，authMethods 仅 `copilot-login`（复用既有登录，无 env var 方式）；隔离 DSH profile 未配置任何 LLM provider（`Get started` 门用 Escape 关闭）；bundle config 为实际 CLI + `--acp --stdio`，无 Magpie/BYOK。
- `providers.json` 仅查存在性：`~/.copilot/providers.json` 与 `~/.config/github-copilot/providers.json` **均不存在**；未读取任何配置或凭据正文。
- 真实模型 `claude-sonnet-5.5` 来自 CLI 的 `config_option_update`，页面详情显示一致。

### 2.11 最终可见性补拍（截图时序修正）

- NAS 指出 `11-refresh-continued.png` 是流式进行中截图（仍显示 running 与用户提示），JSON 虽已证明回复正确。
- 修正方式：任务内实例重启后**只读回放**同一会话（display.jsonl），**未发送新 prompt、未重跑任何写入**；等待 DOM 中 Copilot 行实际出现 `REFRESH_CONTINUED`，且状态为 `archived`（页面显示 `Session closed by user`、`本轮结束 · end_turn`）后截取 `12-final-continued-visible.png`。
- 回放时 snapshot：seq `49`、prompts `5`、chunks `13`、tools `3`（相对刷新点 43/4/11 的增量正是 REFRESH_CONTINUED 这一轮）。
- 结论：JSON 与 DOM 一致，截图 12 为最终可见性证据。

---

## 3. 文件树（本任务）

```
dsh-copilot-acp-validation/
├── REPORT-WORK.md
├── package.json / pnpm-lock.yaml
├── .dsh-home/                      # 专用 DSH_HOME（profile copilotacp）
├── .runtime/
│   ├── nas-transfer/dsh-copilot-acp-0.1.1.tgz
│   ├── bundle-0.1.1/               # 只读解包检查
│   ├── copilot-workspaces/         # ACP 会话工作区（allowed.txt 证据）
│   ├── copilot-state/              # 插件 display.jsonl
│   ├── syslibs/                    # 任务内 Chromium 依赖库
│   └── dump-initial.txt / dump-composed.txt
├── evidence/
│   ├── work-official-probe.json
│   ├── work-web-acceptance.json
│   ├── preview-notice.json
│   ├── replay-final-visible.json
│   └── screenshots/00..12.png
├── probe/
│   ├── work-probe.mjs
│   ├── web-acceptance.mjs
│   ├── web-replay-final.mjs
│   └── ...
└── node_modules/                   # @agentclientprotocol/sdk 2.8.0、playwright
```

## 4. 下一步

等待 NAS 对 2.7 观察项的确认；如需复测，按本报告命令重建 `DSH_HOME` + 3208 实例即可（证据与脚本可重放）。
