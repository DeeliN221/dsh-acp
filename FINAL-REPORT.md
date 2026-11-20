# 官方 Copilot ACP → DSH Web 最小原型验收

最新返工：按用户指示优先切换work WSL现有官方Copilot登录。已实际取回官方CLI1.0.114的initialize/session/new/prompt成功JSON，模型claude-sonnet-5.5，两个chunk合成WORK_ACP_OK、end_turn、无错误。原0.1.1包已同步并校验，真正DSH网页完整验收与非BYOK来源最终核对进行中，不再要求NAS/Mac重新登录。work真实证据见 [探测JSON](evidence/work-official-probe.json)、[包传输校验](evidence/work-bundle-transfer.json)、[远端阶段报告](evidence/REPORT-WORK.md)。下文Mac认证条件是历史记录，不再作为全任务继续的前提。

先前状态：官方网页核心流程在0.1.0已通过；0.1.1最终官方新会话复验尚未通过。Mac默认钥匙串现已锁定（Security.framework只读标志unlocked=false），新CLI返回Authentication required。需要Mac本机正常解锁后复验；未读取、请求或导出密码/凭据。

日期：2026-11-20（Asia/Shanghai）。源码 owner：本 NAS 会话。仓库分支 `feat/copilot-acp-poc`。实现为 **DSH 原生插件面板 + Host ACP client**，不替换核心聊天后端，不自动继承 DSH 工具、记忆或子智能体。

## 已核对的真实结果

官方 CLI 1.0.114 从任务目录隔离安装，stdio ACP initialize/session/new 成功；在 Mac 现有认证下真实模型返回 `ACP_OK`，DSH 网页返回 `WEB_ACP_OK`。真实 per-turn config model 为 `gpt-5.6-luna`，初始 newSession 旧值 `claude-sonnet-5.5` 不作为实际模型。

网页核心流程在0.1.0实际通过：

| 项目 | 实际证据 |
|---|---|
| 流式回复 | agent_message_chunk 4次，页面显示 WEB_ACP_OK |
| 网页拒绝 | 原始 reject_once，denied.txt不存在，工具failed，无替代工具执行 |
| 网页允许 | 原始 allow_once，allowed.txt实际为 ACP_ALLOW_TEST 加末尾换行（15bytes），工具completed |
| 超时与取消 | 一次审批expired；另一审批主动cancelled，旧ID拒绝，取消目标文件不存在 |
| 审批隔离 | 错误ACP session ID被拒绝且原请求保持待批；NAS还用两个真正页面会话、相同toolCallId双向误投验证，均拒绝 |
| 刷新不重跑 | 同ACP session；prompt/tool/event计数和文件mtime不变；之后收到 REFRESH_CONTINUED |

原始证据：[Mac实际验收](evidence/mac-real-acceptance.json)、[网页独立摘要](evidence/mac-mac-web-acceptance.json)、[Host日志投影](evidence/mac-host-journal-summary.json)、[刷新前](evidence/mac-refresh-before.json)、[刷新后](evidence/mac-refresh-after.json)。日志投影不包含thought、token或协议_meta。

## 0.1.1 补丁与复验

修复真实发现的两项问题：模型配置通知未更新显示/归档；session/new响应前的通知丢失。通知缓冲有上限，仅接纳匹配正式ACP session ID的事件；不会放宽审批、取消或归档执行限制。13项stdio协议回归通过，NAS实际安装包的DSH页面11项mock检查通过，独立只读审查未发现补丁新增确证问题。

最终0.1.1官方Mac浏览器复验以 [最终结果](evidence/mac-final-0.1.1.json) 为准：该检查在NAS独占的Mac子目录/独立profile运行，不与旧远端验证器竞争写入，直接加载安装包而非源码临时改动。

## 认证、订阅路径与计费边界

只用官方CLI现有认证，未登录其它账号、未提取Magpie/编辑器token、未注入BYOK或另开模型API。Host按白名单传入基础环境，排除所有COPILOT_PROVIDER_*、COPILOT_PROVIDERS_CONFIG和token变量；无provider配置参数，默认 ~/.copilot/providers.json 仅检查不存在，未读取凭据内容。官方 /usage 实际报告AI Credits，CLI自身处理 /session info；这些只读查询未触发模型turn。

已核对的配置与已成功的官方回复支持官方默认认证路径，未注入BYOK，未发现默认providers配置。具体付费套餐名称/账单来源未独立查询；不能把排除BYOK配置与AI Credits输出写成账户付费套餐的直接证明，也不把usage token上下文统计当作费用。没有修改既有计费设置。来源及路径检查见 [最终运行证据](evidence/mac-final-runtime.json) 与 [官方核查说明](evidence/official-verification-notes.md)。NAS本地缺认证不影响已成功的Mac官方验收。

## 会话恢复语义

浏览器刷新重接存活Host/CLI会话，重放本插件有序显示记录，不重发prompt、不重复工具。官方CLI另一次独立session/load试验确实成功；**本插件未实现Host重启后的session/load**，重启后只读归档，不能继续prompt。capability/load试验与插件功能严格分开。

## 安装产物与运行

- 已实测的产品包：[dsh-copilot-acp-0.1.1.tgz](dsh-copilot-acp-0.1.1.tgz)，SHA256 `fb49ae72e52d3956bd3908bf4c43ec1113b39a053613d4b510a3a9bf63408fd8`，12001bytes。最终报告/证据是包外交付，README历史快照不替代本报告最新结果。
- Mac根：`/Users/xbugs/projects/dsh-copilot-acp-validation/.runtime/nas-final`；profile `copilot-acp-final`；Mac浏览器 `http://127.0.0.1:3199/`。默认仍需本实例DSH鉴权，不在报告中给bootstrap token。
- 最终实例由本任务临时GUI用户启动项 `gui/501/site.xbugs.dsh-copilot-acp-final` 管理，最新PID71825；plist只在本任务private目录，未安装到用户开机加载目录，无KeepAlive。停止该实例：`launchctl bootout gui/501/site.xbugs.dsh-copilot-acp-final`。旧SSH运行job与旧隧道已因网络超时结束，不作为当前运行证据。复验临时隧道在取证后停止；恢复浏览器访问时新建受管loopback tunnel，不修改任何生产服务。
- NAS本地生产GUI未修改；不裸露ACP TCP，没有改变NAS或Mac现有DSH服务/profile。旧验证目录3198实例与该最终目录分开，不是生产服务。

## 产物树

```text
package.json / package-lock.json / LICENSE
cordis.patch.yml / examples/isolated.patch.yml
src/{manager.mjs,host.mjs,client.js,client.css}
dist/client.js
test/{mock-agent.mjs,manager.test.mjs}
scripts/                 构建、协议、浏览器及任务专用Mac取证工具
evidence/                原始JSON、校验记录和真实/模拟截图，明确分开
README.md / REPORT.md / FINAL-REPORT.md / PRODUCT.md / DESIGN.md
dsh-copilot-acp-0.1.1.tgz 安装产物，不入Git
```

本轮只新增/变更：README.md、REPORT.md、FINAL-REPORT.md；scripts/browser-mac-final.mjs、mac-final-info.mjs、mac-status.mjs、setup-mac-final.mjs、compare-mac-context.mjs、mac-final-launchd.mjs、mac-keychain-status.mjs；evidence/mac-final-0.1.1.json、mac-final-failure.png、mac-final-runtime.json、mac-keychain-status.json、mac-host-journal-summary.json。产品实现仍为已提交317322c，无安装包内修改。

详细历史、修复、各提交和校验见 [REPORT.md](REPORT.md)。架构 [PlantUML](evidence/architecture.md) 已由指定NAS校验脚本通过。

## 适用限制

这是单用户owner的最小原型；测试仅在专用目录，不代表OS沙箱。日志包含用户提示/回复/权限参数，mode600，但没有长会话分页/配额清理。未验屏幕阅读器、深色主题与多人规模。未新增DSH工具/记忆桥、模型选择器或重启恢复；保持原生鉴权，逐次审批，无自动全部允许。
