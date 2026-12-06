# 实现契约

供维护者阅读的模块职责、会话语义与已知限制；安装、配置与行为说明见 README。

## 模块

- `src/mainchat-host.ts`：完整的 External Agent service。实现 core 的 `externalAgents` 服务、模型目录与真实模型选择；不注册 LLM adapter。
- `src/acp-driver.ts`：完整的 `AgentDriver`。复用核心的 writer/publication/disposal，自己驱动 ACP 与 durable inbox，并把订阅回合发布为原生会话事件；原生 DSH 模型循环不启动。
- `src/unified-manager.ts` / `src/engines.ts`：身份、设备、引擎与 cwd 的固定绑定，模型目录过滤与 ACP 协议确认。
- `src/permission-policy.ts`：从会话持久日志读取 `approval/policy` 与 `sandbox/mode`，决定 CLI 自身工具请求的审批方式。
- `src/tool-map.ts`：把 ACP `tool_call` / `tool_call_update` 映射为原生 `tool/call` / `tool/result`，工具名按 ACP kind 映射到 `bash`/`read`/`edit`/`write`/`grep`。
- `src/history.ts`：跨引擎续接时迁移用户可见历史，剔除引擎绑定记录（执行绑定、模型确认、ACP 会话与审批日志、排队输入、旧请求头与模型选择）。
- `src/unified-manager.ts`：按身份+引擎隔离会话目录与绑定日志；`durableHandles()` 给 Host 重启后重挂可写句柄（不含事件投影），仅工作区归档的会话保持只读。
- `src/subscription-messages.ts`：失败归因、一手文案与 `<stateDir>/diagnostics.jsonl` 记录。
- `src/mainchat-client.js`：浏览器入口，注册一个空插件——订阅回合已发布原生事件，主聊天渲染器接管全部行，无独立视图。

## 会话与审批

- 绑定记录 owner/设备、DSH 会话、引擎、模型与 cwd；目录来自 CLI 的 ACP `initialize` 报告，经策略过滤后进入模型选择器。
- 订阅回合发布原生事件：`assistant/message`、`tool/call`、`tool/result`、`turn/end`；工具调用先提交其前导文本并另起 step，重放顺序与原生回合一致。`turn_finished.usage` 归一化写入 assistant 消息，`usage_update.size` 写入 `request/context.contextWindow`。
- 同引擎内切换模型等待 ACP 配置确认；跨引擎切换由 Host 新建 DSH 会话，写入可见历史 fork seed，并在聊天流插入可见提示——新上游 ACP 会话从空上下文开始。
- 审批请求绑定 owner/设备、DSH id、ACP id、回合与 request；取消、终结或过期即失效；不提供永久允许。`approval=never` 且沙箱无写限制时自动允许单次请求，`ask` 或受限沙箱仍走原生审批；审批桥接失败只拒绝该次调用。
- Host 重启后映射与显示日志保留，`readonly` 只由工作区归档决定；同一 DSH 会话继续发消息时会话自动续跑（优先 `session/load`，否则新建引擎会话并注入可见历史前导）。归档会释放 CLI 进程并删除映射。
- 可见历史前导只含 user/assistant 文本（工具行不复放，避免新进程无法核验的副作用），长度上限 24000 字符，成功后不再重复注入。
- `agent/pre-step` 中间件（记忆召回等）与 `Agent.inject()` 的排队内容在下一轮 prompt 前置合并，单轮上限 24000 字符；`plugin:acp/diagnostic` 记录 `prompt-context` 与 `session-resumed`。
- 认证类失败仅在失败回合尚无可见输出、无工具调用且未发生权限请求时重试一次；重试由 CLI 自行刷新凭证，没有提前续期。

## 已知限制

- 文件输入、真正的回合内 steering、ACP `plan` 卡片、订阅实时余额均未实现；计费倍率不能当余额。上下文注入只发生在下一轮 prompt 边界（ACP 无回合内通道），因此不打断正在进行的回合。
- 隐藏上下文（系统提示、记忆、技能）不跨引擎迁移，新上游 CLI 不接收旧上下文；可见历史续跑前导只覆盖 user/assistant 文本。
- `session/load` 可用性以引擎 `initialize` 声明为准；声明了仍失败的会话按"重建 + 历史前导"兜底，不锁只读。
- 工作目录与逐次审批不等同 OS 沙箱。

## 验证

- `npm test` 覆盖协议、模型策略、失败归因、审批绑定与浏览器入口，是唯一可在干净 clone 中独立运行的回归（测试源码同样为 TypeScript，`tsconfig.test.json` 宽松档逐步收紧）。
- `npm run test:integration` 校验原生驱动、事件与历史一致性；三个脚本从包名 import 核心 peer（`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-session`），由 devDependencies 提供，`npm install` 后即可运行。
- 合成 stdio fixture 只用于协议回归，不能算官方模型验证；真实官方生成与逐设备验收由部署方执行。
