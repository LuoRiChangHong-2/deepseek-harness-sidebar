# DeepSeek Harness Sidebar

一个面向 Chrome / Microsoft Edge 的 Manifest V3 侧边栏扩展，把 DeepSeek Harness 的能力带进浏览器：读取当前页面、滚动、真实鼠标点击、截图定位、DeepSeek 账号授权登录、计划 / 目标 / 待办模式、联网检索与多模型 API 接入。

界面采用 DeepSeek 风格的黑底蓝色主题，交互方式类似 Google Ask Gemini 侧边栏。

当前版本：`1.1.4`

---

## 功能概览

### 浏览器侧边栏与页面操作

- 侧边栏常驻当前标签页，支持流式回复、Markdown 渲染、思考过程展示与复制回复。
- 四种页面权限模式：

| 模式 | 读取页面 | 滚动 | 点击 / 输入 | 截图 | 说明 |
| --- | --- | --- | --- | --- | --- |
| 不滚动直接读取 | 是 | 否 | 否 | 否 | 只读取页面 DOM 文本，不滚动、不点击、不输入 |
| 只允许滚动浏览 | 是 | 是 | 否 | 否 | 可以滚动并读取页面内容，不可点击或输入 |
| 页面读取+点击 | 是 | 是 | 是 | 否 | 读取 DOM，并允许滚动、点击、输入元素 |
| 截图查看+点击 | 受限 | 是 | 是 | 是 | 每步附带真实截图、坐标参考图和可见目标列表；不提供 `read_page` |

- 跨域 iframe 支持：内容脚本注入所有 frame，支持读取、查找、滚动、点击横跨主页面与跨域 iframe 的元素。
- 真实浏览器点击：
  - 通过 `chrome.debugger` + CDP `Input.dispatchMouseEvent` 发送 `mouseMoved -> mousePressed -> mouseReleased`；
  - 页面收到 `event.isTrusted === true`，不使用合成 `el.click()`；
  - 主页面与 iframe 坐标自动换算到顶层视口；
  - 操作时页面显示虚拟鼠标指针与点击波纹；
  - 点击目标不可用或调试器无法附加时会明确报错，不会假装成功。
- `click_element` / `fill_element` 支持 ref、标准 CSS、`text=文字`、`:has-text("文字")`。
- `click_at(x, y)`：按截图坐标执行真实浏览器点击，适合 DOM 找不到、canvas、加密文字、iframe 内按钮等场景。

### 截图查看与精确坐标定位

- 截图模式每一步都会把真实图像作为图像输入发送给视觉模型，而不是只发送文字工具结果。
- 默认优先整屏截图：
  - 通过 `chrome.desktopCapture.chooseDesktopMedia(['screen', 'window'])` 选择一次屏幕或窗口；
  - 通过 `getUserMedia` 桌面流截取整屏/窗口画面；
  - 未授权或不可用时回退为页面可视区域截图 + 完整可滚动内容拼接截图。
- 页面坐标参考图：
  - 对网页视口截图叠加 0-1000 坐标网格和刻度；
  - `click_at(x, y)` 使用 0-1000 归一化坐标，自动换算成页面视口 CSS 像素；
  - 如果是跨域 iframe 内元素，真实鼠标点击仍落在顶层视口的同一坐标。
- 页面可见点击目标列表：
  - 每步自动收集可见按钮、链接、输入框、单选/复选选项及自定义可点击控件；
  - 附带文字标签、角色、禁用状态和对应的 `click_at(x, y)` 坐标；
  - 模型优先直接使用列表中的坐标，不再猜测要点哪里。
- 可调整页面截图区域：
  - 在侧边栏点击"调整截图区域"，页面上出现可拖动、可缩放的选框；
  - 支持拖动方框移动、拖动手柄缩放、在方框外重新绘制，Enter 确定 / Esc 取消；
  - 保存后只截取并裁剪该区域，坐标参考图与 `click_at` 坐标同步按裁剪区域换算；
  - 可随时"清除区域"恢复默认整屏截图；
  - 区域设置保存在本机浏览器存储中。
- 视觉模型校验：已知不支持图片输入的模型会阻止进入截图模式，并提示切换到支持视觉的模型。

### DeepSeek 账号登录（与 DeepSeek Harness 相同的浏览器 OAuth）

- 使用 PKCE 浏览器授权流程：
  1. 请求 `platform.deepseek.com/auth-api/v0/dsh/auth_init` 获取授权信息；
  2. 打开 `platform.deepseek.com/dsh/authorize` 完成账号登录与授权；
  3. 回调到本机 `127.0.0.1:53999/oauth/callback`；
  4. 调用 `auth_exchange` 换取账号 token。
- 不保存账号密码；token 只保存在本机 `chrome.storage.local`，关闭或重启浏览器后保持登录，直到主动退出或服务端失效。
- 账号推理走 Anthropic Messages API：
  - 端点：`https://api.deepseek.com/anthropic/v1/messages`
  - 认证头：`x-dsh-auth-token`
  - 模型示例：`deepseek-flash`（支持视觉）、`deepseek-v4-pro`（纯文本）
- 登录后自动读取账号可用模型列表。

### 多 API 与深度思考

- 支持的接入方式：
  - DeepSeek 账号（Harness 同款 OAuth）
  - DeepSeek API Key（官方）
  - DeepSeek Harness 本地 / 自建服务（OpenAI 兼容 `/chat/completions`）
  - 其他 OpenAI 兼容 API（OpenAI、OpenRouter、SiliconFlow、Ollama、vLLM 等）
- 深度思考：
  - DeepSeek 账号通道发送 Anthropic `thinking: { type: "enabled" }`，并支持 `output_config.effort`：`off / low / high / max`，默认 `high`；
  - 账号通道解析 `thinking` / `thinking_delta`，在回复中显示"思考过程"；
  - API Key 通道选择 `deepseek-reasoner` 时解析 `reasoning_content`。

### 运行模式：默认 / 计划 / 目标

映射 DeepSeek Harness 的核心运行模式：

- 默认模式：普通对话 + 当前页面权限允许的工具。
- 计划模式（`/plan`，`/plan off`）：
  - 模型先探索页面并调用 `exit_plan_mode` 提交计划；
  - 侧边栏显示计划审阅卡片，可批准、继续规划或输入反馈；
  - 批准后才开始执行。
- 目标模式（`/goal <目标>`、`/goal pause|resume|clear|edit`）：
  - 持久化目标、目标轮次与自动续行状态；
  - 提供 `get_goal` / `create_goal` / `update_goal` 工具；
  - 每轮结束后按 `<goal_round>` 自动继续，直到目标完成、暂停、阻塞或达到轮次上限；
  - 运行中或目标完成后仍可编辑目标；编辑已完成目标后会转为已暂停状态，可继续恢复；
  - 支持暂停、恢复、清除。
- 待办列表：`todo_write` 工具维护任务清单，侧边栏显示完成进度。
- 单轮工具步数：由设置中的 `maxSteps` 控制（默认 8），不设置上限。
- 运行中可继续输入消息：输入框不再禁用，发送后进入队列，在当前任务 / 目标轮次结束后自动发送；停止按钮可立即中止当前生成。
- 顶部选项区域可收起/展开，并记住收起状态。
- 每条助手回复提供复制按钮。

### 联网能力

提供两个不受页面权限模式限制的联网工具：

- `web_search`：DuckDuckGo HTML 检索，失败时回退到 Bing；
- `fetch_url`：抓取 http/https 页面并提取标题与正文文本。

---

## 安装

### 从源码加载（推荐）

1. 获取本仓库代码：
   ```bash
   git clone https://github.com/LuoRiChangHong-2/deepseek-harness-sidebar.git
   ```
2. 打开 Chrome：`chrome://extensions`，或 Edge：`edge://extensions`；
3. 打开右上角"开发者模式"；
4. 点击"加载已解压的扩展程序"，选择仓库根目录（包含 `manifest.json` 的目录）；
5. 点击浏览器工具栏中的 DeepSeek Harness 图标，或按 **Alt+Shift+D** 打开侧边栏。

> 修改了 `manifest.json` 的权限（例如添加 `debugger` 或 `desktopCapture`）后，必须回到扩展管理页点击"重新加载"，仅刷新网页或重开侧边栏不会加载新权限。

### 权限说明

`manifest.json` 声明了以下权限：

| 权限 | 用途 |
| --- | --- |
| `sidePanel` | 在浏览器侧边栏中显示界面 |
| `storage` | 保存模型配置、账号 token、页面权限、目标、待办、截图区域等 |
| `tabs` / `activeTab` | 读取当前标签页信息并与页面交互 |
| `scripting` | 在目标页面及 iframe 中注入点击准备脚本、读取视口、绘制区域选择框 |
| `webNavigation` | 等待页面导航与加载完成 |
| `desktopCapture` | 默认整屏 / 窗口截图 |
| `debugger` | 通过 CDP 发送真实浏览器鼠标事件，实现 `isTrusted = true` 点击 |
| `<all_urls>` 主机权限 | 在任意 http/https 页面及跨域 iframe 中读取、滚动、点击和截图 |

Chrome / Edge 在扩展使用 `chrome.debugger` 时会显示"正在调试此浏览器"提示条。这是浏览器的强制提示，扩展无法隐藏。当前实现会在进入点击类模式时附加一次并保持稳定，在切回只读/滚动、切换标签页或关闭侧边栏时断开，避免反复附加导致页面视口跳动和点击偏移。

---

## 使用指南

### 1. 配置模型

打开侧边栏右上角"管理" / 设置：

- **DeepSeek 账号**：选择"DeepSeek 账号"，点击"使用 DeepSeek 账号登录"，在打开的 DeepSeek 授权页完成登录；登录状态会在浏览器重启后保持。
- **DeepSeek API Key**：填写官方 API Key，选择模型。
- **DeepSeek Harness**：填写本地或自建 Harness 的 OpenAI 兼容服务地址（例如 `http://127.0.0.1:8000/v1`）及模型。
- **其他 OpenAI 兼容 API**：填写 Base URL、API Key 和模型名。

高级选项中可配置：

- 系统提示词；
- 最大工具步数 `maxSteps`（默认 8，不设上限）；
- 深度思考开关与推理强度（DeepSeek 账号通道）。

### 2. 选择页面权限

在侧边栏顶部"页面与运行选项"中选择：

- 仅读取：适合总结、问答，不改变页面；
- 仅滚动：适合长文阅读；
- 页面读取+点击：适合表单填写、点击按钮；
- 截图查看+点击：适合需要看图定位、canvas、iframe、复杂组件的页面。

### 3. 截图模式与区域选择

1. 切换到"截图查看+点击"；
2. 首次会弹出屏幕 / 窗口选择器，用于整屏截图授权；选择后浏览器会记住该来源，直到页面会话结束或刷新扩展；
3. 如只需要页面某个区域，点击"调整截图区域"，在页面上拖动 / 缩放选框，点击"确定"；
4. 之后每一步请求都会附带：
   - 整屏截图（默认）或裁剪后的区域截图；
   - 叠加 0-1000 网格的页面坐标参考图；
   - 页面可见点击目标列表（标签 + `click_at(x, y)` 坐标）；
5. 模型会优先调用 `click_at(x, y)` 或 `click_element`，点击时页面会显示虚拟鼠标与波纹。

### 4. 计划 / 目标 / 待办

- 输入 `/plan` 进入计划模式；`/plan off` 退出；
- 输入 `/goal <目标内容>` 创建目标；
- `/goal pause`、`/goal resume`、`/goal clear`、`/goal edit <新目标>` 管理目标；
- 在目标栏中也可直接编辑目标内容和最大轮次；
- 目标模式下模型通过 `get_goal` / `create_goal` / `update_goal` 更新进度，并可调用 `todo_write` 维护待办清单。

---

## 项目结构

```text
.
├── manifest.json            # Manifest V3 配置与权限
├── background.js            # Service Worker（侧边栏打开行为）
├── sidepanel.html           # 侧边栏页面结构
├── sidepanel.css            # DeepSeek 风格黑底蓝色主题
├── sidepanel.js             # 侧边栏主逻辑、模型接入、Agent Loop、工具实现
├── content.js               # 页面与 iframe 内容脚本
├── markdown.js              # Markdown 渲染
├── icons/                   # 扩展图标
├── tools/
│   └── make_icons.py        # 图标生成脚本（可选）
└── tests/                   # 本地端到端测试与 mock 服务
    ├── mock-server.js       # 模拟 OAuth / OpenAI / Anthropic / 测试页面
    ├── cdp.js               # Chrome DevTools Protocol 辅助
    ├── test-page.html       # 权限、点击、输入测试页
    └── e2e-*.js             # 页面、iframe、截图、账号、DSH 模式测试
```

`sidepanel.js` 的主要模块：

- 模型提供方与流式 API（DeepSeek 账号 Anthropic SSE、OpenAI 兼容 SSE）；
- DeepSeek OAuth PKCE 登录与账号模型列表；
- Agent Loop、工具定义与执行；
- 页面脚本通信、跨 frame 聚合、真实鼠标点击与坐标换算；
- 截图（整屏、页面、区域裁剪、坐标网格、可见目标列表）；
- 计划 / 目标 / 待办 / 斜杠命令；
- 消息队列、复制回复、选项区收起等 UI 逻辑。

---

## 本地测试

`tests/` 目录包含本地 mock 服务与端到端测试脚本，用于验证页面读取、跨域 iframe、截图、账号 OAuth、计划 / 目标模式等流程。

```bash
# 启动 mock 服务（默认监听 8765 / 8766）
node tests/mock-server.js

# 启动一个开启远程调试的 Chrome 测试配置（示例）
# 需先把本仓库作为已解压扩展加载，或使用 --load-extension 指向仓库目录
# 然后设置扩展 ID 为扩展管理页中显示的 ID：
#   PowerShell: $env:DSH_EXTENSION_ID = "<extension-id>"
# 运行测试（参数：CDP 端口、浏览器名称、可选截图路径）
node tests/e2e-test.js 9333 "Google Chrome"
node tests/e2e-iframe-test.js 9333 "Google Chrome"
node tests/e2e-screenshot-mode.js 9333 "Google Chrome"
node tests/e2e-deepseek-account.js 9333 "Google Chrome"
node tests/e2e-dsh-modes.js 9333 "Google Chrome"
```

说明：

- 测试脚本默认通过 CDP 端口 `9333` 连接测试浏览器，可在命令行参数中修改；
- 扩展 ID 通过环境变量 `DSH_EXTENSION_ID` 指定；未设置时使用开发环境的默认 ID；
- 测试使用本地 mock 模型与 mock OAuth，不会访问真实 DeepSeek 账号；
- 不包含任何真实账号凭据或浏览器用户配置。

---

## 故障排查

### 提示 `DEBUGGER_PERMISSION_MISSING` 或 `chrome.debugger` 不存在

1. 打开 `chrome://extensions` 或 `edge://extensions`；
2. 确认扩展版本为最新，且权限列表包含"调试程序 / debugger"；
3. 点击扩展卡片上的"重新加载"；
4. 关闭并重新打开侧边栏；
5. 如果已声明权限但仍不存在，完全退出并重启浏览器。

### 顶部反复出现"正在调试此浏览器"

- 这是 `chrome.debugger` 的浏览器级提示，无法由扩展隐藏；
- 当前实现会在进入点击类模式时保持一次稳定附加，不再每次点击反复弹出；
- 如不希望出现提示，请切回"不滚动直接读取"或"只允许滚动浏览"模式。

### 点击没有生效或提示调试器附加失败

- 确认没有打开该标签页的 DevTools；DevTools 可能占用调试会话；
- 确认标签页没有被其他调试器附加；
- 如果页面弹出滑块 / 图形验证码，真实点击可以触发验证流程，但自动拖动验证码仍需要人工完成。

### 截图模式提示模型不支持图片

- 切换到支持视觉的模型，例如 DeepSeek 账号的 `deepseek-flash`；
- 纯文本模型（如 `deepseek-v4-pro`、`deepseek-chat`、`deepseek-reasoner`）会被阻止进入截图模式。

### 整屏截图未生效

- 首次进入截图模式需要在浏览器弹出的选择器中选择屏幕或窗口；
- 如果取消或浏览器不支持 `desktopCapture`，会自动回退到页面可视区域截图 + 完整可滚动内容拼接截图；
- 如果设置了"页面截图区域"，会改用裁剪后的页面区域截图。

### 登录状态

- DeepSeek 账号 token 保存在本机 `chrome.storage.local`；
- 退出登录会清除本地 token；
- OAuth 回调固定使用本机 `127.0.0.1:53999`，请确保该端口未被占用。

---

## 隐私与安全

- 不包含任何硬编码 API Key、账号密码或登录 token；
- 模型配置、账号 token、截图区域、目标与待办只保存在本机扩展存储中；
- 页面截图、页面文本和工具参数会发送给你在设置中选择的模型服务 / API 提供方；
- 扩展申请了 `<all_urls>`、`debugger` 和 `desktopCapture` 等敏感权限，请仅在可信环境中安装和使用；
- 请遵守目标网站的使用条款与相关法律法规，仅在你被授权访问和操作的页面上使用本扩展。

---

## 已知限制

- `chrome.debugger` 提示条无法隐藏；
- 自动点击无法绕过需要人工交互的滑块或图形验证码；
- 截图模式依赖支持图像输入的模型；
- 整屏截图需要用户首次授权选择屏幕 / 窗口；
- 页面 DOM 完全封闭、跨域且禁止脚本注入的受限页面可能无法读取或定位元素；
- 跨 iframe 的真实点击依赖顶层视口坐标换算，页面发生滚动或布局变化后应以最新截图和坐标参考图为准。

---

## 许可

本仓库未附带默认开源许可证。如需公开发布或允许他人复用，请自行添加合适的 `LICENSE` 文件。