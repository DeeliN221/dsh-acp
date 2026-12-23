# dsh-acp — 把 ACP 系的 coding agent CLI 接进 DSH 主聊天

把 GitHub Copilot CLI、Google AGY 这类 coding agent CLI 以 ACP（Agent Client Protocol）接进 DSH 主聊天：CLI 保留自己的登录、模型、工具与隐藏上下文，DSH 只提供会话壳——用起来等同于在终端跑官方 CLI，而不是调用模型 API。DSH 不注册 LLM adapter、不转发订阅令牌、不新增聊天面板。

## 工作方式

- 已由官方 CLI 报告的模型出现在现有模型选择器里；选中后 DSH 绑定引擎与工作目录，在该设备启动官方 CLI，并以 ACP（stdio）驱动它。
- 回合、流式输出、工具行、逐次审批与停止全部复用现有主聊天：订阅回合发布原生会话事件，因此没有独立面板。
- 登录、模型、工具与隐藏上下文都留在 CLI 侧；DSH 不提取、不复制、不转发凭据。没有认证时目录显示待登录，不伪造模型、不回退到 API。

## 安装与配置

要求 Node ≥24 和包含外部 Agent driver 契约的维护核心。通过 DSH bundle 安装并在 profile 中启用。Host 入口 id 与浏览器注册 id 均为 `dsh-acp`，由它提供 `externalAgents` 服务。

必填配置（均为绝对路径）：

- `workspaceRoot`、`stateDir`：专用目录。`stateDir` 含私有消息、回复与工具参数，不得公开。
- `ownerIdentity.userId`、`ownerIdentity.device`：本机 owner；保持稳定，持久映射会钉住 owner。
- `engines.<engine>.executable` 与 `args`：已验证的官方 CLI 路径；默认参数 `agy` 为 `[acp]`、`copilot` 为 `[--acp, --stdio]`。
- `engines.<engine>.home`：该 owner 在本机使用的官方 CLI HOME；不复制也不导出凭据。
- `engines.<engine>.env`：仅在启动器依赖 `/usr/bin/env node` 或需要代理变量时显式给出；只转发基础环境白名单，token 与模型 API 变量一律排除。
- 可选：`policyFile`、`catalogTtlMs`、`closeDiscoveryAfterRead`。

官方登录由用户自己在 CLI 中完成；安装与配置见 `examples/`，占位符必须换成各设备实际值。

## 模型可见性策略

包内 `family` 正则只是基线过滤，不是部署设置——包是构建产物，写进去的策略会在下次构建时丢失。策略应声明在 profile 里，位于包外、升级不丢：

基线只放行引擎自己公布的模型（`agy`、`copilot` 都是如此），不按厂商写死家族：agy 1.5.20 起除 Gemini 外还公布转售的 `claude-opus-5-5` / `claude-sonnet-5-5`，`copilot` 同样混有 Claude/GPT/Gemini。**引擎没公布的模型不会出现在目录里，插件也不伪造**（例如 Antigravity 的 Nano Banana 图像模型只在 CLI 内部的图像工具里用，不在 ACP 模型清单中，因此选不到）。要隐藏某个已公布的模型，用下面的策略：

```yaml
engines:
  copilot:
    models:
      deny: ["haiku", "*fable-5"]      # 大小写不敏感的通配，子串匹配
      allow: ["sonnet", "opus"]        # 非空时只保留这些
  agy:
    models:
      deny: ["*orchestrator*"]
policyFile: /mnt/shared/dsh/model-policy.json   # 可选，优先于上面的列表
```

匹配对象是 `"<modelId> <displayName>"`，`*` 是唯一通配符，deny 优先于 allow。`policyFile` 是 JSON（`{"engines": {...}}`），每次刷新模型目录（设置 → 刷新模型列表）重新读取，改完无需重启；文件缺失或无效不会清空目录，最后一次有效策略继续生效。

## 模型选择边界：引擎模型不在原地执行

引擎模型是 **ACP 会话**的模型，不是本机的 LLM 路由（`listModels()` 恒为空），原生会话执行不了它。所以从普通会话里选中引擎模型只有两种结果：

- **新开一个引擎会话**：返回 `{ selected, sessionId }`，源会话的可见历史交接过去。**调用方必须采纳这个 `sessionId`**：网页选择器会切到新会话；做不到的渠道客户端（例如 dsh-im `/model` 只重读原会话的模型）会看到“模型切换失败”。这类客户端不应把 `acp:*` 分组放进会话内模型列表；要保留的话，至少要在 `sessionId` 与请求会话不一致时提示“该模型会新建 ACP 会话”。
- **拒绝，并给出可行动的错误**：会话没有工作目录、引擎没公布该模型（可见性策略或未登录）、引擎会话建不起来、或当前回合还在跑。

拒绝不再落到泛化的“模型切换失败，请稍后重试。”：插件抛出带稳定 code 的 Remote failure（结构化 `isDSHRemoteError` 标记，Host 核心与网关原样透传）。浏览器按 `code: message` 显示，渠道客户端按 code 映射自己的文案：

| code | 含义 | 客户端应呈现 |
| --- | --- | --- |
| `acp/selection-busy` | 上一回合未结束 | 等回合结束或先停止再切换 |
| `acp/model-requires-engine-session` | 只能由引擎会话执行，而当前会话无法换成引擎会话（如没有工作目录） | 换一个对话，或改选本机模型 |
| `acp/model-unavailable` | 引擎未公布该模型（可见性策略隐藏或订阅未登录） | 刷新模型列表；先在官方 CLI 完成登录 |
| `acp/engine-unavailable` | 引擎会话没建起来，或引擎没有接受这次切换 | 检查该设备 CLI 的登录与运行状态后重试 |
| `acp/switch-attachment` | 待切换后的第一条消息带附件，引擎会话无法携带 | 移除附件后发送，或选回原引擎 |

渠道客户端要按 code 映射自己的文案；**未映射的 code 会落到客户端自己的通用兜底**（dsh-im 5.11.2 只识别 `agent-busy`、`session-not-found`、`session/model-unavailable`、`model-selection-mismatch` 等少数 code，因此还需补一层映射，或改成采纳 `sessionId`）。

由此得到的三条保证：失败时**源会话保持原模型**，绝不会被写进一条本机执行不了的引擎路由；引擎路由**不进原生模型目录**，部署默认模型与新建普通会话都不受影响；目录里的引擎模型行带 `ACP 引擎` 标签和描述，网页选择器与 IM `/models` 都会显示，选之前就能区分。

## 双向派发子任务

两端都需要配套的 Host 和已登录的本机 CLI。以下配置属于 Host，单独启用 `dsh-acp` 不会授权派发。

1. 在 `tool-subagent` 的 `spawn` 实例上保留工具名 `subagent`，开启 `modelSelection: true` 和 `modelDiscovery: true`。同一作用域只由一个实例注册 `list_subagent_models`。
2. 在 `subagent-model-selection-settings` 中设 `enabled: true`（默认关闭），将允许的 `{ provider, model }` 精确组合加入 `allowedModels`。向 CLI 派发用 `acp:agy` 或 `acp:copilot` 和引擎实际公布的模型 ID，反向派发用原生提供方和模型 ID。两端都受 Host 的深度和并发限制。

### DSH → ACP

用 `list_subagent_models` 查询可用模型，再用 `subagent` 传入 `provider`、`model`、`description` 和独立的纯文本 `prompt`。CLI 在父会话的工作目录执行一轮，不继承对话历史，也不注入反向派发工具。不支持 `subagent_fork`、子智能体预设或 `reasoning_effort`。模型不可用时派发失败，不回退到原生模型。

CLI 在 DSH 原生沙箱外运行。只有父会话的审批策略为 `never` 且沙箱模式不属于 `read-only`、`workspace-write` 时，插件才自动允许 CLI 的单次权限请求。其余请求交给父会话审批，仅接受单次允许。

工具先返回名称，结束后父会话收到完成通知，回复取自本轮助手文本。父会话记录外部任务及状态，没有可点击的本地子会话。已启动的任务独立运行，停止等待不会取消它。主控开放 `interrupt_agent` 时可按名称终止。外部任务不支持通过 `send_message` 追加指令或恢复，重试需重新派发。

### ACP → DSH

CLI 需支持 ACP 会话传入的 HTTP MCP 服务和授权请求头。插件为每个 ACP 主会话在 `127.0.0.1` 开设独立的 `dsh-native-subagents` 服务。只有能使用对应工具的根会话可通过 `list_native_routes` 查询原生路由，再调用 `start_subagent(provider, model, task)`。父身份由连接绑定，不能指定其他父会话、外部模型或 `fork`。

原生子任务接收独立文本（最多 20,000 个 UTF-16 代码单元）。调用等待结果，直接向 CLI 返回拼接后的文本（最多 32,000 个代码单元），不另发父会话完成通知。取消 MCP 请求或关闭桥接会请求释放任务。桥接不提供追问或单独的停止工具，停止不会撤销已完成的操作。

**本机数据**：任务和结果会进入相应的 CLI 或模型服务。插件只在内存中传递桥接地址和临时令牌。`stateDir` 下的绑定、显示记录和诊断可在任务结束后保留，CLI 也可能在自己的 HOME 保存历史和配置。请限制这些目录的访问权限。

## 兼容性

- DSH peer 范围为 `>=0.2.3-alpha.3 <0.3.0`。向 ACP 派发需要 Host 支持 `subagents.registerProvider` 和外部模型选择。反向派发还需要 `listAuthorizedModels`、`startAuthorizedActivation` 及管理器的 `setMcpServers`。版本豁免无法补齐缺失的接口。
- Node 24+；SDK 固定 `@agentclientprotocol/sdk@2.8.0`。
- Host 必须传入带 `createScope(key)` 与 `agentEvents(agent)` 的 `AgentDriverInput.runtime`；driver 只用这两者，不持有自己的 scope/agent 副本。缺这些接口的旧 Host 会在创建会话时被拒，早于任何 scope 或 CLI 启动；版本号相同也不等于契约满足。
- 新版 Host 通过 Session 自身写入 ACP 记录，独立安装解析到另一份 peer 也能持久化。旧版 Host 使用 peer 提供的写入函数，若出现 `Receiver must be an instance of class Session`，会在 `diagnostics.jsonl` 记录一次。

## 行为与限制

- **模型**：同一引擎内切换模型或思考档位等待 ACP 确认；引擎公布的档位随模型目录显示在网页的推理等级菜单，未确认的档位不会记为已切换。延迟到第一条消息的跨引擎选择会保留已选档位。切到另一订阅（或从订阅切回本机模型）时，Host 支持 `externalPromptHandoff` 且调用方带 `defer`（网页选择器会带）就只记录这条待切换选择，不立刻建会话；第一条消息发送时才建立引擎会话（保留可见历史，外部 CLI 自行维护执行上下文），并把这条消息交给它。切回原引擎或本机模型前没发送，就什么都不建。引擎会话记录直接来源会话 ID，空白来源也保留这条记录；建立失败时不会在侧栏留下第二条对话。
- **切回原生模型**：用 Host 的原生入口在同一工作区创建普通会话并选择模型。目标使用原生默认权限和 Agent 预设，首次原生回合之前仍可选择预设。原 ACP 会话保留完整记录。有可见历史时，新会话只在原生上下文队列加入一条交接摘要（最多 6000 字符），供下一次提示使用。原文节录导出到 `<stateDir>/handoffs/<会话>.md`，摘要附来源会话 ID 和按需读取路径。日志记在 `diagnostics.jsonl`（`stage: continue-on-native`）。源 ACP 会话没有任何可见历史时不值得保留，切回后随即归档，侧栏不会留下多余的空白对话。
- **输入**：支持文本；仅在绑定引擎的 ACP `initialize` 声明 `promptCapabilities.image` 时支持图片；不支持文件输入。DSH 侧上下文（`Agent.inject` 排队的内容、`agent/pre-step` 上记忆召回等中间件返回的消息）在**下一轮 prompt 前置合并**注入，不打断回合；合并条数与字符数写 `plugin:acp/diagnostic`（`kind: "prompt-context"`）留痕。
- **与内部智能体对齐**：新 ACP 会话沿用来源会话的 DSH 预设（未记录时用默认预设），恢复的 ACP 会话在 Agent 创建时补齐同一预设；工作区指令、技能目录、时间与记忆召回等由同一套预设中间件注入，工作区指令与技能目录按原文执行，记忆/通知仍标记为数据。技能目录中的技能通过 `dsh-native-subagents` MCP 的 `dsh_skill` 工具加载；AGY/Copilot 自己的系统提示词、内置工具与内置技能仍由各自 CLI 保留，DSH 不替换，也不改写其系统提示词。
- **插话**：不是回合内 steering——取消当前回合后把插话与原指令合并重发一次（已产生工具副作用时只重发插话）；重发前按下停止则不再发送。
- **审批**：每次请求一次性审批，无永久允许；绑定 owner/设备、会话、回合与 request，取消、终结或过期即失效；审批等待 30 分钟，取消宽限 30 秒。
- **会话**：浏览器刷新重连现有 Host 进程、不重发 prompt；归档释放 CLI 进程并保留只读历史。
- **断联/重启续跑**：Host 重启、CLI 进程退出或连接断开后，同一个 DSH 会话仍可继续发消息（`readonly` 只表示工作区归档）。下一轮 prompt 自动重建外部进程：引擎在 `initialize` 声明 `loadSession` 时先 `session/load` 复用引擎侧会话（`session_resumed.via="load"`，`acpSessionId` 不变）；引擎不支持或该上游会话已失活时新建引擎会话，并把**结构化交接摘要**注入（`resume_failed` → `session_resumed.via="new"` → `history_injected`）：摘要在 6000 字符硬预算内只保留目标、已定决策与约束、关键产物路径、未决项、下一步，超限带显式截断标记；原始对话（含工具行）导出到 `<stateDir>/handoffs/<会话>.md`，摘要里只给路径，引擎需要时自己读取。摘要生成失败、导出失败或引擎拒收都降级为最小摘要/丢弃注入并写诊断，不会让会话不可用；`session/load` 路径从不注入。首次注入后不再重复，`plugin:acp/diagnostic` 记录 `continuation-summary` 与 `session-resumed`。
- **失败**：可分类失败给出一手文案，兜底附 120 字内已脱敏的首因；每次失败向 `<stateDir>/diagnostics.jsonl` 追加 `{"at","stage","cause","code"}`，凭据与绝对路径会被脱敏。认证类失败仅在尚无可见输出、无工具调用且无权限请求时重试一次。
- **边界**：工作目录与逐次审批不是 OS 沙箱；只有 owner 浏览器可执行外部 Agent，远端主体会被维护核心拒绝；CLI stderr 不持久化。

## 源码与构建

- 源码、测试与脚本都是 TypeScript（`src/*.ts`、`test/**/*.ts`、`scripts/*.ts`），只有浏览器入口 `src/mainchat-client.js` 保持 JS（浏览器不能执行 TS）；运行时不需要预编译——`node` 直接跑 `.ts`（Node 24 类型擦除），测试也直接跑源码。
- `npm run typecheck`：`tsc --noEmit` 两个工程——`src` 用 strict（`tsconfig.json`），`test`/`scripts` 用宽松档（`tsconfig.test.json`，逐步收紧）。
- `npm run build`：esbuild 把入口打成 `dist/mainchat-host.js`（peer 外置），供 `npm pack` / 私有 registry；`dist/` 不入库。

## 验证

- `npm test`：协议、策略、续跑/注入与双向派发测试；stdio fixture 是合成协议回归（`--load-session` 覆盖引擎侧复用路径），不代表官方模型生成。
- `npm run test:integration`：原生驱动、事件与历史一致性检查；所需核心 peer（`@deepseek-ai/dsh-*`）已列入 devDependencies，在公开 registry 上可用的宿主版本和本项目预期的 DSH API 一致时可运行。
- 真实验收（官方 CLI 生成、截图、逐设备报告）不在仓库内，由部署方执行。

## 发布打包

- `npm pack` 直接打 npm 包（`prepack` 先 `npm run build` 产出 `dist/`）；浏览器入口是 `src/mainchat-client.js`（`exports["./client"]`）。
- `npm run release:package -- --out <新目录> --core <core 产品目录> --esbuild <esbuild lib/main.js 绝对路径> --commit <sha>`：从冻结提交在隔离目录构建（输出目录已存在则失败），产物是候选，需真实 Agent 走查后才可发布。

## 改名迁移（0.3.0）

0.3.0 起仓库名、包名、cordis 入口 id、浏览器注册 id 统一为 `dsh-acp`（旧名：仓库/包 `dsh-copilot-acp`、bundle 入口 `dsh-unified-acp`、部分设备实例 id `dsh-subscription-models`）。升级时需要：

- 把 profile 中指向旧 addon 的条目改为新 addon 路径与新 id，或 `disabled: true`；
- 旧 addon 目录保留作回滚点，Host 重启后新入口才生效；
- 浏览器注册 id 同时变化，页面需刷新一次。

## 许可

本插件的原创部分采用 [MITNC-1.0](LICENSE)。第三方组件沿用各自的许可证。
