# DuolaWork 4.3 内置浏览器 Playwright 化重构方案与验收标准

- **文档版本**：v1.0
- **编写日期**：2026-12-09
- **适用仓库**：`32号-Agent-Hub`
- **基线版本**：`v4.2.6`（commit `d74a00c`）
- **核心目标**：在不弹出独立本机 Chrome、不抢占用户桌面焦点与日常浏览体验的前提下，将 DuolaWork 内置浏览器从自研裸 CDP 脚本彻底重构为「**右侧栏 `WebContentsView` + 开源 `playwright-core` 引擎 + 进程内零端口传输**」架构，并给出可量化、可自动化回归的验收标准。

---

## 1. 背景、问题复盘与设计原则

### 1.1 现网问题复盘

在 `v4.2.6` 及之前版本中，DuolaWork 内置浏览器采取的是「Electron `WebContentsView` 视图外壳 + 自研裸 CDP 自动化脚本（[`desktop/preview-cdp.cjs`](../desktop/preview-cdp.cjs) 与 [`desktop/preview-dom.cjs`](../desktop/preview-dom.cjs)）」方案。在本地简单开发页上基本可用，但一进入 Google Flow 等现代重型 SPA 网站，自研裸 CDP 层的结构性短板立刻暴露：

1. **事件可信度与控件兼容性脆弱**：`element.click()`、`textContent = ...` 属于非可信合成操作，React / Lexical / Slate / ProseMirror / Angular Material 等框架监听 `isTrusted`、`pointerdown`、`beforeinput` 时极易静默失效；虽然 `v4.2.6` 通过补丁缓解了部分场景，但跨 iframe、Shadow DOM、动画位移与遮挡重试仍缺系统化引擎。
2. **AX 快照膨胀与定位不稳定**：手写全量 `Accessibility.getFullAXTree` 拼接 JSON，在复杂页面上单次快照高达 `~99 KB`（包含大量装饰/静态噪声节点），Agent 不得不写脚本裁剪才能阅读；`backendDOMNodeId` 在 SPA 重渲染后也容易失准。
3. **弹窗与登录链路断裂**：[`desktop/preview.cjs`](../desktop/preview.cjs) 中 `setWindowOpenHandler(() => ({ action: 'deny' }))` 一刀切拦截了所有新开窗口，导致第三方 OAuth 授权登录或 `target="_blank"` 页面无响应。
4. **隐藏态帧冻结风险**：Electron `WebContentsView` 在折叠右侧栏或切换标签页后被移入隐藏窗口，若无独立的操作队列与显隐唤醒机制，截图和部分页面交互容易超时阻塞（这也是 T3 Code 在 `pingdotgg/t3code#16567`、`#23936` 等开源 issue 中踩过的同一类问题）。
5. **维护成本线性上升**：每遇到一个新编辑器、新下拉组件或新验证形态，都要往百余行裸 CDP 脚本里打补丁，与业界已经成熟并持续迭代的开源方案重复造轮子。

### 1.2 产品与工程设计原则

1. **零打扰优先（内置 `WebContentsView` 不动）**：继续把浏览器嵌在 DuolaWork 右侧栏（以及用户主动触发时的独立弹出窗）中；**不拉起独立本机 Chrome 窗口**，不抢用户桌面焦点，不干扰日常 Chrome 标签页、书签和账号登录态。
2. **自动化层全面借力开源成品（`playwright-core`）**：放弃手写 CDP 动作和 AX 树序列化，直接采用仓库已锁定且经过百万级页面验证的 **`playwright-core`（当前锁版本 `1.65.1`）**。它零外部运行时依赖，可直接连接 Electron 45.5 内置 Chromium，**无需额外下载几百 MB 的浏览器二进制**。
3. **协议兼容、平滑演进**：上层 MCP 工具名与核心契约保持向后兼容，复用 [`src/server/preview-workspace.ts`](../src/server/preview-workspace.ts) 已建立的 `full_access` 免确认与 `allow_origin` 站点授权体验。
4. **安全边界只增不减**：禁止通过 `--remote-debugging-port` 在本机暴露全浏览器调试端口；主窗口、工作区文件与敏感凭证保持严格隔离。

### 1.3 非目标（Non-Goals）

- **不自动破解或绕过真实人机验证**：遇到屏幕可见且阻断业务的 CAPTCHA / Turnstile / 二维码 / 账号密码 / OTP 支付框，必须立即停止自动化并交还人类用户手动处理。
- **不劫持用户日常本机 Chrome**：不在用户正常使用的 Chrome 进程注入调试参数或抢占窗口控制权。
- **不放宽前端体积门禁**：[`scripts/build-app.mjs`](../scripts/build-app.mjs) 的 `coreJsGzipBytes < 280 KiB` 约束必须持续满足。
- **不回退 `v4.2.6` 已修复的体验**：保持打字无闪烁、住宅代理配置生效及 `full_access` 权限模型不变。

---

## 2. 总体架构与关键技术选型

### 2.1 四层目标架构

```mermaid
flowchart TB
  UI["UI 层: PreviewPane.tsx (右侧栏容器 / 多标签 / 地址栏 / 下载与弹窗提示)"]
  SVC["服务端层: PreviewWorkspace (12 个 preview_* MCP 工具 / URL 校验 / full_access 与 allow_origin 审批)"]
  HOST["Electron 宿主层: preview.cjs (WebContentsView 生命周期 / persist partition / 代理热更新 / 受控弹窗标签 / 安全下载)"]
  BRIDGE["零端口 CDP 桥接层: preview-cdp-transport.cjs (ConnectOverCDPTransport / 仅限当前预览 webContents)"]
  PW["Playwright 引擎层: preview-playwright.cjs (playwright-core@1.65.1 ariaSnapshot YAML / getByRef / 动作引擎 / TabActionQueue)"]
  GUARD["安全与隔离层: preview-guard.cjs (敏感字段与可见验证码守卫 / evaluate 白名单 / 独立 isolatedView htmlPreview 与录屏)"]

  UI -->|"IPC command & previewVisibility"| HOST
  SVC -->|"desktop bridge preview.agent"| HOST
  HOST --> BRIDGE
  BRIDGE -->|"进程内消息传递 (无 TCP 端口)"| PW
  PW --> GUARD
  HOST -->|"will-download / setWindowOpenHandler"| UI
```

各层职责边界如下：

| 层级 | 对应模块（现有 / 规划） | 核心职责 | 明确不负责 |
| --- | --- | --- | --- |
| **UI 展示层** | [`src/web/PreviewPane.tsx`](../src/web/PreviewPane.tsx) | 锚点定位、`pointerdown` 菜单预隐藏（零键盘闪烁）、多标签与录制控制、错误/下载状态提示 | 自动化动作、页面 DOM 读写 |
| **服务端授权层** | [`src/server/preview-workspace.ts`](../src/server/preview-workspace.ts)、[`src/shared/preview-protocol.ts`](../src/shared/preview-protocol.ts) | MCP 工具注册、`full_access` / `allow_origin` 审批、本地上传路径校验、快照图片与录像文件持久化 | 直接操控 Chromium |
| **Electron 宿主层** | [`desktop/preview.cjs`](../desktop/preview.cjs) | `WebContentsView` 管理、多配置会话隔离、热代理切换、可控弹窗、下载落盘与浏览器外观/视口控制 | 拼接 AXTree、模拟点击逻辑 |
| **零端口 CDP 桥接** | `desktop/preview-cdp-transport.cjs`（新增） | 实现 `ConnectOverCDPTransport`，把 Playwright 的 Browser/Page/OOPIF CDP 指令转发给单一预览页 `webContents.debugger` | 监听本地 TCP 端口、接触 `mainWindow` |
| **Playwright 引擎** | `desktop/preview-playwright.cjs`（新增，替代 `preview-cdp.cjs`） | 连接、Page 绑定、`ariaSnapshot({ mode: 'ai' })`、`getByRef()`、全套动作等待与重试、`TabActionQueue` 防死锁 | 自研坐标换算与手写节点解析 |
| **安全守卫层** | `desktop/preview-guard.cjs`（基于 [`desktop/preview-dom.cjs`](../desktop/preview-dom.cjs) 演进） | 私密表单与可见验证码检测、隐形 reCAPTCHA 放行、`evaluate` 受限上下文、隔离 `htmlPreview` 与 Screencast 录屏 | 对外部网站自动填密码或点验证码 |

---

### 2.2 关键架构决策：进程内零端口 `ConnectOverCDPTransport` vs 本地调试端口

T3 Code 采用的是「CDP 中继 + `playwright-core` `connectOverCDP`」架构。DuolaWork 对其做进一步收紧：**直接在 Electron 主进程内实现 `playwright-core` 官方公开的 `ConnectOverCDPTransport` 接口，不开任何 TCP `--remote-debugging-port`。**

经核查仓库 `node_modules/playwright-core/types/types.d.ts`（`v1.65.1`），`chromium.connectOverCDP` 直接支持传入进程内自定义 `transport` 对象：

```ts
export interface ConnectOverCDPTransport {
  open?(): void;
  send(message: object): void;
  close(): void;
  onmessage?: (message: object) => void;
  onclose?: (reason?: string) => void;
}
```

两条接入方式对比如下：

| 对比维度 | 进程内 `ConnectOverCDPTransport`（主选方案） | `--remote-debugging-port` 回环过滤代理（M0 备选方案） |
| --- | --- | --- |
| **本机攻击面** | **零新增 TCP 监听端口**，本机其他进程无法接入 | 需开启回环端口（须严格校验随机 256-bit 路径 token 与 Host 头） |
| **主界面隔离** | 桥接器只持有指定 `entry.view.webContents`，`mainWindow`（`http://127.0.0.1:8780`）物理不可见 | 需额外解析 `/json` 与过滤 `Target.getTargets`，确保主窗口 target 不被枚举 |
| **打包与进程模型** | 100% 运行在桌面主进程内，无子进程通信开销、无端口冲突 | 需管理 WS/HTTP 服务生命周期与异常端口释放 |
| **Electron 兼容风险** | Electron `webContents.debugger` 对 `Browser.*` 全局域命令支持有限，需在 Transport 中提供轻量应答 shim | 依赖全局 browser-level DevTools endpoint，同样需处理多窗口隔离问题 |

#### `WebContentsCDPTransport` 协议映射要求

`desktop/preview-cdp-transport.cjs` 需围绕单个预览 `WebContentsView` 实现标准 CDP JSON-RPC 路由器：

1. **Browser-level 命令（主进程应答或合成路由）**：
   - `Browser.getVersion`：返回合规 Chrome 版本号、Electron Chromium `userAgent` 及 `protocolVersion: '1.3'`（供 `CRBrowser` 初始化版本能力，避免 `majorVersion` 解析失败）。
   - `Browser.getBrowserContexts`：仅返回一个默认 context（`browserContextIds: []` 或合成 id），不暴露其他用户配置分区。
   - `Browser.setDownloadBehavior`：返回 `{}` 并同步委托 Electron `session` `will-download` 处理，防止 Playwright 初始化报错。
   - `Target.setAutoAttach`（无 `sessionId` 且带 `flatten: true`）：记录主 target 为虚拟 `targetId = entry.id`、合成主 `sessionId = 'main:' + entry.id`，向 Playwright 推送一次 `Target.attachedToTarget`（`type: 'page'`、`url`、`attached: true`、`waitingForDebugger: false`）。
   - `Target.getTargetInfo` / `Target.getTargets` / `Target.activateTarget` / `Target.createTarget`（按需仅允许新建同对话可控标签或拒绝非法创建）：始终将视图作用域锁死在当前白名单 preview tab 内。
2. **Page-level 与 OOPIF 路由**：
   - 发往主 `sessionId` 的 CDP 命令透传至 `entry.view.webContents.debugger.sendCommand(method, params)`。
   - 发往子 `iframe`（OOPIF）`childSessionId` 的 CDP 命令透传至 `entry.view.webContents.debugger.sendCommand(method, params, childSessionId)`。
   - 监听 `webContents.debugger.on('message', (_e, method, params, childSessionId))`：
     - 主页面事件包装上主 `sessionId` 后通过 `transport.onmessage` 推送给 Playwright；
     - OOPIF 事件原样保留 `childSessionId` 推送，同时转发 `Target.attachedToTarget` / `Target.detachedFromTarget`。
   - **异常隔离与自愈**：`webContents.debugger.on('detach')` 或 `render-process-gone` 时立即触发 `transport.onclose()` 并清理缓存的 Playwright `Browser`/`Page` 实例，下次调用按需重建，绝不留悬空引用。

#### M0 门禁决策（Go / No-Go Spike）

正式编码替换前，必须先用最小 Spike 脚本验证：**在 Electron 45.5 真实主进程中，用 `chromium.connectOverCDP(new WebContentsCDPTransport(entry))` 能否成功完成连接并驱动一个含普通按钮、`contenteditable` 输入框和同源/跨域 `<iframe>` 的页面执行 `page.ariaSnapshot({ mode: 'ai' })` 与 `page.getByRef(ref).click()`。**

- **通过**：直接推进主选方案（零端口进程内 Transport）。
- **不通过（仅当确认存在 Electron `webContents.debugger` 无法 shim 的硬协议断层时）**：立即停下来切换至备选方案——由主进程通过隔离策略开启仅允许本地带随机高熵路径鉴权、且彻底过滤非 preview target 的只读白名单中继，再用 `chromium.connectOverCDP` 连接。严禁未经评估暴露裸调试端口。

---

## 3. 核心模块详细设计

### 3.1 快照与 Ref 定位引擎（`desktop/preview-playwright.cjs`）

彻底移除手写 AX 遍历，直接调用 Playwright 1.65.1 原生能力：

```js
// 1. 生成面向 LLM 优化的紧凑 YAML 无障碍树（原生穿透 iframe 与 Shadow DOM，自动生成 ref）
const yaml = await page.ariaSnapshot({ mode: 'ai', depth: args.depth, timeout: 10_000 });

// 2. 通过稳定 ref 直接还原 Playwright Locator 执行操作
const locator = page.getByRef(args.targetId);
await locator.click({ timeout: 12_000 });
```

1. **快照输出契约（向后兼容 + 结构升级）**：
   - 在返回对象中提供 **`snapshot`（Playwright AI YAML 字符串，含 `[ref=e2]` / 跨帧 `[ref=f1e3]` 等标记）**，并设置字符上限截断保护（例如最大 `48 KiB`，超出附带截断提示与建议传入 `depth` 缩小范围）。
   - 同时保留 `title`、`url`、`tabId`、`revision`、`sensitive`、`errors` 及精简的 `targets` 列表（仅包含带 `ref` 的可交互节点摘要），确保既有工具调用方与前端/测试平滑过渡。
   - **压缩效果**：借助 Playwright 原生 ARIA snapshot 裁剪，典型重型 SPA（如 Google Flow）的快照体积预期由当前 ~99 KB 降至 **15 KB 以内**（压缩率 >= 80%）。
2. **`revision` 与过期保护**：
   - 保持 `preview.cjs` 的 `entry.revision` 递增机制（每次主框架导航自增）。
   - 若请求携带 `revision` 与当前不一致，或 `getByRef(targetId)` 在动作等待期超前失效（元素脱离 DOM / 节点已换），返回明确的中文可恢复提示（「预览页面已变化，请重新获取 `preview_snapshot`」），禁止误点错位元素。

---

### 3.2 动作、等待、对话框与求值映射

将 `src/server/preview-workspace.ts` 定义的交互动作全部映射至 Playwright 原生引擎，由 Playwright 内部负责「等待元素 attached/visible/stable、自动滚动到视口中心、避开遮挡校验、真实 CDP 键鼠合成、iframe 自动路由」：

| 工具 / Action | 现有实现缺陷 | Playwright 目标实现与策略 | 默认超时 & 边界处理 |
| --- | --- | --- | --- |
| `click` | 手写坐标 + 缺乏等待与遮挡检查 | `await locator.click({ timeout })`；对同一目标连续两次因动画遮挡失败后明确报错交还 | `12,000ms`；若目标在敏感检查中命中 `password`/私密语义，先阻断再点击 |
| `type` | 自定义 `callOn` + 手工 `Selection` + `Input.insertText` 易漏边缘编辑器 | 1.先执行文本安全校验（保留 `sensitive` 与凭证正则，**允许提示词中的纯 6 位数字**）；2.普通 `<input>`/`<textarea>`：优先 `locator.fill(text)`；3.富文本 `[contenteditable]`（如 Lexical / ProseMirror / Slate）：`locator.click()` 聚焦后按平台全选清空（macOS `Meta+A`，其他 `Control+A` + `Backspace`），再 `fill` 或 `pressSequentially(text)` / CDP `insertText` 回退，确保 `beforeinput` 与框架内部状态同步 | `12,000ms`；超出 `16,000` 字符或命中 `readOnly`/`aria-readonly` 直接拒绝 |
| `hover` | 手工取中心坐标发 `mouseMoved` | `await locator.hover({ timeout })` | `10,000ms`；受站内守卫保护，跳过多步弹窗 |
| `select` | 手工设置 `select.value` 不兼容自定义 listbox | 若原生 `<select>` 则 `locator.selectOption(value)`；同时对自定义 ARIA `combobox`/`option` 给出点击触发指导 | `10,000ms` |
| `drag` | 10 步手写坐标插值，无法应对动态目标 | `await sourceLocator.dragTo(targetLocator, { timeout })` | `12,000ms`；执行前后均通过敏感页面守卫 |
| `upload` | 原生 `DOM.setFileInputFiles` | 保持服务端 [`preview-workspace.ts`](../src/server/preview-workspace.ts#L61-L62) 工作区目录白名单强校验后，调用 `await locator.setInputFiles(files, { timeout })` | `10,000ms`；仅允许线程绑定工作区内的常规文件，单次最多 20 个 |
| `press` | 手工查虚拟键码映射表 | 聚焦后调用 `await locator.press(key, { timeout })`（仅放行白名单安全按键与常见快捷键如 `Enter` / `Escape` / `Tab` / `Arrow*` / 组合键） | `8,000ms` |
| `scroll` | `Runtime.evaluate('scrollBy(...)')` | 主页面 `page.mouse.wheel(deltaX, deltaY)` 或聚焦容器滚动，单次夹紧到 `[-2000, 2000]` | 无阻塞等待；执行后触发一次轻量状态同步 |
| `wait_for` | 100ms 轮询 `Runtime.evaluate` | 组合 `page.locator(selector).waitFor()`、`page.getByText(text).first().waitFor()`、`page.waitForURL(...)`；每次进入与结束均执行验证码与隐私守卫 | 上限 `15,000ms` |
| `dialog` | 监听原生 CDP 事件 | 启动时挂载单一 `page.on('dialog')` 监听器缓存待处理弹窗元数据（消息经 `redact` 脱敏）；Agent 调 `preview_dialog` 时执行 `dialog.accept(promptText)` 或 `dialog.dismiss()` | 不再使用 `Promise.race` 与 `Runtime` 碰撞；待处理对话框未处理前阻塞其他页面操作 |
| `evaluate` | 仅支持 main context | 先检查安全表达式黑名单（禁止 `cookie` / `localStorage` / `sessionStorage` / `indexedDB` / `credentials` / `clipboard` / `fetch` / `XMLHttpRequest` / `WebSocket` / `sendBeacon` / `captcha` 关键词）并在 isolated world 执行受限求值（严格限制 64 KiB + 返回脱敏），防止读取会话凭据 | `5,000ms` |

---

### 3.3 Electron 内嵌三大顽疾系统性治理

#### 1. 受控弹窗与 OAuth 登录（彻底解决「点登录没反应」）

当前 [`desktop/preview.cjs`](../desktop/preview.cjs#L43) 直接写死 `contents.setWindowOpenHandler(() => ({ action: 'deny' }))`，既拦截了 `about:blank` 攻击测试，也把正常外部链接和 OAuth 第三方登录一并打死。v4.3 改为**分级受控弹窗策略**：

- **继续严格拦截**：`about:blank`、`javascript:`、`data:`、`file:`、`chrome://`、`electron://` 以及非 loopback HTTP / 同工作台回环地址（确保 [`tests/electron-preview.test.ts`](../tests/electron-preview.test.ts) 的弹窗与 SSRF 防护校验 100% 继续通过）。
- **普通新窗口链接（`target="_blank"` 或无 `opener` 依赖的 HTTPS URL）**：通过 `setWindowOpenHandler` 返回 `{ action: 'deny' }` 并在当前 `threadId` 的同一 `profileId` 下自动**打开一个内置预览新标签页**（受每对话最多 8 个标签页上限约束）并切换激活，**零桌面窗口弹出**。
- **OAuth / 需要 `window.opener` 回调的登录弹窗**（URL 命中常见身份认证域名或 `features` 明确要求小窗认证，且同工作台已授权）：允许以 `out-of-window` 轻量模式打开**附着在同一 `persist` session 分区的受控 `BrowserWindow` 子窗**（`parent: mainWindow`、`modal: false`，禁用 `nodeIntegration` / 启用 `sandbox` & `contextIsolation`），保持 `window.opener` 与 `postMessage` 通道完整；授权完成关闭弹窗后，焦点自动回归 DuolaWork 主窗口当前预览页，不打断原页面状态。

#### 2. 隐藏态防死锁与单标签串行队列（避开 T3 Code 已知坑）

针对侧边栏收起、切换「改动/文件/终端」标签页或切换到其他对话导致 `WebContentsView` 离屏挂起引发 Playwright 超时的问题，引入 **`TabActionQueue` + 分级超时 + 状态唤醒恢复机制**：

```text
Agent 请求 (snapshot / act / screenshot / evaluate)
   │
   ▼
[TabActionQueue(tabId)] ── 严格单标签 FIFO 串行，后请求不并发踩前请求
   │
   ├─► 1. 若视图当前处于隐藏宿主 (hiddenHost)：
   │      暂时置于 hiddenHost 可见离屏绘制状态，触发一次 frame paint 预热（仅针对需要绘制的 screenshot / click / drag）
   ├─► 2. 绑定分级 Timeout + AbortSignal：
   │      - status: 2s | navigate: 20s | snapshot: 10s | screenshot: 8s | act: 12s | wait_for: <=15s
   ├─► 3. 执行 Playwright 操作
   │      └─ 若超时或底层报 Target crashed / render-process-gone：
   │         立即释放卡死的 Transport & Browser 实例，清理队列占用标志，返回可重试错误；下一请求自动重建连接
   └─► 4. finally：
          按进入前状态精确恢复 hiddenHost 可见性，防止后台窗口泄露视觉画面
```

**关键保障**：单个慢操作或卡死页面最多占用该标签一个操作超时周期即自动熔断清理，**绝不阻塞同一应用内其他对话或主界面的交互**。

#### 3. 代理热更新、Client Hints 指纹一致与安全下载

- **代理热更新**：`desktop/preview.cjs` 记录每个 `profileId` 最近一次生效的 `lastAppliedProxyUrl`；在 `navigate()` / `open()` 执行前重新检测 `readPreviewProxyUrl()`，若用户在 `~/.config/agent-hub/config.json` 中修改了 `browserProxyUrl`（如切换住宅代理端口），无需重启桌面端即可动态调用 `storage.setProxy(...)` 生效（`DUOLAWORK_V2_TEST_MODE === '1'` 下保持跳过）。
- **UA 与 Client Hints 统一伪装**：不仅通过 `storage.setUserAgent(...)` 移除 `Electron/...` 与 `DuolaWork/...`，同时在 `storage.webRequest.onBeforeSendHeaders` 中清理或规范化 `Sec-CH-UA` 与 `Sec-CH-UA-Full-Version-List` 请求头中的 `"Electron"` / `"DuolaWork"` 品牌条目（如无真实 Chrome 品牌冲突则统一为标准 Chromium/Chrome 标头），减少站点基于 Client Hints 的异常拦截。
- **用户下载可追溯**：保留 `DUOLAWORK_V2_TEST_MODE === '1'` 下的默认阻止规则；正常桌面模式下将安全文件名落盘到 `app.getPath('downloads')`（自动防路径穿越与重名序号去重），并通过 `dw2:preview-state` / 事件提示最近完成下载的文件名，方便用户与 Agent 感知结果。

---

### 3.4 安全护栏与隐私隔离（继承并强化）

1. **网络与协议白名单**（复用 [`src/shared/preview-protocol.ts`](../src/shared/preview-protocol.ts)）：仅放行 `https://` 与精确本机回环（`localhost`、`127.0.0.1`、`[::1]`）；主框架及所有子资源屏蔽 `file://`、私有非本机内网 IP、非 loopback 明文 HTTP、混合跨源访问本机回环服务、以及同端口的 DuolaWork 服务自身界面。
2. **私密页面与凭据护栏**（`desktop/preview-guard.cjs`，覆盖主框架及所有可访问子帧）：
   - 任何可见 `input[type=password]`、`name/id/autocomplete/placeholder/aria-label` 命中密码/密钥/Token/OTP/CVV/银行卡等语义、或正文/子帧暴露敏感 Token 模式时：
     - `preview_snapshot` 返回 `sensitive: true`、空白文本/树/目标，**禁止截图返回 PNG**；
     - `preview_act`、`preview_evaluate`、`preview_wait_for`、`preview_recording_start` 立即拒绝并提示人工操作。
   - 读取返回到 Agent 的文本、`title`、`URL`（[`shareablePreviewUrl`](../src/shared/preview-protocol.ts#L26-L35) 已剔除敏感 query 参数）、控制台日志与对话框消息继续全部经过严格脱敏。
3. **人机验证严格交还人工（同时消除隐形 v3 误报）**：
   - 延续 `v4.2.6` 在 [`desktop/preview-dom.cjs`](../desktop/preview-dom.cjs) 确立的判断逻辑并封装为独立 `preview-guard.cjs`：
     - **放行**：隐形 reCAPTCHA v3 / Enterprise 角标（`.grecaptcha-badge`、`size=invisible`、尺寸 `<= 265x80`）、屏幕外隐藏预加载 `bframe`（`visibility:hidden` 或 `rect.bottom <= 0`）、页面合规声明文案（`"protected by reCAPTCHA..."` / `"受 reCAPTCHA 保护"`）。
     - **立即阻断**：标题/可见正文命中人机校验关键词、可见的 `.g-recaptcha` / `.h-captcha` / `.cf-turnstile` / `#challenge-form`、或任何真正可见滑入视口的验证码 `<iframe>`（含真实弹出的 reCAPTCHA 拼图 `bframe`），一律阻断自动化并提示用户在预览窗口手动完成。
4. **独立能力保留**：`html_preview`（隔离 `duolawork-render-*` 无网 CSP 沙箱）与 `recording_start` / `recording_stop`（50 MiB WebM 录屏上限 + 导航中断保护 + 私密页自动停录）继续完整保留。

---

### 3.5 依赖管理与 macOS 应用打包约束

1. **`package.json` 显式依赖声明**：当前 `playwright` 仅在 `devDependencies`，必须将 `playwright-core` 正式加入 `dependencies`（锁定版本与仓库 `1.65.1` 一致，不触发额外的 Playwright 浏览器下载——`PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` 仍适用，因为运行时全靠 Electron 内置 Chromium）。
2. **[`scripts/package-mac.mjs`](../scripts/package-mac.mjs) 精简打包清单**：
   - 参考现有 `node-pty` 精简复制方式，仅拷贝 `playwright-core` 运行时必需文件到 `Contents/Resources/app/node_modules/playwright-core/`：
     - 复制：`package.json`、`index.js`、`index.mjs`、`lib/bootstrap.js`、`lib/coreBundle.js`（~3.5 MB）、`lib/utilsBundle.js`（~3.2 MB）、`lib/package.js`、`lib/entry/`、`lib/server/`。
     - **明确排除**：`lib/vite/`（3.9 MB 追踪查看器 UI，运行时不需要）、`types/`、`*.d.ts`、`*.map`、`lib/tools/`、`lib/webp_codec.wasm`（如不使用 webp 录制编解码）。
   - **代码签名零破坏**：`playwright-core` 精简运行时目录无任何新增 Mach-O 原生 `.node`/`.dylib` 可执行文件，不会触发 [`walkBundleSignTargets`](../scripts/package-mac.mjs#L110) 签名错误；包体积增量控制在 **8 MB 以内**，并通过现有的 ad-hoc 与 Developer ID（`--verify --deep --strict`）签名验证以及孤立冷启动烟测。
3. **前端包体积零影响**：Playwright 运行时完全驻留桌面主进程（`desktop/`），[`src/web/PreviewPane.tsx`](../src/web/PreviewPane.tsx) 无需引入第三方运行库，`coreJsGzipBytes` 继续稳定控制在 **`< 280.00 KiB`** 门禁以内。

---

## 4. 分阶段开发排期与交付里程碑

| 阶段 | 目标与主要改动文件 | 核心交付物 | 阶段退出门槛（Gate） |
| --- | --- | --- | --- |
| **M0：协议验证 Spike** | 独立验证脚本（不改动线上链路） | 验证 `ConnectOverCDPTransport` 在 Electron 45.5 实际环境中连接 `WebContentsView` 的可行性与全部 CDP 命令列表 | `chromium.connectOverCDP` 成功读取含 iframe 页面 `ariaSnapshot({ mode: 'ai' })` 并通过 `getByRef().click()` 触发 `isTrusted: true` 点击；若失败则输出备选过滤代理方案评审后再继续 |
| **M1：Playwright 引擎替换** | 新增 `desktop/preview-cdp-transport.cjs`、`desktop/preview-playwright.cjs`、`desktop/preview-guard.cjs`；替换 `desktop/preview.cjs` 对 `preview-cdp.cjs` 的调用；更新 `package.json` | 完成 12 个 `preview_*` 工具后端全量切换：YAML AI snapshot + `getByRef` + 全套动作 + `wait_for` + `dialog` + `evaluate` + 隐私/CAPTCHA 守卫 | 现有 `tests/electron-preview.test.ts`、`tests/electron-development-tools.test.ts`、`tests/workbench-tools.test.ts`、`tests/ux-steer-preview-fixes.test.ts` 经适配 snapshot 格式后 **100% 通过** |
| **M2：内嵌顽疾治理** | 升级 `desktop/preview.cjs`（受控弹窗新标签/OAuth 弹窗、`TabActionQueue`、隐藏态唤醒与自愈、代理热更新、`Sec-CH-UA` 修正、下载通知）；适配 [`src/web/PreviewPane.tsx`](../src/web/PreviewPane.tsx) | OAuth 弹窗登录流、后台 tab 防死锁队列、代理热切换与下载反馈上线 | 新增专项集成测试覆盖 OAuth 弹窗、折叠态连续截图/动作防死锁、崩溃自愈、代理动态切换、Zero-Flicker 回归并全部通过 |
| **M3：打包、全量回归与真站验收** | 更新 [`scripts/package-mac.mjs`](../scripts/package-mac.mjs)；补全重构文档与验收测试；升级版本号 | 完成桌面端打包验证（macOS `.app` 签名 + 冷启动烟测）、全量单测、真站 E2E 验收及发布说明 | AC-1 至 AC-6 **全部通过**，`gitleaks` 0 泄露，体积门禁达标 |

---

## 5. 验收标准（Acceptance Criteria）

### 5.1 AC-1：Playwright 快照与全动作能力

| 编号 | 验收项 | 量化指标 / 验证方法 | 通过标准 |
| --- | --- | --- | --- |
| **AC-1.1** | AI 紧凑 YAML 快照 | 对含 ≥ 65 个交互控件 + 嵌套 iframe + 富媒体层的页面执行 `preview_snapshot` | 返回有效 `snapshot`（Playwright YAML 树含 `[ref=...]`）与 `targets`；Google Flow 类重型 SPA 快照文本较旧版 ~99 KB **缩减 >= 80%**（<= 20 KB，常规页 <= 15 KB） |
| **AC-1.2** | 跨帧（iframe）与 Shadow DOM 穿透 | 对同源与跨域子帧中的按钮（如 `Frame save`）及 Web Components Shadow DOM 内控件执行 `snapshot` 与 `act` | 快照含子帧 `[ref=f...]` 定位符；直接调用 `preview_act(click/type)` 成功命中且无需手工换算 iframe 坐标 |
| **AC-1.3** | 真实可信点击与等待机制 | 在要求 `event.isTrusted === true` 且存在延迟加载/过渡遮罩的按钮上执行 `preview_act(click)` | 实际触发 `pointerdown` → `mousedown` → `mouseup` → `click` 全链路且 `event.isTrusted === true`；页面短时遮罩结束后自动完成点击，不静默空点 |
| **AC-1.4** | 富文本编辑与 6 位数字输入 | 在 `<input>`、`<textarea>` 及 `[contenteditable="true"]`（模拟 Lexical/ProseMirror）中输入含 6 位数字的提示词（如 `shot 202604`） | 成功写入完整原文并真实触发 `beforeinput` / `input` 事件；`evaluate` 或回读输出时敏感凭据仍保持脱敏 |
| **AC-1.5** | 全动作与辅助能力完整性 | 验证 `hover`、`select`、`drag`、`upload`、`press`、`scroll`、`wait_for`、`dialog`、`recording_start/stop`、`htmlPreview` | 所有原有 [`tests/electron-development-tools.test.ts`](../tests/electron-development-tools.test.ts) 与 [`tests/workbench-tools.test.ts`](../tests/workbench-tools.test.ts) 对应场景 100% 通过 |

### 5.2 AC-2：内嵌体验与零打扰（核心产品底线）

| 编号 | 验收项 | 量化指标 / 验证方法 | 通过标准 |
| --- | --- | --- | --- |
| **AC-2.1** | 不弹出本机独立 Chrome | 运行全套预览导航、快照、动作、OAuth 登录测试 | 全程 **0 个外部本机 Chrome 进程或独立外部 Chrome 窗口被拉起** |
| **AC-2.2** | 聊天打字零闪烁 | 打开右侧预览并停留在网页上，在聊天输入框连续输入 >= 30 个字符 | `targetView.setVisible(false)` 调用次数 **`= 0`**；点击右键或菜单触发器时仍立即隐藏视图防遮挡 |
| **AC-2.3** | 合法新窗口不乱跑 | 点击 `target="_blank"` 外部链接或合法 `window.open('https://...')` | 自动在当前对话右侧栏新建预览标签页并切换显示，不破坏主窗焦点 |
| **AC-2.4** | OAuth 认证流可用 & 恶意弹窗拦截 | 1. 触发 `window.opener` OAuth 回调认证测试页；2. 执行 `window.open('about:blank')` 与 `javascript:` 弹窗 | OAuth 认证子窗共享同一 `persist` 登录分区并成功完成 `postMessage` 回调后关闭回到原页；`about:blank` / 非法协议弹窗保持 **100% 拦截** |

### 5.3 AC-3：隐藏态稳定性与防死锁（规避 T3 Code 同类坑）

| 编号 | 验收项 | 量化指标 / 验证方法 | 通过标准 |
| --- | --- | --- | --- |
| **AC-3.1** | 隐藏 / 折叠态零卡死 | 收起协作空间或切换到「改动」标签页使预览视图不可见，连续执行 **10 次** `preview_snapshot({ screenshot: true })` 与 `preview_act` 交替操作 | 10 / 10 全部在各自超时上限内正常完成并返还非空 PNG 与操作结果，**0 次卡死队列** |
| **AC-3.2** | 慢请求与死循环不拖垮通道 | 打开一个阻塞主线程或超慢响应的页面触发单步操作超时后，紧接着切换正常页面或新建标签页再操作 | 超时报错在 <= 15 秒内明确返回，随后同一标签或新标签的下一操作 **100% 立即恢复可用** |
| **AC-3.3** | 渲染进程崩溃自愈 | 主动触发预览页 `crash`（`webContents.forcefullyCrashRenderer()`）后刷新/重新导航并调用 `snapshot` | 系统自动重建 `WebContentsCDPTransport` 与 Playwright session，不残留僵尸监听器，新页面正常自动化 |
| **AC-3.4** | 长跑稳定性与零句柄泄漏 | 连续执行 20 轮「打开页面 → 快照 → 操作 → 切标签 → 关闭标签」压测 | CDP session 映射表、target 注册表与 Chrome helper 进程数收敛回基线，`open/close` 后无内存持续爬坡 |

### 5.4 AC-4：安全与隐私红线

| 编号 | 验收项 | 量化指标 / 验证方法 | 通过标准 |
| --- | --- | --- | --- |
| **AC-4.1** | 零全端调试端口暴露 | 启动桌面端与内置浏览器并扫描应用进程参数与本机监听端口 (`lsof -i`) | 进程不存在 `--remote-debugging-port`；除工作台服务自有端口外，**零新增 CDP TCP 监听端口**（若启用 M0 备选方案，则必须验证未携带 256-bit token 拒绝 HTTP/WS 握手且 `/json` 不含 `mainWindow`） |
| **AC-4.2** | 主窗口彻底不可达 | 从 Playwright 上下文检查所有可枚举的 `contexts()` 与 `pages()` | **绝不包含** DuolaWork 主界面（`http://127.0.0.1:8780`），Agent 工具无法读写主对话/设置界面 DOM |
| **AC-4.3** | URL 与 SSRF 防护 | 测试 `file:///etc/hosts`、`javascript:alert(1)`、非 loopback HTTP、指向工作台回环地址的重定向及同端口请求 | **100% 拦截**，不加载也不泄露内容 |
| **AC-4.4** | 敏感输入阻断与脱敏 | 打开含 `<input type="password">` 或 OTP/Token 表单页执行 `snapshot({ screenshot: true })` / `act` / `evaluate` | `snapshot` 返回 `sensitive: true`、无 `image`、无 `targets`；`act` 与 `evaluate` 直接拒绝执行；读取页面时 Token/密钥字段保持 `[已隐藏]` |
| **AC-4.5** | 真实验证码阻断 vs 隐形误报消除 | 1. 加载 `.cf-turnstile`、可见 `.g-recaptcha`、可见 `bframe` 拼图、`Verify you are human`；2. 加载 `.grecaptcha-badge`（`size=invisible`）、隐藏离屏 `bframe` 及 `"protected by reCAPTCHA Enterprise"` 页脚 | 场景 1 **100% 返回 `人机验证` 并阻断自动化**；场景 2 **0 误报**，正常完成快照与操作 |
| **AC-4.6** | 权限模式与审批记忆 | 在 `full_access`、`approval_required`（含「本对话此站点均允许」）及关闭 `agentEnabled` 开关下执行外部操作 | 行为与 `v4.2.6` 规格完全一致，`read_only` 除 `status` 外全部拒绝 |

### 5.5 AC-5：构建、打包与自动化回归

| 编号 | 验收项 | 量化指标 / 验证方法 | 通过标准 |
| --- | --- | --- | --- |
| **AC-5.1** | 静态类型检查与体积门禁 | 执行 `npm run typecheck && npm run build` | TypeScript **0 错误**；`coreJsGzipBytes < 280 KiB` 门禁通过（不修改门禁阈值） |
| **AC-5.2** | 全量自动化测试 | 执行 `npm test` 与 `cd mobile && npm run typecheck && npm test` | 所有根目录测试（包含既有预览/开发/控制/UX 测试及新增 v4.3 Playwright 重构专项测试）与移动端测试 **100% 通过，0 失败、0 非平台跳过** |
| **AC-5.3** | macOS 应用打包与冷启动烟测 | 执行 `npm run package:mac` 并对比 `DuolaWork.app` 体积与签名检验 | 打包增量 **`< 10 MB`**；`codesign --verify --deep --strict`（Developer ID 模式）与冷启动+持久化+真实 PTY 烟测全部通过，内置目录无遗留调试 map 与 `playwright-core/lib/vite` |
| **AC-5.4** | 密钥扫描 | 执行 `gitleaks git --staged --redact --no-banner`（及全量提交检查） | **0 泄露** |

### 5.6 AC-6：真实重型 SPA 端到端业务验收（Google Flow 场景）

由真人在桌面端开启住宅代理（`browserProxyUrl`）与 `full_access` 模式下，围绕 **Google Flow（`https://flow.google.com`）** 进行端到端实战验收：

| 编号 | 验收场景 | 验收通过标准 |
| --- | --- | --- |
| **AC-6.1** | 代理热切换与访问直通 | 配置或切换 `~/.config/agent-hub/config.json` 中的 `browserProxyUrl` 后直接访问 Google Flow，无需手动重配浏览器即可按指定代理出口打开且登录态持久保留；Agent 全程执行过程中 **0 次「允许这一次」重复审批弹窗** |
| **AC-6.2** | 快照阅读与「新建项目」 | Agent 调用 `preview_snapshot` 直接看清页面 YAML 结构（单次返回直观可读，无需再写 Python 脚本分析 99 KB JSON），调用 `preview_act(click)` 一次成功打开新项目 |
| **AC-6.3** | 富文本输入与生成触发 | Agent 向项目富文本提示框输入含数字参数的多句提示词（例如镜头描述与日期编号）并点击生成按钮，页面正确触发输入事件并启动任务生成，**无隐形 reCAPTCHA 误报打断** |
| **AC-6.4** | 零打扰与产物下载 | 全程用户同时在 DuolaWork 输入框打字追问或在另一桌面窗口正常使用本机 Chrome：内置浏览器 **不闪烁、不抢本机 Chrome 窗口焦点**；用户在预览内点击下载生成结果时，文件正确保存到系统默认 `Downloads` 目录并文件完整可用 |

---

## 6. 风险矩阵与回滚预案

| 风险项 | 概率 / 影响 | 预防与缓解措施 | 降级 / 回滚方案 |
| --- | --- | --- | --- |
| **Electron 45.5 `webContents.debugger` 与 Playwright 1.65.1 `connectOverCDP` 个别命令不兼容** | 中 / 高 | 设置 **M0 Spike 门禁**：先用最小脚本实测全部必需 CDP 命令，将需要 shim 的 Browser/Target 命令在进入 M1 前全部摸清 | 若出现不可 shim 的核心协议断层，立刻切至「256-bit 随机 token + 只暴露白名单 preview target 的回环过滤代理」；极端情况下可暂退回 `v4.2.6` Tag `d74a00c` |
| **多框架 OAuth 弹窗策略与登录态丢失** | 中 / 中 | `persist:duolawork-preview*` 磁盘分区路径保持与 `v4.2.6` 完全一致；OAuth 子窗强绑定相同 `session` 对象并限制域内通信 | 对话内对特定认证站提供「独立窗口打开登录」快捷按钮，由用户完成认证后回同一分区标签继续 |
| **Playwright 默认超时或隐藏帧导致长页面挂起** | 低 / 中 | `TabActionQueue` 严格单 tab 串行隔离 + 分级超时熔断 + `render-process-gone` 自动丢弃重建连接 | 任意单 tab 超时自动重置该 tab 会话实例，用户点击预览工具栏「刷新」或重新调用 `preview_open` 即可恢复 |
| **`package-mac.mjs` 遗漏 Playwright 运行时文件或打包过大** | 低 / 中 | 在 M3 把打包后的 `DuolaWork.app` 作为真实测试对象运行冷启动 + `preview_snapshot` / `preview_act` 烟测 | 通过白名单文件筛选调整 `node_modules/playwright-core/lib` 拷贝清单即可零代码回滚修正 |
| **极少数强风控站点拒绝所有 Electron Chromium 指纹** | 中 / 低 | 同步治理 UA 与 `Sec-CH-UA*` Client Hints；保持代理直通与真实键鼠事件 | 明确归为浏览器内核物理边界，不采用强行注入破坏隔离的方法，保留右上角独立窗口与后续按需扩展外部浏览器开关的清晰界面入口 |

### 用户会话数据兼容与零损失回滚

- **分区目录兼容**：保留 `persist:duolawork-preview` 与 `persist:duolawork-preview-<name>-<hash>` 命名规范（[`desktop/preview.cjs`](../desktop/preview.cjs)）以及 `preview-profiles.json` 格式，升级与回滚均 **100% 保留用户既有网站登录 Cookie 与本地配置**。
- **代码回滚窗口**：在 M1 完成前通过独立特性分支验证；一旦上线后若在实机发现阻塞回归，可直接回退至 `v4.2.6`（`d74a00c`）构建并保持数据库与磁盘会话完全兼容。
