# Copilot ACP in DSH

<!-- impeccable:product-schema 1 -->

## Platform
web

## Users
郑智淋在 DSH 网页使用已授权官方 Copilot CLI 订阅。

## Product Purpose
专用 DSH 插件面板提供官方 Copilot 会话、流式输出、工具状态与逐次允许/拒绝。

## Capabilities and Constraints
Host 使用官方 ACP stdio；浏览器复用 DSH 连接鉴权，不开放 ACP TCP。不替换原生聊天后端；不自动继承 DSH 工具/记忆/子智能体。刷新重接仍活动会话并重放显示记录。重启后的恢复仅据实际 capabilities 认定。测试工作区固定在专用目录。

## Operating Context
沿用 DSH React ModuleLoader、sidebar 插槽、Host RPC。独立仓库与隔离实例验证，生产服务不变。

## Evidence on Hand
官方 ACP 文档已实际获取；真实 Copilot 验收尚未完成。
