# 官方 ACP 真实验收的补充核查依据

日期：2026-11-20。来源为实际获取的 GitHub 官方文档正文，不是模型对 CLI 的猜测。

- [Copilot CLI ACP server](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server)：stdio 是推荐的自定义前端子进程传输；stdout只用于NDJSON。
- 同页明确：ACP可使用 `COPILOT_PROVIDER_*` 或providers配置文件的BYOK设置而不要求GitHub登录。因此newSession成功本身不等于订阅已验证；测试进程采用环境白名单，仍需以实际模型/usage及非敏感官方provider信息核查。
- 同页“Using slash commands”：支持的内建命令通过available_commands_update通知声明，这份列表是权威集。已支持的 `/usage`、`/session info` 以ACP普通prompt发送，但由CLI直接处理；信息命令不调用模型。不要执行未声明命令后再把模型文本视为官方状态；不要运行可能包含敏感环境的 `/env`。
- [CLI command reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference) 是环境变量和命令选项的官方入口。未读取任何凭据正文、未修改既有计费。

返工执行中新增处理：首次单行base64经过read工具会被截断2000字符，Mac据此拒绝损坏包。NAS改用76列编码、在run_code内实际decode+SHA256核对，再发送206行完整数据；实际11731bytes，SHA256 ad1daf7871af51f6836facc8f3ac1c2a1323d99ca853773bcd09a52aed12fc87。发送request remote-34f58a3edfb42f0db7727c0017d3b9847c10ac6c。远端仍必须核对相同hash才可安装。此传输调整未改变包内容、源码owner或写范围。

远端第一条真实prompt得到end_turn，但通知采集代码取错SDK2.8回调params层级，暂不判为CLI无回复；必须修正取证脚本并保留先前结果后实际重验。所有结果以远端实际文件/协议事件为准。
