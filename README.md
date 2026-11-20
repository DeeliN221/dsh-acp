# DSH Copilot ACP prototype

DSH Web **插件面板**，Host 启动官方 `copilot --acp --stdio`。这不是替换 DSH 核心聊天后端，也不自动继承 DSH 工具、记忆或子智能体。要求 DSH 0.2.2-rc.1、Node >=22，以及用户已通过官方 CLI 登录的 Copilot 订阅。

## 状态

官方 CLI 1.0.114 的 initialize 已成功，但 session/new 实际返回 Authentication required。**尚未完成官方模型/订阅、真实工具审批等验收。** 协议 mock 与真实 DSH 插件页面验收单独记录于 REPORT.md、evidence/。不得将 synthetic fixture 回复当作 Copilot 回复。

## 构建和安装

`npm ci --ignore-scripts`、`npm run build`、`npm test`、`npm pack`。

将生成的 tgz 通过 `dsh plugin --profile <隔离profile> add <绝对tgz路径>` 安装到**独立 DSH_HOME**，并在该 profile package manifest 的 `dsh.profile.bundles` 启用 `dsh-copilot-acp`。仅 dependencies 不等于启用 bundle。用 profile patch 覆盖同名条目完整 config，见 examples/isolated.patch.yml。executable 为核实后的官方 CLI 路径，workspaceRoot/stateDir 必须是原型专用目录。

Bundle 对 DSH 0.2.2-rc.1 的 connection 条目补充 `inject: [webStartup, webServer]`，解决 RPC channel 挂载时 provider 定义域缺 webServer 的已复现问题；不修改 DSH runtime 源码、不覆盖 connection config。

首次创建独立 profile：`DSH_HOME=<隔离home> dsh --profile copilot-acp-poc --from-default-profile web --dump-config`。安装配置完成后启动：`DSH_HOME=<隔离home> dsh --profile copilot-acp-poc --host 127.0.0.1 --port 3188 --no-open`。不要重复 --from-default-profile（会替换配置）。

首次访问使用**本实例启动终端打印**的鉴权链接；不要把链接/凭据放入报告或截图。后续地址 http://127.0.0.1:3188/。不开放 ACP TCP。远程访问需现有安全隧道，本原型不修改生产入口。

## 使用与会话语义

打开 DSH 左栏 Copilot → 新建会话 → 发消息。会话详情显示原始 ACP session ID、模型与专用测试目录。权限请求展示 agent 原始 once 选项，逐次点击允许/拒绝；无永久允许。取消立即使待批请求失效，CLI 不响应则终止该会话进程。每个会话独立子进程，审批绑定 plugin session、ACP session、turn、request ID。

刷新从 Host 重接活动会话并按 seq 拉取显示记录。断网不自动批准，待批请求超时失效。Host 重启后的记录为**只读归档**。官方 capability 声明 loadSession=true 仅代表协议能力；本版未实现/验证重启恢复，不重发历史冒充 resume。

## 安全登录与数据

缺登录时，在运行 Host 的同一机器、同一用户终端，运行已核实官方 CLI 的 `copilot login --device-code`，由用户在 GitHub 官方页面完成设备授权。不提供 token 给本插件、不从编辑器/Magpie复制凭据、不用 --with-token。完成后新建 Copilot 会话。本任务未执行登录、未修改账号和计费。

Host 仅继承基础路径/用户环境与代理，不传 DSH 的 token/BYOK 环境；CLI 自己读取其官方登录。已有 CLI 配置可能影响 provider/权限策略，真实验收前须经官方 CLI 核查，不能仅凭 env 过滤宣布订阅已验证。journal 保存提示、回复及权限参数，可能含业务信息，位于配置的 stateDir、文件mode600；不上传 .runtime。工作目录限制是会话 cwd 和逐次审批，不是 OS 沙箱；本原型未声称 CLI 不能执行越界路径命令。

## 验证

`npm test`：标记 synthetic 的真实 stdio 子进程。`node scripts/probe-official.mjs`：只探测隔离官方 CLI initialize/new，不调用模型/登录。`scripts/browser-e2e.mjs`：Playwright 在真实 DSH 页面逐次点击，核对实际文件、取消与刷新。浏览器及库位于 .runtime（不属于产品依赖）；Debian库准备脚本仅下载解压、不系统安装。

REPORT.md 记录运行 job、停止方法、产物和未验证项。生产 profiles 与已有 NAS/Mac DSH 服务均未修改/重启。
