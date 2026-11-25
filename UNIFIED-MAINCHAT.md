# 统一主聊天 ACP 候选

2026-11-23，接续0.1.1原型，不替代历史验收报告。本文件描述0.2.0候选实现；整体验收结果以 随交付提供的私有验收报告 为准。

## 用户流程

从现有主聊天的模型选择器选择已由官方CLI报告的Gemini或Claude。后台分别绑定AGY或Copilot，创建同工作区的新会话，用户继续使用原有输入、消息流、审批和停止入口。引擎内切换模型由真实ACP配置RPC确认后更新选择；跨引擎创建新会话并保留来源，不迁移隐藏上下文。

没有认证时目录显示待登录，没有伪造型号或回退到API。当前MVP接受文字输入；图片、文件、steering和DSH上下文自动注入明确不支持。队列输入仍是独立回合。CLI自己的工具保持在其运行设备执行；DSH逐次审批不等同于OS沙箱。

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

本次没有实现跨执行引擎上下文迁移、服务重启后恢复或自动注入 DSH 工具/记忆/技能。当前仅支持文字；订阅实时余额也未由当前目录契约提供，不能将计费倍率当作余额。隐藏技术说明不代表这些能力已经对齐。工具审批仍逐次请求，允许/拒绝/取消的绑定和失效规则不变。
