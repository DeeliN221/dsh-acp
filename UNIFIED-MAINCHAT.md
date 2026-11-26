# 统一主聊天 ACP 候选

2026-11-23，接续0.1.1原型，不替代历史验收报告。本文件描述0.2.0候选实现；整体验收结果以 随交付提供的私有验收报告 为准。

## 用户流程

从现有主聊天的模型选择器选择已由官方CLI报告的Gemini或Claude。后台分别绑定AGY或Copilot，创建同工作区的新会话，用户继续使用原有输入、消息流、审批和停止入口。引擎内切换模型由真实ACP配置RPC确认后更新选择；跨引擎创建新会话并保留来源，不迁移隐藏上下文。

没有认证时目录显示待登录，没有伪造型号或回退到API。当前接受文字与图片输入：仅在绑定引擎的 ACP `initialize` 声明 `promptCapabilities.image` 时才发送图片，否则在发送前拒绝。文件输入和 DSH 上下文自动注入明确不支持；插话以「取消当前回合 + 合并原指令重发一次」实现，不是真正的回合内 steering。队列输入仍是独立回合。CLI自己的工具保持在其运行设备执行；DSH逐次审批不等同于OS沙箱。

## 包与核心契约

- `src/mainchat-host.mjs`：真实完整Agent service，通过可选核心`externalAgents`贡献目录与真实选择；不注册LLM adapter。
- `src/acp-driver.mjs`：完整AgentDriver，复用核心writer/publication/disposal，自己驱动ACP与durable inbox；原生DSH模型循环不启动。
- `src/unified-manager.mjs` / `src/engines.mjs`：固定身份/设备/引擎/cwd和DSH/ACP映射，目录过滤及协议确认。
- `src/mainchat-client.js` / `dist/client.js`：只向已有主聊天注册工具业务节点，没有独立侧栏面板。实际diff仅在CLI返回时显示。
- 原`src/host.mjs` / `src/client.js`仅保留历史原型源码；当前默认入口不再加载它们。
- 需要随附维护fork补丁。只有Agent factory的旧核心不满足契约，缺driver注册接口会激活失败，不能把本bundle单独装进生产旧版本树。

## 会话与审批

本期刷新依赖原生Session事件序号与Host存活进程重接，不重发prompt。Host重启后映射/显示日志保留，外部会话只读归档；新建会话后才执行新输入。没有将ACP load/resume能力声明冒充实现。

部署明确配置`ownerIdentity`与CLI HOME。MVP仅owner浏览器可发起外部执行。每条审批绑定owner/设备、DSH ID、ACP ID、回合和request；取消、终结或过期后失效；永久允许不提供。CLI只收到基础环境白名单，不传DSH token/BYOK/API key。不会提取、复制登录凭据；最终登录由用户本人完成。

## 验证与构建

`node scripts/build.mjs`构建主聊天客户端，`node --test test/*.test.mjs`验证独立模块。stdio fixture只用于协议回归，不能算官方模型验证。`test/mainchat-mock-agent.mjs`仅供隔离主聊天浏览器验收：型号和回答明确包含Synthetic标识，允许文件写入只发生于隔离工作目录。

核心要求为包含439e53fda的维护版0.2.3；具体配置与当前验证范围见README。官方AGY登录由用户完成，模拟测试不计为官方生成。生产安装由部署owner执行。


## 2026-11-25 订阅体验候选

主聊天不再插入固定的来源/恢复说明；外部会话映射仍保存在诊断记录中。模型列表保留真实订阅名，并说明跨订阅切换将新建对话、原对话保留。登录、额度、限流、连接和审批失败使用说明问题及下一步的短文案，不向普通用户回显内部协议错误。

Copilot 已证实的固定重试通知仅在完整文本精确匹配、没有 messageId、尚未输出正文且后续收到有 messageId 的正文时，移入 plugin:acp/diagnostic。原始订阅日志仍保留；不重发请求、不新增 toast，也不把这类短暂状态逐条播报。无编号合法正文、带编号引述、用户明确引用、其它引擎以及缺少确认边界的内容保留。

本次没有实现跨执行引擎隐藏上下文迁移、服务重启后恢复或自动注入 DSH 工具/记忆/技能。本段为当时状态，图片支持见末节；订阅实时余额也未由当前目录契约提供，不能将计费倍率当作余额。隐藏技术说明不代表这些能力已经对齐。工具审批仍逐次请求，允许/拒绝/取消的绑定和失效规则不变。

## 2026-11-26 原生呈现与权限对齐

订阅回合改为发布原生会话事件，不再注册独立的工具节点：`tool_call` 映射为 `tool/call`，`tool_call_update` 映射为 `tool/result`，工具名按 ACP `kind` 映射到 `bash`/`read`/`edit`/`write`/`grep`，因此复用主聊天现有工具行、状态、参数与结果展开。工具调用会先提交其前导文本并另起 step，历史重放顺序与原生回合一致；`turn_finished.usage` 写入 assistant 消息，回合尾恢复 token 统计；`stopReason: cancelled` 记为 aborted（user），不再显示为正常完成。工具结果文本由 ACP `content`/`diff` 转换，未知 `kind` 使用中性通用行，不显示引擎来源。

权限按会话预设执行：宿主折叠 `approval/policy` 与 `sandbox/mode`，当预设为 `never` 或 `danger-full-access` 时自动允许 CLI 的单次权限请求，不再逐次弹审批；`ask` 预设仍弹原生审批。审批请求携带 `callId`，与已呈现的工具行关联。审批桥接失败或超时只拒绝该次调用，不再取消整个回合。审批等待由 120 秒延长到 30 分钟，取消宽限由 5 秒延长到 30 秒，避免用户暂离页面被记为“用户取消”或进程被强制终止。

仍未对齐：跨引擎隐藏上下文迁移、宿主重启后恢复、文件输入、DSH 工具/记忆自动注入、实时余额；ACP 的 `plan` 更新仍不映射为原生计划卡。

## 2026-11-26 跨引擎续接

会话的执行引擎由核心持久绑定且不可变更，因此「订阅模型 ↔ 原生模型」互切不再要求用户手动新建对话：选择不同引擎的模型时，Host 在后台新建一个目标引擎会话，把当前对话的可呈现历史（用户消息、助手消息、工具调用与结果、权限与标题）迁移过去并补上收尾事件，前端据返回的会话标识自动切换。用户看到的是同一段对话继续，无需关心引擎分叉。

迁移会剔除引擎专属记录（执行绑定、模型确认、ACP 会话与审批日志、排队输入、旧请求头与模型选择），只保留与引擎无关的消息与工具行；未闭合的回合由 fork 收尾逻辑补上 tool/result 与 step/turn 结束事件。旧会话保持只读，长期可查。

仍未对齐：切换瞬间的流式位置、跨引擎隐藏上下文（系统提示、记忆、技能）不迁移，只迁移用户可见历史；同一会话内的引擎热切换仍需核心解除执行绑定不可变约束。


## 2026-11-26 图片、插话与凭证口径（以真实证据为准）

- **图片**：Host 复用已准入的 durable attachment，经 attachment service 读取字节后转换为 ACP `image` block；引擎未声明图片能力、媒体类型不在 PNG/JPEG/WebP/GIF 内或附件读取失败时，在发送前给出用户可见拒绝，不伪造支持。本仓库测试覆盖转换与拒绝路径；本机两份现网 ACP `initialize` 均声明 `promptCapabilities.image=true`，但本次接管未使用官方订阅账号做真实图片生成验收。
- **插话**：不是回合内 steering。驱动发出 abort 后把插话与原指令合并为一条新 prompt 重发且只重发一次；已流出的部分输出保留为 interrupted 尝试。合并文本与取消行为由 `test/acp-driver.test.mjs` 覆盖。
- **权限取消**：取消或审批请求过期只让该次 CLI 调用失效，不再把整回合判为用户取消；审批桥接失败只拒绝该次调用。`never`/`danger-full-access` 预设自动允许单次请求，`ask` 仍弹原生审批。绑定规则与失效规则不变。
- **用量与上下文**：`turn_finished.usage` 归一化为原生 token 桶写入 assistant 消息；引擎 `usage_update.size` 写为 `request/context.contextWindow`，客户端上下文占用与 TPS 从同一批原生事件推导。缓存读写保持独立，不把计费倍率当余额。
- **凭证**：只在 401、unauthorized、token/credential expired 等续期竞态失败后重试一次；重试由 CLI 自行刷新凭证，**没有实现提前续期或主动刷新 token**。登录要求类错误（authentication required / 待登录）不重试，直接向用户呈现。
- **模型目录**：不添加、不伪造任何模型或能力；上游 OpenAI/Codex/GPT 目录未在本仓库改写。跨引擎切换只迁移用户可见历史，隐藏上下文不迁移，旧会话保持只读。
