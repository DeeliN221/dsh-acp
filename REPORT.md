# Copilot ACP 原型执行报告

日期：2026-11-20（Asia/Shanghai）。状态：原型与NAS协议/网页mock闭环已实现；返工发现Mac隔离官方CLI initialize/session/new真实成功，Mac真实SDK prompt已返回ACP_OK及2个stream chunk，当前继续独立DSH官方网页验收。NAS仍返回Authentication required，不能以此推断Mac也需用户登录。

## 最新验收摘要（以本节和最新实际产物为准）

**最终：work WSL上安装的原0.1.1包已完成真实官方协议及原生DSH网页验收。** NAS独立核对完整journal投影、实际denied/allowed/pending文件、12张已取回截图、最终DOM回放及运行清理。delivery-verification.json全部检查通过；3208无监听，任务Copilot进程为零。精确范围/局限、产物树、URL/stop及官方登录非BYOK证据见FINAL-REPORT.md。以下各段是过程记录，旧的未完成/解锁要求不代表最终状态。

用户新反馈指定work WSL有已登录Copilot，已切换优先验证环境。2026-11-20本轮工具list确认work online且允许根/home/zzl/projects，创建专用session-eb4d632d-5173-50ed-849a-a7218b4e72a2并派发初始探测已accepted。已向专用nas-transfer收件目录可靠传输原0.1.1包，远端实际12001bytes及SHA256 fb49ae72e52d3956bd3908bf4c43ec1113b39a053613d4b510a3a9bf63408fd8一致；远端验证器只读收件箱，其它验证文件由其唯一写。旧Mac钥匙串条件不再作为全任务前置条件，不要求NAS/Mac重新登录。work官方新会话/网页结果以本轮实际证据为准，尚未提前声称通过。

0.1.1最后复验遇到已核实的Mac钥匙串锁定：Security.framework只读状态API返回unlocked=false，未读取任何凭据项目。SSH与GUI用户上下文的新CLI均要求Authentication required；已保留失败JSON/截图。旧0.1.0官方网页成功证据仍有效，但不能宣称最新包官方复验通过。需要本机正常解锁login钥匙串后继续，不请求密码、不能自动绕过macOS。最终可审阅交付见FINAL-REPORT.md；目标保持active。

- 已独立核对Mac官方CLI 1.0.114在真正DSH插件面板的stream、拒绝/允许实际apply_patch、待批取消、失效审批拒绝、错误ACP ID拒绝、刷新无重复执行与同会话续问，核心流程首先在0.1.0通过。不是独立模拟页，也不是仅SDK回调代替网页审批。
- 当前源码0.1.1已修复模型显示和早期通知问题，13项协议测试、NAS安装包网页11项mock检查通过；Mac最终0.1.1新会话/模型详情/刷新复验仍待原会话证据。完整目标暂未标完成。
- 实际ACP配置model为gpt-5.6-luna，初始session/new为claude-sonnet-5.5；0.1.0旧截图显示初值的问题有记录，不能当实际运行模型。
- 官方/usage报告AI Credits，传CLI环境不含BYOK/token且默认providers.json仅检查不存在；具体provider/订阅来源最终核查仍在进行，不声称已知道付费套餐。没有变更账号或计费。
- 用户自动重启通知后先核对未知外部状态，原NAS所有job登记丢失/结束，旧job ID不得再被当作当前运行状态。Mac运行归属和最终停止方法以最新runtime文件为准；不会重启生产DSH。

## 目标与边界

使用官方 `copilot --acp --stdio` 与 @agentclientprotocol/sdk，构建可安装 DSH Host + Web 插件面板。不是替换原生聊天后端；DSH 工具、记忆、子智能体不自动继承。复用官方 CLI 订阅登录，不读取 token、不用 Magpie/BYOK、不修改计费设置。

唯一源码 owner：本 NAS 执行会话 session-49b8e95e-3793-4882-a78a-6a4dafa8ca98。任务卡：390e05fb-b89f-45d3-a5cb-0ce91d160b69。仓库分支 feat/copilot-acp-poc。写范围仅本仓库；运行配置、测试工作区与依赖均在本目录。生产服务和 profile 不变。

## 计划

1. 核查原生插件 API、官方 ACP SDK 与 CLI 登录。
2. 实现进程生命周期、会话/流式事件、逐次权限审批、取消与显示记录重接。
3. 协议 mock 边界测试、独立 DSH 插件加载和浏览器验证，再完成有登录环境的真实 Copilot 验收。
4. 打包、记录证据与限制、仅提交本任务文件。

## Checkpoint 1：环境核查

- NAS：PATH 无 copilot，dsh 位于 /app/runtime/node_modules/.bin/dsh；node/pnpm/npm 可用。官方 GitHub ACP 文档 HTTP 200。
- 原型目录初始不存在，已新建独立 Git 仓库及授权分支。无既有同类仓库文件；同名任务卡即当前 owner 执行，不重复派发。
- Mac 在线；home/work SSH 不可用，不派发。Mac 验证目录未存在，create 要求已有目录，故先创建专用 bootstrap 会话 session-cf4dc668-8d80-5f5b-89b7-d256030c0fae 于允许根。已派发仅写 dsh-copilot-acp-validation 的核查请求，发送返回超时；随后已查询原历史确认存在事件，不重复发送。
- 已加载 modern-web-guidance/impeccable；原生 Host RPC/隔离配置研究委派给只读子智能体 b4070cb8-f125-4e16-b308-016099b5f871。

## Checkpoint 2：实现、测试与真实登录门槛

- 已实现官方 ACP SDK 2.8.0 的 Host 客户端、官方子进程 stdio、初始化、新会话、流式事件、逐次权限 allow_once/reject_once、审批 ID/会话/轮次绑定、过期/取消/进程退出失效、显示日志归档。Web 使用原生 ModuleLoader/sidebar main panel，不替换核心聊天。
- 初次协议测试 8/8 通过：真实 stdio mock 进程，测试拒绝不创建文件、允许创建文件、跨会话/轮次/重复审批拒绝、TTL、取消/退出、归档禁止假 resume、隔离环境不转发 BYOK/token。明确不是官方模型验收。
- NAS 在本仓库 .runtime/copilot-cli 隔离安装官方 @github/copilot 1.0.114（npm --ignore-scripts，不覆盖全局）。实际官方 --version/--help/login --help 已核查。无 auth status 子命令；使用实际 ACP 初始化/新会话判断认证门槛。
- 官方 ACP initialize 成功，agentInfo Copilot 1.0.114 / protocolVersion 1；capabilities.loadSession=true、sessionCapabilities.close/list。session/new 实际返回 Authentication required。模型与订阅未确认，未进行模型请求或更改计费。见 evidence/official-probe.json。未执行 login、未读取凭据正文。
- Mac 专用会话已回报：PATH/常见安装位置均无 Copilot；登录状态未知，未安装。Node v26.6.0，dsh 0.2.2-rc.1，官方域名无认证 HTTPS 探测可达。只创建专用空目录，无其它项目更改。
- 独立 DSH_HOME/profile 于 .runtime/dsh-home；独立 loopback http://127.0.0.1:3188/，保留原生鉴权。真实 Chromium 已在网页看到左栏 Copilot 入口并打开插件面板；初次 Host RPC 注册暴露 Cordis 注入作用域问题，尚在修复，不能声称网页闭环已通过。
- NAS 缺浏览器/系统库；Playwright/Chromium 和所需 deb 库均在 .runtime 下载/解压（未系统安装），独立 fontconfig。浏览器测试自动使用本实例新生成登录 URL，认证值不输出/不提交。
- 只读审查已发现并修复：重复取消 watchdog、initialize关闭竞态、并发创建名额、A→B→A快照竞态与错误遮蔽格式；回归测试待补。

## 验收状态

- 官方 Copilot 1.0.114：initialize 实际成功；session/new 返回 Authentication required。没有选定模型、订阅非BYOK、真实回复或真实工具审批成功证据。
- 协议 stdio fixture：11项回归通过；允许/拒绝核对实际文件，跨会话/轮次/重复/失效审批、取消、断连、进程退出、并发名额、归档与环境隔离均覆盖。
- 真正 DSH Web 插件面板（非独立伪页面）：允许/拒绝文件效果、取消、刷新同一活动ACP session、刷新后连续消息、pending审批取消失效、浏览器离线重接已实际点击通过；backend 明确 synthetic。见 evidence/browser-e2e.json 及截图。
- 没有重发历史模拟恢复；Host/CLI 重启恢复未验证。本版重启只读归档，即使官方 capabilities.loadSession=true 也不据此宣布 resume 可用。

## Checkpoint 3：真实网页闭环与安装产物

已解决真实 DSH 0.2.2-rc.1 RPC 挂载缺陷：Cordis shadow 将依赖检查落到 connection provider 定义域，consumer 的 webServer inject 不足。只读子智能体以真实 Cordis/HostConnectionService 内存复现；bundle 给 connection 条目补 inject [webStartup, webServer]，不覆盖其 config、不修改 runtime 源码。真实实例加载与鉴权 RPC 已核验。记录早期加载失败是排查证据，不是当前状态。

浏览器初次脚本遇到宿主预览/账号引导遮挡与等待状态不足，已通过实际 Escape 关闭弹窗并等待 Host user_message seq/权限按钮消失修正脚本。最终通过结果不是强制DOM点击或替换页面。用户不必登录DeepSeek/API才能用本插件；该宿主默认引导不属于Copilot认证。

桌面实看审批区、流式消息和按钮；移动截图初次被宿主左栏覆盖，不能只因 horizontalOverflow=false 就宣布移动体验合格；后续截图/限制以最终 evidence 为准。插件继承宿主主题、可见焦点和语义控件。暂未做屏幕阅读器/深色主题人工验收。

产品依赖仅官方 ACP SDK；浏览器和官方 CLI 均在 .runtime，不打进bundle，不全局安装。npm pack 已生成 dsh-copilot-acp-0.1.0.tgz，实际安装到本仓库隔离profile并 dump-config 退出0，打包清单见 evidence/package-pack.json。

## 已知限制

- 初次交付时仅NAS隔离CLI返回缺认证，Mac当时尚未安装；返工已完成Mac隔离官方CLI并成功新建真实会话（见Checkpoint 5）。NAS仍可由用户自愿在同用户终端执行官方device-code登录，但这不是继续Mac验收的前置条件。不向Agent提供token、不从其它应用提取凭据。实际模型prompt、网页权限与订阅非BYOK确认按Mac后续证据判断。
- 保存日志包含提示/回复/权限rawInput，可能有业务敏感内容；未采集CLI stderr。文件mode600，不提交 .runtime。
- cwd固定专用目录与逐次审批不是OS沙箱；工具实际路径/命令需要用户审核。既有官方CLI provider/permission配置可能影响行为，未读凭据、未改配置，不能宣称其既有配置已经安全审计。
- 第一版不提供模型选择UI、重启恢复、DSH工具桥、任意MCP注入、自动批准；只显示官方新会话报告的模型。日志常驻内存/追加文件，无分页清理配额，长会话/生产多用户规模未验收。
- 单用户owner DSH实例范围；无额外按量付费API，没有调用官方模型完成业务提示。


## 最终交付与运行记录

本轮按“缺登录仍完成独立实现/mock/隔离插件验证”的授权分支交付，**官方完整验收未通过**。代码与安装产物不是方案稿：已用tarball实际安装并在独立DSH中验证。最终官方网页探测见 evidence/browser-official.json，官方错误截图 evidence/dsh-official-auth-required.png；synthetic闭环见 evidence/browser-e2e.json（passed=true）。

- 仓库：/data/workspace/projects/dsh-copilot-acp；分支 feat/copilot-acp-poc；提交仅本任务文件。最终 commit 以 git rev-parse HEAD / 本轮交付消息为准；未推送外部仓库。
- 安装包：dsh-copilot-acp-0.1.0.tgz；SHA-256 ad1daf7871af51f6836facc8f3ac1c2a1323d99ca853773bcd09a52aed12fc87。npm pack清单 evidence/package-pack.json。
- 最终隔离地址：http://127.0.0.1:3188/（NAS容器loopback，非生产域名；保留DSH鉴权）。运行脚本 scripts/run-isolated.mjs，后台 job bash-320ed1ff42d744ee，**最终backend为官方Copilot**。停止：本DSH会话调用 job_kill(job_id=bash-320ed1ff42d744ee)；脚本向自己子进程转发SIGTERM，不重启/停止生产DSH。若从其他终端启动同一脚本，用该终端Ctrl-C。
- 本实例首次登录链接只在 .runtime/dsh-web.log；认证值未输出/提交。loopback地址不代表外部设备可直接访问；用户需NAS终端/现有安全隧道。
- 复现mock（仅隔离profile）：停止本实例后 ACP_POC_BACKEND=mock node scripts/run-isolated.mjs；按README的Playwright依赖环境运行 scripts/browser-e2e.mjs。默认 node scripts/run-isolated.mjs 为官方模式。不能同时争用3188。
- 最终安装版的浏览器验收检查8项通过、pageerror为空；390px截图关闭宿主侧栏后无横向溢出，移动可见内容已实看。截图发现离线错误恢复后残留，已将transport error独立保存并成功连接时清除，最终回归包含该检查。
- 架构PlantUML evidence/architecture.md 已经指定NAS校验脚本退出0；独立配置 dump-config 退出0。生产 profiles、runtime/node_modules、Magpie账号及现有NAS/Mac DSH未改动或重启。

### 产物文件树（本任务新增）

```text
.gitignore
package.json / package-lock.json / LICENSE
README.md / REPORT.md / PRODUCT.md / DESIGN.md
cordis.patch.yml
src/{manager.mjs,host.mjs,client.js,client.css}
dist/client.js
examples/isolated.patch.yml
scripts/{build.mjs,run-isolated.mjs,probe-official.mjs,check-runtime.mjs}
scripts/{browser-verify.mjs,browser-e2e.mjs,browser-official.mjs,prepare-browser-libs.sh}
test/{mock-agent.mjs,manager.test.mjs}
evidence/{architecture.md,official-probe.json,protocol-tests.json,package-pack.json}
evidence/{browser-e2e.json,browser-official.json}
evidence/{dsh-stream.png,dsh-permission.png,dsh-refresh.png,dsh-mobile.png,dsh-official-auth-required.png}
dsh-copilot-acp-0.1.0.tgz   (可安装产物，不入Git)
```

### 技能应用

已加载 modern-web-guidance（accessibility）与 impeccable。使用原生label/button、可见focus、36/44px交互尺寸，应用规则“Do size interactive elements to have a target of at least 24x24 CSS pixels”；动态状态用status、错误alert，避免逐token播报。impeccable launcher下载失败，已明确披露并直接检查既有DSH UI、源代码和真实截图，不声称引擎审查完成。

## 返工 Checkpoint 4：主管要求的增量核验（2026-11-20）

本次返工续接同一源码owner和原仓库，不重建实现任务；基线提交40e2d35。已只读读取主管验收文件 /data/workspace/state/copilot-acp-supervisor-20261120/ACCEPTANCE.md。该文件记录的是早期中途状态，不能覆盖后来已落盘的实际安装与网页证据。

1. NAS 已有本任务隔离官方CLI，不是“缺可执行文件停工”。本轮再次实际运行--version及initialize/session/new，版本仍1.0.114、initialize成功、newSession返回Authentication required；未登录/读凭据/请求模型。probe脚本改为运行官方--version解析实际版本，避免硬编码证据。网络探测另存evidence/rework-nas-environment.json：最终github.com/api.github.com均200、api.githubcopilot.com根404；一次早期github.com探测10秒超时，复核恢复。另实测原生RPC无认证请求401、不可信Origin请求403；不把网络根状态当作认证成功。
2. 原Mac专用bootstrap会话cf4dc668收到隔离安装追加请求remote-c8547533136fe2b93644c56bfe1e2931ac2af2e7，但history seq91-93显示在任何工具前blocked，agentAvailable=true/running=false、inbox已消费。核对原记录后才在现有专用目录创建验证续接会话0969b8a2-c09f-5215-85fc-f44bb3d3b8c0，派发remote-d20930e6490e5df7c836d0266aaef801ea5c6689；唯一写范围仍该Mac验证目录，没有重复源码实现。结果待原历史/产物核对。
3. 原浏览器脚本补上主管要求的可核对断言：刷新前后prompt计数4→4、tool事件2→2、seq26→26、全部消息DOM内容一致、实际文件mtime/size不变；pending审批刷新仍同一requestId、不产生approve或prompt；取消后旧审批继续拒绝。
4. 新增真正网页创建第二会话的跨会话检查：fixture故意复用同一toolCallId，两个会话均有pending；双向误投原始allow_once选项都被Host拒绝，双方pending保持原样、第二会话未产生目标文件。之后从网页拒绝本会话并取消另一会话，完整流程通过。
5. 此轮npm test 11项通过，强化后的真实DSH/模拟agent浏览器检查10项通过、无pageerror。早期新增DOM一致性断言因在Host idle而浏览器还未消费最后一批事件时截图失败，补同步后全部通过；没有删除断言。正式结果见evidence/browser-e2e.json。产品源码/安装包未改变；本轮只增加测试及取证能力。
6. 原隔离官方job bash-320ed1ff42d744ee已停止以运行补验；当前最终官方模式job为bash-ca2c7f7f144b4dc3，地址仍http://127.0.0.1:3188/。停止使用job_kill同ID；不得据早期jobID停止其它任务。

官方模型、订阅非BYOK、真实工具审批仍未验收，不因mock测试通过而标完成。

### Checkpoint 5：Mac官方新会话成功，继续真实验收

Mac专用验证会话工具结果seq154及实际文件read seq158已核对，安装官方@github/copilot 1.0.114和SDK2.8.0后，initialize与session/new均成功，真实ACP会话86cba7e6-824d-4256-8b4f-613145761b4a、currentModelId=claude-sonnet-5.5。完整无密钥证据复制到evidence/mac-official-probe.json，并保留remote session/seq来源。此前全局“唯一阻碍是缺官方登录”的结论已被新事实推翻：NAS仍缺认证，Mac可新建会话，不能要求用户先登录后才继续。

已将SHA256完全一致的原安装包通过base64数据传至原Mac验证续接会话，request remote-ea0398073a867f65a63cd412800a0b684699f45f，仅允许落在同一专用目录；要求先校验hash，再在独立DSH_HOME/profile/127.0.0.1:3198启动已授权隔离实例，先真实简单prompt，再实际网页允许/拒绝、取消、刷新连续会话。远端不得改包内源码或共享DSH；源码仍NAS唯一owner。所有新的验证脚本/依赖/工作区均远端专用验证目录，生产服务不变。真实prompt、工具与订阅确认结果仍待实际产物，session/new成功不等于订阅计费已验证。

本地增量提交2f22f08已包含主管取消/跨会话/刷新补验，9ece8ad保存Mac官方握手；本checkpoint继续在同一任务推进，尚非最终完成。

### Checkpoint 6：真实验收执行中的修复与协议核查

Mac首次接收的单行base64被文本read工具截断，验证器明确拒绝损坏包，未用其安装。NAS改76列分行并在发送前实际decode/hash核验（11731bytes、SHA256与原包一致）后以remote-34f58a3edfb42f0db7727c0017d3b9847c10ac6c补发完整206行；不重复源码实现、不跳过校验。Mac已报告真实prompt返回end_turn，但其SDK通知取证回调读取层级错误，正在修正验证脚本重验，未将缺采集数据当作无流式回复。

NAS同步获取官方文档核实可通过已声明的/usage、/session info直接查询而不调用模型，并向原会话追加只读核查；不运行/env、不改计费、不读取token。详见evidence/official-verification-notes.md。当前仍需远端真实安装、网页回复与审批等产物才能完成目标。


### Checkpoint 7：可靠文件验收、官方真实回复与0.1.1修复

完整history多次超时后，已先核查现有SSH别名mac（不读取私钥/凭据），使用只读SSH脚本仅访问 /Users/xbugs/projects/dsh-copilot-acp-validation 内明确允许的evidence/*.json和REPORT-MAC.md，成功读取真实产物；未修改共享主管扩展。所见实际Mac证据已复制到evidence/mac-real-acceptance.json：SDK prompt为Reply exactly ACP_OK. Do not use tools.，实际文本ACP_OK、agent_message_chunk=2、end_turn、无工具权限请求。ACP config_option_update报告当前模型gpt-5.6-luna，未指定覆盖；usage是上下文统计，不据此推断费用/套餐。该文件是当时实际产物快照（网页状态仍pending），不会把后来的本地传输成功篡写成远端网页验收通过。

为避免队列消息/文本编码再次阻塞，NAS单独拥有远端专用nas-transfer收件箱写权，Mac验证器只读取。使用配置SSH可靠传输0.1.0，远端实际readback11731bytes及原SHA256一致；以remote-85880fcae5e912379e7fdf86f552b33355db414e通知原Mac会话继续网页，不改其它验证文件。所有远端写入仍在专用验证根内。

真实模型元数据揭示原0.1.0状态投影未消费config_option_update，会在网页/归档里继续显示session/new的旧模型；另以真实stdio回归复现session/new响应前通知会丢失。NAS修复后打包0.1.1：模型按实际select category=model（或无category且id=model）的currentValue投影；收到正式sessionId前通知只短暂缓冲，结果返回后仅重放匹配ID，错误ID丢弃；journal归档也应用同样配置事件，仍是archived而不是恢复执行。全部13项协议测试通过（新增2项先失败后修复通过），只读审查无新增确证问题，独立审查未自行复跑测试。产品补丁没有改变授权/取消链。

0.1.1包SHA256 fb49ae72e52d3956bd3908bf4c43ec1113b39a053613d4b510a3a9bf63408fd8、12001bytes；已实际安装到NAS隔离profile，dump-config退出0；真正DSH网页上的模拟agent全流程11项通过（新增网页模型详情随config_option_update改变检查），不是官方网页验收。新包亦通过只写nas-transfer的可靠二进制传输和远端hash核对，以remote-28583f293cf09bbff8db21dabb7d313770795297通知原Mac会话：若尚未启动直接用修正版；若有进行中审批先保留结果，随后只重启本任务隔离实例升级复验，不动生产DSH。安装包文件名有版本区分，不覆盖既有校验产物。

NAS最终官方隔离实例现运行job bash-d8326b0d15f74114（0.1.1、http://127.0.0.1:3188/）；旧job已仅为本任务升级停止，停止当前实例用job_kill同ID。

Mac后续实际文件还确认：新CLI进程对原SDK会话session/load成功，再执行已advertised的/usage、/session info，无新增模型turn。/usage文本报告0.16 AI Credits；这证明CLI提供真实用量数据，不能单凭它推断付费套餐或排除保存的BYOK配置。插件自身重启后仍只读归档，未新增Web resume；原始CLI支持load与本插件实现范围须分开报告。官方provider帮助说明默认providers.json可能配置BYOK，已仅追加路径存在性与只读/model列表核查，不读取配置内容/凭据、不切模型、不改计费。

新增/变更文件：src/manager.mjs、package.json/package-lock.json、test/mock-agent.mjs、test/manager.test.mjs、scripts/browser-e2e.mjs、scripts/read-mac-artifacts.mjs、scripts/transfer-mac-bundle.mjs，以及本节对应evidence。两个SSH辅助脚本仅用于本任务已授权专用目录的取证/单一收件路径传输，不是通用远端执行服务。

### Checkpoint 8：进程重启后独立复核官方网页闭环

重启后先核对Git（最新9228d58，若干未提交取证脚本/截图仍在）、goal（active但disarmed）和job列表（为空），按用户继续授权resume目标，没有重放未知的写文件/审批调用。Mac任务文件已新增完整网页证据，而旧汇总JSON直到稍后才更新；先读实际Host journal、图片和文件，未把旧pending_bundle状态视为现况。

已直接从专用Mac目录取回并实看真正DSH左栏Copilot面板截图，官方会话6d37d8c3-f22d-499f-89db-b1f43e432831、plugin ID52988a7e-29e8-4b9c-b9f2-1dd9249cdd2a。官方网页prompt实际返回WEB_ACP_OK（4个chunk）；请求apply_patch写denied.txt后真实点reject_once、文件不存在；随后真实点allow_once、allowed.txt实际存在且内容为ACP_ALLOW_TEST加末尾换行（15bytes），不是严格无换行文本，保留该实际差异。

实际journal还显示一次审批自然expired、之后另一次主动cancel，cancelled.txt/cancel-now.txt不存在，旧request审批拒绝。错误ACP session ID审批在原request仍pending时被拒绝。刷新前后promptCount5→5、toolEventCount7→7、eventCount44→44、已写文件mtime不变，后续真实回复REFRESH_CONTINUED仍同ACP session。截图保存evidence/mac-web-{01-stream,02-deny-request,05-allowed,07-cancelled,08-refreshed,09-continued}.png；实际JSON见evidence/mac-real-acceptance.json及mac-mac-web-acceptance.json，刷新原快照另存mac-refresh-before.json/mac-refresh-after.json；Host投影摘要保存mac-host-journal-summary.json。取证脚本仅读任务目录，并过滤thought/_meta，不读取凭据或全局模型配置；默认HOME/.copilot/providers.json仅检查exists=false，没有读内容。

这批官方网页闭环使用安装版0.1.0，实际model更新为gpt-5.6-luna而旧页面显示初值；此已由NAS0.1.1修复且本地13测试/11网页模拟检查通过。0.1.1在Mac的最终新会话/模型详情/刷新复验与官方provider来源判定仍待原会话实际结果，不能把0.1.0截图当作0.1.1通过。

发现原supervisor_remote history接口未开放分页，完整历史含bundle数据时常超时；复用已安装native createRemoteBridge.history的maxMessages=8可只读恢复最近阶段，无修改主管插件/生产服务。最终核查要求用原会话steer（固定幂等requestId copilot-acp-final-model-check-011，本任务.runtime状态独立）聚焦0.1.1和非密钥provider核对，不重跑已通过工具写入。

NAS测试隧道曾被现有SSH multiplex接管；已仅cancel该任务localforward，未停止共享master。随后独立ControlMaster=no/ControlPath=none的托管隧道由重启结束，job列表为空；未假报旧job仍有效。Mac实际独立DSH原job bash-67de6922d9644460、PID38493、http://127.0.0.1:3198/，后续升级以新runtime证据为准；生产DSH不变。

### Checkpoint 9：NAS独占最终Mac复验与钥匙串状态核实

原验证会话连续不前进，已先取消并核对状态；因仍有历史next-turn队列，为避免竞争，NAS只接管新的.runtime/nas-final子目录、独立copilot-acp-final profile与3199端口，旧验证器无此子目录写权。安装0.1.1后dump-config核对正确的CLI路径/args/cwd/state及manifest实际版本0.1.1、包hash一致。未改安装包内代码。环境初次PATH裁剪导致127已纠正，实际dsh/node位于/Users/xbugs/.local/bin。

真正浏览器首次被原生Preview Notice挡住，已用Continue按钮正常处理，未强制DOM点击/移除overlay。之后新建官方会话返回Authentication required，没有发送模型prompt；保留mac-final-0.1.1.json与mac-final-failure.png。网络期间SSH运行job和隧道超时退出，已collect，不假报运行成功。

为排除SSH用户执行上下文，已仅给本任务建立临时GUI用户launchd项gui/501/site.xbugs.dsh-copilot-acp-final；plist位于本任务private目录，不在LaunchAgents自动启动目录，KeepAlive=false，无生产service重启。GUI上下文同样返回Authentication required。最终只读Security.framework SecKeychainCopyDefault/GetStatus得到unlocked=false；未调用任何credential item查询、未传密码、未试图解锁或变更钥匙串。原因边界为已核实钥匙串当前锁定、新会话无法认证；不能仅凭关联证明所有认证失败均由它导致，也不撤销此前真实官方成功证据。

最终runtime/来源证据见mac-final-runtime.json、mac-keychain-status.json；GUI项最新PID71825，停止命令launchctl bootout gui/501/site.xbugs.dsh-copilot-acp-final。任务最后停留为Mac本机正常解锁后复验最新包；无需提供任何密码给agent。已通过0.1.0核心流程、0.1.1协议/mock回归分别保留，不把最新失败写成通过。

### Checkpoint 10：用户指定work WSL继续官方验收

来源：用户本轮返工follow-up-1443afe7953144a78aa61556cf728677cf6b43cf明确work WSL已有官方Copilot登录。先实时supervisor_remote list得到work online=true和允许根/home/zzl/projects，完整现有会话清单未见本任务验证目录；后一次list超时不当作确定离线。随后create成功确认专用session-eb4d632d-5173-50ed-849a-a7218b4e72a2于允许根，只授权写dsh-copilot-acp-validation子目录，初始探测prompt remote-c5969531f5f6c4dc4a872ab6eee9499228de3f33 accepted。未复用MatX等用户其它项目会话。

恢复同一goal并更新其环境描述为work优先，未创建第二实现/新仓库。原代码提交317322c和原始0.1.1产品包保持不变。现有remote配置核对为SSH别名work、transport=wsl、Ubuntu、DSH_HOME=/home/zzl/.dsh；用该配置的wsl.exe --exec python3 -仅传递完整base64二进制数据，由远端专用nas-transfer解码并readback哈希，避免消息截断。12001bytes及SHA256 fb49ae72e52d3956bd3908bf4c43ec1113b39a053613d4b510a3a9bf63408fd8均实际匹配，证据work-bundle-transfer.json。NAS唯一writer该收件箱，远端只读安装；远端验证器唯一writer其它验证文件，不得修改产品源码或共享runtime。

首次网页追加调用超时，先读原会话history与inbox，未见该要求送达；随后精简补发remote-b2e4ce915f50150da1af62142f8349a292ff688c已accepted。没有盲目重复派发。远端已实际确认CLI1.0.114支持--acp/--stdio，任务目录SDK2.8已安装；initialize/new/prompt与DSH网页完整验收仍以待回传实际文件为准，未提前声称通过。全部验证使用现有登录，不取token、不改计费。

已派发真正原生DSH面板的stream、model详情、allow/reject实际文件、待批错误ACP ID/取消/stale审批、精确刷新不重放和续问；只有专用DSH_HOME/profile/loopback优先3208，须托管job并记录URL/stop。远端完成/失败自动回报，无需用户重复追问。NAS可用只读read-work-artifacts.mjs核对专用报告JSON和截图文件清单，禁止读取startup鉴权日志或凭据。随后实际取回work-official-probe.json和REPORT-WORK.md：official agentInfo Copilot1.0.114，sessionId40f689da-3953-4020-9026-e1fb52abf8e8，模型claude-sonnet-5.5，2个agent_message_chunk分别WORK_ACP_和OK，stopReason=end_turn，errors为空、finished=true，无工具权限请求。此为真实模型成功，不再存在旧Mac认证前置条件。0.1.1真正DSH网页全流程与订阅来源核查仍待远端后续实际证据。第9轮追加独立运行身份核对：任务profile实际路径为/home/zzl/projects/dsh-copilot-acp-validation/.dsh-home/profiles/copilotacp，已安装bundle实际版本0.1.1；运行中的Copilot native进程3028899，其exe指向官方@github/copilot-linux-x64/copilot，cwd在本任务copilot-workspaces/116bd3bb-6238-4e81-8595-072d2618a6a4。CLI入口解析到官方@github/copilot/npm-loader.js；启动器package.json版本1.0.110与实际ACP agent1.0.114分别记录，不混写、不自行推断更新过程。默认providers.json只查不存在，未读取凭据；工作区Host日志的独立交叉读取一次超时，没有重放写入或据此判定验收失败。证据work-runtime-audit.json。

第8轮只读核对原会话推进到seq494：RPC路径确认，Playwright缺失4个Chromium库已下载解包到任务.runtime/syslibs而非系统安装，原生DSH页面、Preview Notice与Copilot入口已实际打开；仅据此确认浏览器阶段已启动，不计为stream/permission/cancel/refresh通过。

### Checkpoint 11：work真实0.1.1验收与最终独立核对完成

真实网页最终session为plugin2b4777f8-5ddb-47b7-83f5-8b72ce17a4d5 / ACP7e84f089-83b9-4632-9b19-6b2d8dd8cb69，模型claude-sonnet-5.5。实际WORK_WEB_ACP_OK为2chunk；网页reject使denied不存在，allow_once使allowed精确ALLOWED_ACP（11bytes，无换行），错误ACP ID仍保持原pending，网页cancel使pending.txt不存在且旧ID拒绝。刷新seq43→43、prompts4→4、tools3→3、chunks11→11、文件mtime/size/content全不变，同ACP session回复REFRESH_CONTINUED。NAS独立读取137081bytes完整未截断Host journal，核对以上选项、实际文件与hash。未把原始思考正文/_meta带入投影。

第一轮失败确认为测试提示强制apply_patch，而该模型明确只有create；脚本又直接读不存在pending.toolCall。验证器只改自有测试脚本提示，不改包源码，重新用真实create完成。旧失败仍在Host历史。截图11早于回复渲染完成，NAS实看后要求补拍；原会话仅重启隔离实例只读回放同一archive，未重发prompt/写入，截图12实际显示Copilot REFRESH_CONTINUED与end_turn。已取回12张带SHA256的截图及replay-final-visible.json并实看关键图。

官方来源：既有CLI登录、官方@github/copilot入口/native、copilot-login，provider/token环境未转发，两个默认providers.json路径仅exists=false，独立DSH profile没有模型provider。只读核对86条advertised命令含usage/session/model，未执行这些命令，不复制Mac用量为work证据。具体付费套餐/账单后台未审计，但非BYOK配置路径已核实，账号/计费无改动。

实际URL http://127.0.0.1:3208/；主验收托管job bash-70791070cbd3423b，Preview回放bash-0b2c028930e34d98，最终回放bash-9b660793f3f449c0/PID3040511（12:42:33至12:43:27 Asia/Shanghai）均经job_kill停止。NAS04:51:48Z独立审计3208已释放、taskCopilotProcesses=[]。不是生产DSH重启/替换；只停止本任务隔离实例。

最终证据校验脚本verify-work-delivery.mjs对原包hash/字节、实际安装0.1.1、真实SDK和网页回复、错误/失效审批、精确刷新字段、独立文件效果、所有截图hash、稳定DOM不新增操作和清理状态逐项断言通过。产品实现未继续改动，无需重复已通过13协议/11mock回归或真实模型回合。工作源owner始终NAS。

协调元数据收尾：已用最终已接受的回放执行绑定copilot-acp-work-validation-011，reconcile确认result=succeeded、sessionRunning=false、quiescent=true；reviewArtifacts锁定设备端三个原始文件SHA256。当前task-center端口accept返回“Trusted remote artifact verifier is not part of the task-center port”，未假报协调器accepted；releaseWrites也未成功，声明仍保留。此为辅助登记器接口能力限制，已记录，不改共享插件、不绕过校验；产品产物仍由NAS交付一致性脚本实际验证通过。

## 来源

- https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server （2026-11-20 工具实际获取）
- 当前任务完整用户授权与运行时只读核查。
