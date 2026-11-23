# DSH 主聊天中的外部 Agent

<!-- impeccable:product-schema 1 -->

## Platform
web

## Users
郑智淋使用现有DSH主聊天选择Gemini或Claude，由后台路由到官方CLI订阅。

## Product Purpose
复用主聊天、会话列表、模型选择器、流式输出、工具状态、逐次审批与停止。AGY只暴露Gemini，Copilot首期只暴露Claude，不增加独立面板，不注册假LLM。

## Capabilities and Constraints
外部Agent一次只有一个CLI loop；DSH提供durable Session与显示。真实配置RPC确认后更新型号，显示名与engine/modelId分开。固定owner/设备/引擎/cwd；跨引擎新会话，隐藏上下文不迁移。只接受文字，DSH工具/记忆/技能/子代理不自动继承。刷新按事件续接不重跑；Host重启后只读归档。待登录时没有可用型号，不自动回退API。

## Operating Context
保留DSH当前视觉与交互，唯一NAS owner，维护fork精确主分支的隔离worktree+独立profile/端口验收。生产未切换，最终用户本人登录。

## Evidence on Hand
2026-11-20的FINAL-REPORT已确认0.1.1独立面板历史真实验收。2026-11-23新范围处于隔离实施/验收，当前协议/driver模拟与核心Session测试已通过；不能据此声称主聊天或官方真实模型整体通过。最新阶段记录见state交付REPORT与UNIFIED-MAINCHAT。
