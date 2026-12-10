# CNB MCP Gateway 开发约束

- 管理后台的确认弹窗、消息气泡、表单校验提示、工具提示统一使用项目自有 HTML/CSS/JS 组件。禁止使用浏览器原生 alert、confirm、prompt、reportValidity 或 title 属性气泡；表单启用 novalidate 并通过自有提示反馈。可使用自定义样式的 HTML dialog 作为可访问的页面内弹窗容器。普通输入与选择控件保持原有交互。
- 停用接入、重签访问令牌等危险操作统一复用 confirmOperation，清楚提示影响；默认聚焦取消，提交中阻止重复确认及关闭，不自动重试结果不确定的变更。
- 成功/失败反馈统一由自有消息气泡或所在弹窗的提示区域展示；一次性访问密钥仅在凭据弹窗中展示，不记录、不在 Toast 中展示。
- 前端变更必须运行 test-admin-ui-contract.mjs 及 Playwright 验收，检查实际桌面/手机操作、取消、异常、执行中状态和零原生浏览器弹窗/校验气泡。UI 变更不得改变后端权限和持久化边界。

- 管理后台 /admin 应为自包含 HTML，打包时嵌入静态 JS 并计算 CSP SHA-256 哈希；保持 form-action 'none'，禁止脚本未初始化时启用登录控件，登录表单不得使用原生 GET 或命名凭据字段。浏览器测试必须覆盖仅 /admin 和 /api/* 可达、脚本路由被拦以及 CSP 阻止执行的场景。

- OAuth 用户授权页必须使用真实浏览器 HTTPS 表单回归，不能只用手动填充 Origin/Cookie 的协议模拟测试。授权页 Referrer-Policy 采用 strict-origin，回调与 API 保留 no-referrer，禁止为兼容性放宽来源、CSRF Cookie、PKCE 或回调校验。错误提示不得输出密钥、Cookie、授权码或 state。

- 会话生命周期管理仅作用于 HTTP MCP 协议状态。回收必须先冻结预览范围，确认时服务端原子复查活动版本及处理中/排队保护；不得因此停止 Worker、撤销 OAuth、删除工作区或自动重放工具。管理列表不暴露真实 MCP Session ID/凭据，查询统计不触发删除。容量与定时巡检独立；必须覆盖实际 HTTP 竞态及 Playwright 操作。
