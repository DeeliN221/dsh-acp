# 原型通信范围

```plantuml
@startuml
actor User
component "DSH Web Copilot panel" as Panel
component "DSH authenticated RPC" as RPC
component "Host ACP client" as Host
component "Official Copilot CLI" as CLI
database "Display journal" as Journal
User --> Panel : prompt / allow once / reject once / cancel
Panel --> RPC : same origin + DSH cookie
RPC --> Host : plugin session + ACP session + turn + request ID
Host --> CLI : stdio NDJSON ACP
CLI --> Host : session updates / permission requests
Host --> Journal : seq + display events
Panel --> Host : refresh pulls active session + recorded events
@enduml
```

无 ACP TCP listener。Host/CLI 重启后仅只读归档；loadSession capability 已见，恢复未实施/验证。网页闭环使用明确标记 synthetic fixture；官方 CLI initialize 已成功，session/new 缺登录。
