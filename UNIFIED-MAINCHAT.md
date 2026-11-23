# 统一主聊天 ACP 候选

2026-11-23，接续0.1.1原型，不替代历史验收报告。本文件描述0.2.0候选实现；整体验收结果以 `/data/workspace/state/acp-unified-chat-20261122/REPORT.md` 为准。

## 用户流程

从现有主聊天的模型选择器选择已由官方CLI报告的Gemini或Claude。后台分别绑定AGY或Copilot，创建同工作区的新会话，用户继续使用原有输入、消息流、审批和停止入口。引擎内切换模型由真实ACP配置RPC确认后更新选择；跨引擎创建新会话并保留来源，不迁移隐藏上下文。

没有认证时目录显示待登录，没有伪造型号或回退到API。当前MVP接受文字输入；图片、文件、steering和DSH上下文自动注入明确不支持。队列输入仍是独立回合。CLI自己的工具保持在其运行设备执行；DSH逐次审批不等同于OS沙箱。

## 包与核心契约

- `src/mainchat-host.mjs`：真实完整Agent service，通过可选核心`externalAgents`贡献目录与真实选择；不注册LLM adapter。
- `src/acp-driver.mjs`：完整AgentDriver，复用核心writer/publication/disposal，自己驱动ACP与durable inbox；原生DSH模型循环不启动。
- `src/unified-manager.mjs` / `src/engines.mjs`：固定身份/设备/引擎/cwd和DSH/ACP映射，目录过滤及协议确认。
- `src/mainchat-client.js` / `dist/client.js`：只向已有主聊天注册工具与来源业务节点，没有独立侧栏面板。实际diff仅在CLI返回时显示。
- 原`src/host.mjs` / `src/client.js`仅保留历史原型源码；当前默认入口不再加载它们。
- 需要随附维护fork补丁。只有Agent factory的旧核心不满足契约，缺driver注册接口会激活失败，不能把本bundle单独装进生产旧版本树。

## 会话与审批

本期刷新依赖原生Session事件序号与Host存活进程重接，不重发prompt。Host重启后映射/显示日志保留，外部会话只读归档；新建会话后才执行新输入。没有将ACP load/resume能力声明冒充实现。

部署明确配置`ownerIdentity`与CLI HOME。MVP仅owner浏览器可发起外部执行。每条审批绑定owner/设备、DSH ID、ACP ID、回合和request；取消、终结或过期后失效；永久允许不提供。CLI只收到基础环境白名单，不传DSH token/BYOK/API key。不会提取、复制登录凭据；最终登录由用户本人完成。

## 验证与构建

`node scripts/build.mjs`构建主聊天客户端，`node --test test/*.test.mjs`验证独立模块。stdio fixture只用于协议回归，不能算官方模型验证。`test/mainchat-mock-agent.mjs`仅供隔离主聊天浏览器验收：型号和回答明确包含Synthetic标识，允许文件写入只发生于隔离工作目录。

核心测试、精确源码SHA、候选安装条件和最终官方步骤由交付REPORT记录。生产尚未切换，不自行重启共享DSH。
