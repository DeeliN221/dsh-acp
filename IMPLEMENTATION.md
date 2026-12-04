# 实现契约

供维护者阅读的模块职责、会话语义与已知限制；安装、配置与行为说明见 README。

## 模块

- `src/mainchat-host.ts`：完整的 External Agent service。实现 core 的 `externalAgents` 服务、模型目录与真实模型选择；不注册 LLM adapter。
- `src/acp-driver.ts`：完整的 `AgentDriver`。复用核心的 writer/publication/disposal，自己驱动 ACP 与 durable inbox，并把订阅回合发布为原生会话事件；原生 DSH 模型循环不启动。
- `src/unified-manager.ts` / `src/engines.ts`：身份、设备、引擎与 cwd 的固定绑定，模型目录过滤与 ACP 协议确认。
- `src/permission-policy.ts`：从会话持久日志读取 `approval/policy` 与 `sandbox/mode`，决定 CLI 自身工具请求的审批方式。
- `src/tool-map.ts`：把 ACP `tool_call` / `tool_call_update` 映射为原生 `tool/call` / `tool/result`，工具名按 ACP kind 映射到 `bash`/`read`/`edit`/`write`/`grep`。
- `src/history.ts`：跨引擎续接时迁移用户可见历史，剔除引擎绑定记录（执行绑定、模型确认、ACP 会话与审批日志、排队输入、旧请求头与模型选择）。
- `src/subscription-messages.ts`：失败归因、一手文案与 `<stateDir>/diagnostics.jsonl` 记录。
- `src/mainchat-client.js`：浏览器入口，注册一个空插件——订阅回合已发布原生事件，主聊天渲染器接管全部行，无独立视图。

## 会话与审批

- 绑定记录 owner/设备、DSH 会话、引擎、模型与 cwd；目录来自 CLI 的 ACP `initialize` 报告，经策略过滤后进入模型选择器。
- 订阅回合发布原生事件：`assistant/message`、`tool/call`、`tool/result`、`turn/end`；工具调用先提交其前导文本并另起 step，重放顺序与原生回合一致。`turn_finished.usage` 归一化写入 assistant 消息，`usage_update.size` 写入 `request/context.contextWindow`。
- 同引擎内切换模型等待 ACP 配置确认；跨引擎切换由 Host 新建 DSH 会话，写入可见历史 fork seed，并在聊天流插入可见提示——新上游 ACP 会话从空上下文开始。
- 审批请求绑定 owner/设备、DSH id、ACP id、回合与 request；取消、终结或过期即失效；不提供永久允许。`approval=never` 且沙箱无写限制时自动允许单次请求，`ask` 或受限沙箱仍走原生审批；审批桥接失败只拒绝该次调用。
- Host 重启后映射与显示日志保留，外部会话变为只读归档；新建会话才执行新输入。归档会释放 CLI 进程。
- 认证类失败仅在失败回合尚无可见输出、无工具调用且未发生权限请求时重试一次；重试由 CLI 自行刷新凭证，没有提前续期。

## 已知限制

- 文件输入、真正的回合内 steering、DSH 上下文/工具/记忆自动注入、ACP `plan` 卡片、订阅实时余额均未实现；计费倍率不能当余额。
- 隐藏上下文（系统提示、记忆、技能）不跨引擎迁移，新上游 CLI 不接收旧上下文。
- ACP 宣称的 resume 能力不等于重启后可续跑。
- 工作目录与逐次审批不等同 OS 沙箱。

## 验证

- `npm test` 覆盖协议、模型策略、失败归因、审批绑定与浏览器入口，是唯一可在干净 clone 中独立运行的回归（测试源码同样为 TypeScript，`tsconfig.test.json` 宽松档逐步收紧）。
- `npm run test:integration` 校验原生驱动、事件与历史一致性；三个脚本从包名 import 核心 peer（`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-session`），必须在该核心的依赖环境下运行，裸 clone 会 `ERR_MODULE_NOT_FOUND`。
- 合成 stdio fixture 只用于协议回归，不能算官方模型验证；真实官方生成与逐设备验收由部署方执行。
