# Copilot 面板界面约定

模式：Operate。作为 DSH 现有界面中的局部插件入口，继承宿主字体、主题与边框变量，不引入独立品牌视觉。

- 左栏 Copilot 原生 panel entry；主区顶部标题与新建会话，随后会话状态/ID详情，正文流式消息，底部消息输入及取消。
- 工具权限区使用明确的操作标题、原始参数预览及“拒绝本次 / 允许本次”；不会提供永久允许。
- 模拟 agent 明确标识；断开/归档通过文字说明。
- 原生 button/select/textarea + label；可见 focus，细指针最小36px、粗指针44px；动态连接状态 role=status、错误role=alert，避免逐token播报。
- React文本渲染协议数据，不使用 innerHTML。消息仅在用户接近底部时跟随滚动。

界面 review 依据真实隔离 DSH Chromium 截图与viewport核查，见 evidence。上下文引擎下载失败，直接检查现有 DSH plugin ModuleLoader/sidebar/slot源代码与实际渲染；不以未运行的引擎检查冒充通过。
