# 官方 Copilot ACP → DSH Web 原型验收

日期：2026-11-20（Asia/Shanghai）。源码唯一 owner：NAS；分支：feat/copilot-acp-poc。

**0.1.1 已在 work WSL 的真实 DSH 原生面板完成本次最小原型验收。** NAS已独立核对网页JSON、完整Host日志投影、实际文件、最终稳定截图和运行清理报告；交付证据一致性检查全部通过。测试实例已停止、3208端口已释放；生产DSH未修改。旧Mac钥匙串条件不再是本任务前提，没有要求NAS/Mac重新登录。最终机器校验见 [delivery-verification.json](evidence/delivery-verification.json)。

## 产品范围与交付

这是 DSH 原生插件面板和Host ACP client，通过官方CLI子进程的stdio协议提供Copilot前端；不是把Copilot变成DSH裸LLM，不替换原生聊天后端，不声称自动继承DSH工具、记忆或子智能体。

已实测的原包：[dsh-copilot-acp-0.1.1.tgz](dsh-copilot-acp-0.1.1.tgz)，12001bytes，SHA256：

	fb49ae72e52d3956bd3908bf4c43ec1113b39a053613d4b510a3a9bf63408fd8

原型源码修复提交317322c；本轮未修改或重打该包，实际安装与验收使用同一哈希。包内README是打包时历史快照，最新状态以本报告和包外证据为准。

## 官方身份、模型与登录路径

work现有CLI入口为/home/zzl/.local/bin/copilot，实际解析到官方@github/copilot/npm-loader.js；运行原生文件位于官方@github/copilot-linux-x64/copilot。启动器package.json版本1.0.110与实际CLI/ACP agent报告1.0.114分别记录，不混写、不推测其更新过程。实际模型由config_option_update报告claude-sonnet-5.5，网页详情一致。

复用用户现有官方登录，无login/logout、无token提取或复制、无Magpie Copilot provider、无另开模型API。子进程只传基础环境白名单，排除所有token和COPILOT_PROVIDER*/COPILOT_PROVIDERS_CONFIG；默认providers.json仅检查不存在，未读取内容。此为官方默认登录与非BYOK配置路径证据；具体付费套餐名称、账单后台归属未查询，不能把一次回复或token用量当作套餐证明。没有改变现有计费设置。

已只读核对CLI advertised的usage/session/model命令名称，未执行它们、未新增模型/权限/计费操作。work的判断不借用先前Mac的AI Credits输出。

证据：[真实协议](evidence/work-official-probe.json)、[身份与安装审计](evidence/work-runtime-audit.json)、[传输哈希](evidence/work-bundle-transfer.json)。

## 真实网页结果

| 项目 | 实际结果与边界 |
|---|---|
| 官方ACP initialize/new/prompt | Copilot1.0.114；SDK2.8.0；回复WORK_ACP_OK，2个chunk，end_turn，无错误 |
| 原生DSH网页流式 | 0.1.1实际安装；回复WORK_WEB_ACP_OK，2个chunk；页面模型与协议一致 |
| 网页拒绝 | 原始reject_once；denied.txt不存在；tool_call_update failed |
| 网页允许一次 | 原始allow_once；allowed.txt精确为ALLOWED_ACP，11bytes、无末尾换行；工具completed |
| 错误会话审批 | 错误ACP ID被拒绝，原request保持pending，没有误执行 |
| 取消与失效审批 | 网页取消待批任务，stopReason=cancelled、pending=0；旧request拒绝；pending.txt不存在 |
| 刷新不重跑 | plugin/ACP IDs不变，seq43→43，prompts4→4、tools3→3、chunks11→11；文件内容/size/mtime相同 |
| 刷新后续问 | 同ACP session实际返回REFRESH_CONTINUED、end_turn；截图11取早；截图12已补齐稳定DOM可见性，回放未新增prompt或写入 |
| 清理与断开 | 验收后主动close；独立journal确认3个测试会话均disconnected。最终回放服务器亦已停止，独立复查3208无监听、任务Copilot进程为零 |

网页会话plugin ID：2b4777f8-5ddb-47b7-83f5-8b72ce17a4d5；ACP ID：7e84f089-83b9-4632-9b19-6b2d8dd8cb69。测试路径只在任务copilot-workspaces内。

证据：[网页原始JSON](evidence/work-web-acceptance.json)、[Host日志与实际文件交叉核对](evidence/work-host-journal-summary.json)、[截图哈希清单](evidence/work-screenshot-manifest.json)。原始日志投影读取137081bytes、未截断；允许文件独立hash为01e7037598ccc950c394967581aa6932cc929dd25f4797242b8f26f14eb9c23c，与ALLOWED_ACP一致。

### 截图

- [真实网页回复与模型详情](evidence/work-web-03-stream-work-web-acp-ok.png)
- [网页拒绝待批](evidence/work-web-04-permission-deny-pending.png)
- [允许一次按钮与实际写入内容](evidence/work-web-06-permission-allow-pending.png)
- [允许后的工具完成](evidence/work-web-07-permission-allowed-result.png)
- [取消后的页面](evidence/work-web-09-after-cancel.png)
- [刷新后的同一会话](evidence/work-web-10-after-refresh.png)
- [最终回复实际可见：只读归档回放](evidence/work-web-12-final-continued-visible.png)

### 真实失败与修正

第一次测试提示强制使用apply_patch；当前Claude模型实际提供create，没有apply_patch，因此没有请求工具审批、没有写文件。测试脚本又读取了不存在的pending对象而失败。这是已记录的验证脚本/提示错误，不是一次拒绝测试通过。远端仅调整测试提示为实际create工具后重新完成流程，未改产品源码。旧失败未冒充成功；Host日志仍保留模型明确说明没有该工具的原始回复。

## 协议与边界回归

13项真实stdio模拟协议测试、NAS实际安装包网页11项mock检查通过；含并发create上限、两次取消看门狗、startup关闭竞态、权限TTL/取消失效、跨session/turn审批，以及两个页面会话复用相同toolCallId的双向误投拒绝。0.1.1新增模型配置更新和早到通知回归，先复现失败后修复，独立只读审查未发现新增确证问题。

模拟证据：[协议回归](evidence/protocol-tests-0.1.1.json)、[安装网页回归](evidence/browser-e2e.json)。不得把这些模拟回复称为官方Copilot回复；上面的work证据是独立官方实测。

## 刷新与Host重启语义

浏览器刷新重接仍存活的Host/CLI会话，只重放显示记录，不重发prompt或工具。官方CLI的loadSession能力已声明，之前Mac独立CLI session/load试验成功；**本插件没有实现Host重启后的恢复执行**，重启后只有只读归档，不能继续prompt。不得把CLI capability或重新提交历史当成插件resume。

## 运行与安全范围

- work专用根：/home/zzl/projects/dsh-copilot-acp-validation；DSH_HOME为根内.dsh-home，实际profile为copilotacp，安装bundle0.1.1。
- 实测地址：http://127.0.0.1:3208/，只在work loopback。浏览器走该独立DSH实例鉴权，报告不含bootstrap token；ACP没有裸TCP端口。
- 原work会话托管的主验收job为bash-70791070cbd3423b；最终只读回放job为bash-9b660793f3f449c0，PID3040511，12:42:33启动、12:43:27（Asia/Shanghai）经job_kill停止。另一次Preview Notice回放job为bash-0b2c028930e34d98，也已停止。当前没有活跃测试服务，不再把这些历史job/PID作为可操作目标。精确记录在work-web-acceptance.json的runtime和REPORT-WORK.md第2.9节。
- 不修改生产GUI、共享DSH runtime、用户现有profile或全局CLI。NAS唯一产品writer；work唯一写验证文件，NAS只写指定nas-transfer收件箱并只读取证。未复用用户其它项目会话。
- 取证投影不导出thought正文/_meta/凭据。产品原始显示journal保留CLI更新，可能包含思考更新和工具参数；mode600，无分页/自动配额清理。本原型的cwd限制与逐次审批不是OS沙箱。

## 产物树与复现入口

```text
src/{manager.mjs,host.mjs,client.js,client.css}
dist/client.js
cordis.patch.yml / examples/isolated.patch.yml
package.json / package-lock.json / LICENSE
test/{mock-agent.mjs,manager.test.mjs}
scripts/                 构建、协议、网页及专用取证工具
evidence/work-*.json     官方真实验证、独立审计及哈希
evidence/work-web-*.png  已取回的真实网页截图
evidence/REPORT-WORK.md  远端阶段/最终报告
README.md / REPORT.md / FINAL-REPORT.md / PRODUCT.md / DESIGN.md
dsh-copilot-acp-0.1.1.tgz 已实测安装包，包外提供最终证据
```



源码构建/协议回归：npm ci --ignore-scripts；npm run build；npm test。官方模型验证需要当前用户正常的官方CLI登录。隔离DSH安装步骤参见README，work完整验收脚本由原验证器保存在任务probe目录；本报告不要求重跑已成功模型调用。

详细历史、精确各提交、失败边界与旧Mac证据见 [REPORT.md](REPORT.md)。架构 [PlantUML](evidence/architecture.md) 已通过指定NAS校验工具；本轮只切换验证环境，产品架构没有变更。

尚未覆盖多人规模、屏幕阅读器、深色主题和长会话清理；没有实现重启恢复或DSH工具/记忆桥。具体账户套餐不在此次只读取证范围。
