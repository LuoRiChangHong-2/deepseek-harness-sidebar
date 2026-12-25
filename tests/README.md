# Tests

本目录包含 DeepSeek Harness Sidebar 的本地端到端测试脚本与 mock 服务，仅用于开发验证。

## 启动 mock 服务

```bash
node mock-server.js
```

mock 服务默认监听：

- `http://127.0.0.1:8765`：OpenAI 兼容接口、DeepSeek 账号 Anthropic 接口、mock OAuth 与页面测试；
- `http://127.0.0.1:8766`：跨域 iframe 测试页。

## 运行测试

1. 用独立测试配置启动 Chrome 或 Edge，开启远程调试端口（例如 `9333`），并把仓库根目录作为已解压扩展加载；
2. 在扩展管理页找到扩展 ID；
3. 设置环境变量并运行脚本：

```powershell
$env:DSH_EXTENSION_ID = "<extension-id>"
node e2e-test.js 9333 "Google Chrome"
node e2e-iframe-test.js 9333 "Google Chrome"
node e2e-screenshot-mode.js 9333 "Google Chrome"
node e2e-deepseek-account.js 9333 "Google Chrome"
node e2e-dsh-modes.js 9333 "Google Chrome"
node e2e-account-test.js 9333 "Google Chrome"
```

脚本参数通常为：`<CDP端口> <浏览器名称> [截图路径]`。

## 覆盖范围

- `e2e-test.js`：页面读取、权限模式、滚动、真实点击、输入；
- `e2e-iframe-test.js`：跨域 iframe 读取、跨 frame 查找/点击、自定义控件选项、iframe 滚动；
- `e2e-screenshot-mode.js`：截图模式、图像请求、截图点击；
- `e2e-deepseek-account.js`：mock OAuth PKCE、账号 Anthropic 流式响应、thinking、工具调用、截图、退出登录；
- `e2e-dsh-modes.js`：计划 / 目标 / 待办、`/plan`、`/goal`、目标持久化、多步工具调用；
- `e2e-account-test.js`：多 API 配置、API Key / 其他 OpenAI 兼容接口、切换与退出。

所有测试均使用本地 mock 数据，不访问真实账号或真实模型服务。真实账号手工验证脚本不包含在仓库中，避免包含本机凭据路径或读取个人凭据。