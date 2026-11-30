# WebPlan：ShanaAgent 网页端与移动端接入

> 状态：阶段 0–1、阶段 2 首条本机浏览器纵切、2026-11-25 展示/命令/会话栏修复及真实 Provider 可见浏览器走查、2026-11-26 工具实时可见与 Run 级响应块修复、2026-11-30 Web 异常状态机修复已完成；完整网页 MVP、TUI 共享投影迁移、局域网与移动阶段尚未完成。本文是后续实现的权威交接计划，不构成对架构红线的自动修改。
> 目标：保留现有 TUI 与 Core，新增本地 Web 前端；后续支持手机通过局域网、TLS 与设备配对访问。
> 当前实现以代码与 §21 验证记录为准；fake ModelService 的浏览器验证不等于真实 Provider 验收。

## 1. 目标与非目标

### 目标

1. 在同一 Node 进程中提供 TUI 与 Web 两个前端，共用唯一的 `SessionController`。
2. 浏览器端使用原生 HTML + TypeScript + Vite，不引入 React。
3. 使用一个 WebSocket 传输命令、响应与事件；HTTP 只提供生产构建的静态资源。
4. Markdown 使用现有 `marked` / `marked-cjk-friendly` / `highlight.js`，在浏览器清洗和渲染。
5. 第一阶段只允许本机回环访问；后续显式启用局域网访问。
6. 局域网阶段强制 TLS、设备配对、设备撤销和控制权归属。
7. 手机断线或刷新不取消 Run；服务器关闭必须取消并等待 Run/压缩收尾。
8. 保持 Session v6 文件格式、Context 判据、工具权限和 Run 不变量不变。

### 非目标

- 公网服务、公开注册、多用户计费、云端 Session 托管。
- 将 API Key、模型请求或文件/Bash 工具搬进浏览器。
- WebRTC、音视频、STUN/TURN、消息推送服务。
- React、Next.js、Express、Socket.IO、数据库、Redis、Docker。
- 多活动 Run、Prompt 队列、跨进程调度或工作区锁。
- 自动重放断线期间丢失的事件，或自动重试身份不明的提交/审批命令。
- 修改模型可见历史、工具调用参数或 Session JSONL 来适配网页展示。

## 2. 已确定决策

| 编号 | 决策                                                                                       |
| ---- | ------------------------------------------------------------------------------------------ |
| D1   | 采用本地 Node 后端 + 浏览器前端；工具、凭据、工作区和 Session 留在 Node 进程。             |
| D2   | 使用 WebSocket；不采用 SSE + HTTP POST。                                                   |
| D3   | 前端使用原生 HTML + TypeScript + Vite，不使用 React。                                      |
| D4   | Markdown 在浏览器解析：`marked` + `marked-cjk-friendly` + `highlight.js` + DOMPurify。     |
| D5   | 第一阶段绑定 `127.0.0.1`；局域网访问必须显式启用，不默认监听所有网卡。                     |
| D6   | 后续移动接入采用局域网连接 + TLS + 设备配对；公网暴露不在本计划范围。                      |
| D7   | 一个服务器进程只创建一个 AgentRuntime/Controller；多设备共享同一活动 Session。             |
| D8   | 同一时间只有一个控制端；其他已配对设备默认只读。                                           |
| D9   | 浏览器断开不取消 Run；关闭服务器必须执行 `await controller.exit()`。                       |
| D10  | Session v6 与 I1–I9 不变；Web 只增加传输 DTO、连接状态和设备元数据。                       |
| D11  | 原始 Markdown 原样进入 Session；清洗后的 HTML 只存在于浏览器渲染结果。                     |
| D12  | 错误与告警在 Web 边界脱敏；工具调用参数沿用现有审计契约，不额外改写。                      |
| D13  | 运行时不依赖 CDN、远程字体、分析平台或云消息中转；既有 Provider 请求与 Bash 联网能力不变。 |
| D14  | Web 首屏显示最近的 Run，向上滚动时按需加载更早历史。                                     |
| D15  | Web 端批准 `write` / `edit` 前，当前审批项的 Diff 预览必须成功，页面与 Web Adapter 均校验。 |

## 3. 当前代码基础

- `src/application.ts` 的 `createAgentRuntime()` 已提供不依赖 TUI 的公共运行时。
- `src/core/session-controller.ts` 已提供提交、取消、审批、压缩、模型/强度/Session/模式命令，以及快照、订阅和历史读取。
- `src/core/events.ts` 已包含正式生命周期事件和流式事件。
- `src/tui/store.ts` 目前混合了 Core 同步、历史读取、展示派生和终端相关逻辑，不能直接给浏览器使用。
- `src/tui/framework/components/markdown.ts` 的增量解析与终端渲染耦合；只能提取纯算法，不能整体复用。
- `src/tui/approval-preview.ts` 读取磁盘，必须留在 Node 端。

### 已知传输语义

1. `llm.text.delta` / `llm.thinking.delta` 按 `runId + turn + attempt + type` 合并，只用于即时展示；`llm.attempt.finished` 标记 Attempt 终态。
2. `tool.output.delta.delta` 是最新输出尾快照，整体替换，不能拼接。
3. Controller 快照中的 `accumulatedText`、`accumulatedThinking` 与 `streamingAttempts` 才是权威完整值。
4. 事件没有持久序号、持久队列或断线补发。
5. 重连必须重新获取快照和历史；传输层 `seq` 只用于发现本次连接的缺口。
6. 命令响应丢失时不能自动重试 `submitPrompt`、审批或 Session 切换；先重连同步真实状态。

## 4. 目标结构

```text
浏览器 / 手机 PWA
  │ HTTP 静态资源 + 一个 WebSocket
  ▼
Web Adapter（认证、协议、订阅、广播、预览）
  │
  ▼
AgentRuntime / SessionController
  ├── ModelService
  ├── ToolExecutor / ApprovalManager
  ├── SessionStore / Recovery
  └── 配置、诊断与本地设备存储
```

依赖方向：

- Web Adapter 可以依赖 Core/application，Core 不得依赖 Web。
- 浏览器代码不得引用 Node 模块、TUI framework 或服务器实现。
- TUI 与 Web 都可以依赖纯展示模型；展示模型不得依赖任一前端。
- 状态变更仍只经 Controller 命令；Web 不直接写 Session 或工具结果。

### 拟定目录

正式实施前需经架构评审同意新增 Web 子系统；不新增仓库顶层目录。

```text
src/web/
  server.ts                 # HTTP/HTTPS、WebSocket、生命周期
  protocol.ts               # 白名单消息与运行时校验
  connection.ts             # 每连接状态、控制权、有界发送缓冲
  preview.ts                # 待审批 Diff 的 Node 侧读取
  devices.ts                # 局域网阶段的设备签发/校验/撤销
  tls.ts                    # 局域网阶段的本地 CA 与证书
  client/
    index.html
    main.ts
    websocket.ts
    markdown.ts
    styles.css
src/presentation/            # 仅在需要共享 TUI/Web 投影时新增，须架构评审
```

构建产物输出到 `dist/web/`。现有 `dist/tui/framework/` 的 native 资产不得进入浏览器包。

## 5. 技术栈与依赖

### 保留现有依赖

- `marked@18.0.11`
- `marked-cjk-friendly@0.1.2`
- `highlight.js@11.11.2`

### 本机 Web 阶段新增

| 包                 | 位置/用途                                                                           |
| ------------------ | ----------------------------------------------------------------------------------- |
| `ws`               | Node WebSocket 服务端                                                               |
| `vite`             | 浏览器 TS/CSS 打包，仅开发/构建依赖                                                 |
| `dompurify`        | 浏览器 Markdown HTML 清洗                                                           |
| `@types/ws`        | 开发依赖                                                                            |
| `@types/dompurify` | 开发依赖                                                                            |
| `zod`              | 推荐用于不可信 Web 消息的运行时校验；若项目已有足够手写校验设施，可在实施前裁决省略 |

### 局域网阶段新增

| 包               | 用途                                           |
| ---------------- | ---------------------------------------------- |
| `@peculiar/x509` | 本地生成 CA 与服务器证书                       |
| `qrcode`         | 生成本机扫描的配对二维码；可先显示一次性配对码 |

### 测试可选新增

- `@playwright/test`：真实浏览器 golden path、重连、审批与安全用例。
- 单元测试继续使用 vitest；不引入 React Testing Library 或 jsdom 除非纯 DOM 单测确有必要。

实施时锁定具体版本并更新 lockfile；不在方案阶段直接安装最新版。不得引入 React、Express、Socket.IO、JWT/OAuth、数据库或云推送依赖。

## 6. 启动与生命周期

### 启动

推荐最终形态：

```bash
shana web --port 7373
```

当前 CLI 不支持 `--open`，也不会自动打开浏览器；启动后手动访问终端输出的本机地址。如需自动打开，须单独裁决并实现。

启动顺序：

1. `bootstrap()` 固定工作区、配置、Session 目录和诊断。
2. `createAgentRuntime()` 创建唯一 Controller。
3. Web Adapter 接管启动警告：先 `setWarningHandler`，再恰好一次回放 `startupWarnings`。
4. 订阅 Controller 事件。
5. 启动 HTTP/HTTPS 与 WebSocket。
6. 输出本机访问地址；局域网阶段输出带证书指纹和一次性配对码的二维码。

### 连接关闭

- 关闭单个浏览器连接：释放控制权、退订该连接广播、清理发送缓冲；**不调用 Controller.exit**。
- 页面刷新：允许 Run 继续，新连接重新同步。
- 服务器关闭：停止接受连接 → 关闭连接 → `await controller.exit()` → 等待 Run、压缩、命令和 Shell 收尾。
- 启动失败：按现有 `createApplication()` 的分层清理原则保证 Controller 不泄漏。
- `/exit` 是关闭整个服务还是仅关闭当前页面，列为待裁决项；不得含混处理。

## 7. WebSocket 协议

使用严格版本化的 JSON 信封。不得把 Controller 方法名直接作为可反射调用的 RPC。

### 公共字段

- `protocolVersion`
- `requestId`：命令请求与响应配对
- `deviceId`：局域网阶段标识发起设备
- `revision`：服务器快照版本，仅用于识别过期状态
- `seq`：本次连接内单调递增的事件序号，仅用于检测缺口

### 服务器 → 浏览器

- `hello`：协议版本、服务器能力、当前连接角色
- `snapshot`：Controller 快照
- `history`：当前 Session 的已提交记录
- `event`：现有 BusEvent
- `warning`：结构化运行时警告
- `result`：命令结果
- `error`：面向用户的短错误；不得泄露堆栈或凭据
- `preview`：待审批 Diff 预览结果

### 浏览器 → 服务器

白名单命令：

- `prompt.submit`
- `run.cancel`
- `approval.resolve`
- `session.new`
- `session.resume`
- `session.list`
- `model.switch`
- `mode.set`
- `effort.set`
- `compact`
- `unknown.acknowledge`
- `approval.preview`

所有输入在边界校验。控制器仍是最终状态/权限权威；Web 层不能绕过 Busy、运行中限制、approvalId 校验或 Session 锁。

### 广播与背压

- 每个连接使用有界发送缓冲。
- 网络慢时优先保留正式事件和终态；可丢弃流式展示 delta。
- 浏览器不得等待 Web 发送完成来驱动 Core。
- 单条消息设置大小上限；过大的预览/历史改为分页或按需加载。
- 心跳使用 WebSocket 协议层 ping/pong 或等效机制，不增加业务命令。

## 8. 前端设计

### 原生 DOM

- 使用 `<template>`、事件委托和少量明确渲染函数。
- 维护 `snapshot / history / conversationItems / draft / expandedIds / connectionStatus`。
- 消息节点按稳定 ID 索引；delta 只更新当前消息，不重建整个历史列表。
- 使用 `requestAnimationFrame` 合并高频更新。
- 只有用户位于底部附近时自动跟随；用户上滚后不强制跳回底部。
- 首屏默认显示最近 5 个 Run。上滚加载旧页时保持当前可见消息及其像素偏移，具体同步与分页见 §22.15。
- 草稿、展开状态、滚动和选择器选中项属于前端本地状态。

### 会话投影

Web 不得复制一套 aborted/unknown/compaction 判据。抽取或共享纯函数，将 `ControllerSnapshot + SessionHistory + UI 状态` 投影为 `ConversationViewModel`。

必须覆盖：

- Prompt / assistant / tool / skill / checkpoint / notice 顺序；
- 工具调用与结果配对；
- failed、aborted、unknown、interrupted 标记；
- 在途 Turn 不提前标 unknown；
- 压缩分隔线与摘要；
- Cache / Speed / Context 指标；
- 审批选项、命令可用性和运行中门控。

第一阶段可先建立 Web 投影并锁定测试；TUI 切换到共享投影单独验收，避免一次性重写两端。

## 9. Markdown 渲染

### 渲染管线

```text
原始 Markdown
  → marked + CJK 扩展 + 受控代码高亮
  → DOMPurify 清洗
  → 当前消息节点 innerHTML
```

要求：

- `marked` 不清洗输出，DOMPurify 必须处理最终 HTML。
- 默认不渲染模型输出的原始 HTML；仍保留清洗作为第二道防线。
- 禁止事件属性、危险协议和不可信 iframe/object/embed。
- 外部链接使用 `rel="noopener noreferrer"`。
- 禁止远程图片自动加载；工具图片使用受控 data URL 或独立图片接口。
- 代码高亮只打包需要的语言；源代码先转义，最终 HTML 再清洗。
- 配合 CSP；不得仅依赖前端清洗。

### 流式策略

第一版：

1. 收到 delta 后更新当前消息原始文本；
2. 下一帧只重新解析当前消息；
3. 完成后全文精确解析；
4. 已完成的历史消息不重复解析。

如真实大消息出现卡顿，再提取纯稳定前缀扫描器：

- 安全闭合前缀解析后追加；
- 开放代码围栏、LaTeX、列表尾部暂按转义文本显示；
- 完成时全文校正。

不得把每个 delta 当独立 Markdown 片段解析。现有 TUI 增量算法只能提取纯逻辑，终端 ANSI/wrap/主题部分不进入浏览器。

### LaTeX

第一版可保留原文；若要求与 TUI 对齐，再引入 `katex` 并设置 `trust: false`。公式渲染不得绕过清洗与 CSP。

## 10. Diff 与图片

- 待审批 Diff：浏览器只能按 `approvalId` 请求；Node 从 pending approval 派生路径并读取当前磁盘。
- `write` / `edit` 的 Diff 预览成功后方可批准。加载中和失败时仍可拒绝或取消 Run，失败后可重试预览。连接和审批代次校验见 §22.15。
- 不提供接受任意路径的预览接口。
- 历史 Diff：使用记录中的 `priorContent` 重建，不读当前磁盘。
- 待审批预览不等于执行结果，也不得进入模型可见 ToolResult。
- 图片保留原 base64 于 Session；浏览器使用 data URL/blob，不使用 kitty/iTerm 协议。
- 历史图片随页提供元数据，展开时按需传输内容，见 §22.15。

## 11. 本机安全

即使只监听回环，也必须：

- 每次启动生成随机访问令牌；
- 令牌放 URL fragment，由浏览器通过 WebSocket 子协议或等效认证消息发送，不放查询参数；
- 校验 `Host` 与 `Origin`；
- 不开放 CORS；
- 不暴露 Vite 开发服务器，生产只提供构建后的静态资源；
- 设置 CSP；
- 不在日志、URL、错误或诊断中记录令牌与 API Key。

## 12. 局域网 TLS 与设备配对

### 网络边界

- 默认仍只绑定回环或用户明确选择的私有网卡地址。
- 不自动扫描/发现网络，不默认信任新设备。
- 不要求路由器端口映射。
- 非回环连接必须使用 `wss://`。

### 配对流程

1. 本机生成/复用本地 CA 和服务器证书，证书 SAN 包含选定局域网地址。
2. 本机显示二维码：服务地址 + 证书指纹 + 短期一次性配对码。
3. 手机扫码并校验指纹。
4. 服务端校验配对码、过期时间、次数和来源限速。
5. 签发该设备独立的高熵令牌；服务端只存令牌 SHA-256 哈希、名称、签发时间和撤销状态。
6. 配对码用过即失效。
7. 本机可查看和撤销设备；撤销后断开现有连接并拒绝后续命令。

不得用短配对码作为长期令牌，也不得把设备明文令牌写入日志。

### 设备权限

- `viewer`：只读快照、历史和事件。
- `controller`：可发送白名单命令、处理审批。
- 本机管理员能力不通过普通手机页面开放，至少包括配对、撤销和关闭服务。

`full` 审批模式会免除工具审批；局域网界面必须明确警示其风险，不能把它显示成普通偏好。

### 证书限制

自签名证书会带来手机信任步骤。iOS PWA 可能要求安装并信任本地 CA；不同 Android 浏览器行为可能不同。必须真机验收，不能通过关闭 TLS 或忽略所有证书错误绕过。

## 13. 多设备控制权

- 服务器进程内只有一个 AgentRuntime/Controller。
- 所有已认证连接可接收只读状态。
- 服务器维护唯一控制连接；控制权不是客户端自报字段。
- 非控制连接发送命令时返回明确的只读错误。
- 控制连接断开后释放控制权，但不取消 Run。
- 其他设备可在控制权释放后接管；接管时重新获取快照和历史。
- 待审批请求必须绑定当前控制权；迟到响应按 approvalId 和连接代次拒绝。
- Session 切换后丢弃旧 Session 的迟到历史响应，避免覆盖新会话。

是否允许主动抢占、释放后等待多久、断线宽限期多久，列为实施前待裁决项。

## 14. 移动端与 PWA

- 首版采用响应式浏览器页面即可，不要求原生 App。
- 审批按钮、取消按钮和输入区优先适配触屏。
- 长命令、Diff、工具输出支持独立滚动。
- 断线显示“正在重连”，不能误报 Run failed。
- 页面进入后台不承诺保活；重连以快照和历史恢复。
- 第一版不接入 APNs/FCM；通知不能自动批准工具。
- PWA、添加到主屏幕和离线缓存作为独立阶段；静态资源可缓存，Session 与 API Key 不下发为离线数据。

## 15. 分阶段任务

### 阶段 0：架构与协议确认

- 用户明确同意将“本地 Web UI”和“私有局域网接入”写入架构目标/边界。
- 确认远端公网仍为非目标。
- 确认新增 `src/web/` 子系统及共享展示层的目录例外。
- 裁决 §18 的阻塞项。
- 更新 `ShanaAgentArchitecture.md`、`AGENTS.md`、`README.md`；不直接修改 I1–I9 或 Session Schema。

验收：文档、代码边界和计划一致；未开始生产代码修改。

### 阶段 1：本机 WebSocket 闭环

- 新增协议校验、Web Adapter、回环 HTTP 服务和单连接广播。
- 接通初始快照、历史、警告、事件、提交、取消、审批和退出清理。
- 使用测试客户端验证，不要求完整网页。
- 增加启动令牌、Host/Origin/CSP 基础防护。

验收：真实 Controller 驱动的一条 Run 可提交、流式展示、审批、取消和收尾；断线不取消；服务器退出无残锁或受管子进程。

### 阶段 2：原生网页 MVP

- 使用 Vite + 原生 TS 构建对话页面。
- 支持输入、草稿、流式正文/thinking、Bash 输出、工具卡、审批和 Diff。
- 支持 `/new`、`/resume`、`/model`、`/mode`、`/effort`、`/compact`、`/cancel`。
- 支持 `/skill:name` 与补全。
- 增加 Markdown 清洗、代码高亮、图片和压缩摘要。
- 明确运行中禁用提交、草稿不排队、空 Enter 不发送。

验收：本机浏览器完成 golden path 和异常路径，见 §16。

### 阶段 3：共享投影与 TUI 回归

- 将 TUI/Web 共用的会话投影、命令门控、审批选项、Diff 输入和指标计算提取为纯模块。
- Web 改用共享投影。
- TUI 逐项切换到共享投影，终端渲染保持现状。
- 既有 TUI 测试作为行为基线。

验收：TUI 与 Web 对同一快照/历史生成相同语义投影；现有 TUI 测试零回归。

### 阶段 4：局域网 TLS、配对与多设备

- 显式局域网启动参数和网卡选择。
- 本地 CA、服务器证书、二维码配对、设备令牌、撤销和限速。
- viewer/controller 角色与单控制连接。
- 大历史/图片按需或分页传输。
- 完整连接认证与安全审计。

验收：未配对设备拒绝、错误指纹拒绝、过期/重放配对码拒绝、撤销立即生效、只读设备不能控制、刷新不取消 Run。

### 阶段 5：移动端验收与 PWA

- 真机测试 Android/iOS 的 TLS 信任、触屏审批、重连、后台恢复和内存/流量。
- 视验收结果增加本地 CA 安装指引或调整证书方案。
- 独立决定是否实现 PWA 安装与静态资源缓存。
- 必要时增加 KaTeX 和移动端性能优化。

验收：至少一台 Android 和一台 iOS 真机完成指定场景；未覆盖设备/浏览器明确标为未验证。

## 16. 验收清单

### 本机 golden path

- [ ] 启动服务并打开浏览器，无 API Key 进入任何 Web 消息。
- [ ] 提交 Prompt，流式正文和 thinking 正确显示。
- [ ] 工具执行、Bash 尾输出、审批和最终结果顺序正确。
- [ ] write/edit Diff 可查看；允许一次/本会话允许/拒绝与 TUI 一致。
- [ ] `/new`、`/resume`、`/model`、`/mode`、`/effort`、`/compact` 可用。
- [ ] `/skill:name` 加载、展示和失败草稿保留正确。
- [ ] 图片和压缩摘要正确显示。
- [ ] 关闭服务器后 Run/Shell/锁清理完成。

### 边界与异常

- [ ] 运行中不能提交下一条 Prompt；草稿保留且不自动发送。
- [ ] 取消、审批过期 ID、重复响应、Busy 错误有明确反馈。
- [ ] write/edit 的 Diff 预览失败时，页面和 WebSocket 都拒绝批准，重试成功后恢复批准选项。
- [ ] 浏览器刷新/断线不取消 Run，重连后状态与历史一致。
- [ ] 流式 delta 丢包不破坏最终快照；Bash delta 按替换处理。
- [ ] 工具执行中重连可恢复当前工具和最新输出，跨 Turn 复用 call ID 时输出归属正确。
- [ ] Session 切换后旧历史响应不覆盖新 Session。
- [ ] 超过 4 MiB 的会话可打开，首屏显示最近的 Run，向上加载旧页时可见消息位置不跳。
- [ ] 在途 Turn 不提前显示 unknown；Run 收尾后恢复真实语义。
- [ ] Markdown XSS、危险链接、远程图片、原始 HTML 被阻断。
- [ ] 开放代码围栏/LaTeX/跨 delta 列表在完成后精确渲染。
- [ ] 大历史、大 Diff、大图片有边界，不导致页面无响应。
- [ ] 错误与告警脱敏；工具参数保持原文契约。

### 局域网与多设备

- [ ] 仅显式网卡可连接，未启用时不监听局域网。
- [ ] TLS 证书与指纹匹配才能配对。
- [ ] 未配对、过期、重放、超频配对请求被拒绝。
- [ ] 每设备独立令牌可撤销；撤销后现有连接立即断开。
- [ ] viewer 不能控制；同一时间仅一个 controller。
- [ ] 控制权释放/接管不重复提交命令或审批。
- [ ] `/exit` 行为符合最终裁决。
- [ ] Android/iOS 真机完成 TLS、触屏、重连与后台恢复验收。

## 17. 测试与验证要求

- 协议：非法 JSON、未知类型、超长输入、错误字段、版本不匹配、伪造 requestId/deviceId。
- 安全：Origin/Host、令牌、配对码过期/重放、撤销、限速、日志脱敏、CSP/XSS。
- 集成：真实 SessionController + 临时工作区 + fake ModelService，覆盖 Run/审批/取消/压缩/恢复。
- 投影：同一快照和历史在不同连接时序下生成一致结果。
- Markdown：中文强调、GFM 表格、任务列表、代码围栏、LaTeX、XSS、流式完成校正。
- 浏览器：Playwright 验证 golden path 和移动尺寸；真实手机单独验收。
- 生命周期：启动失败、连接异常、服务器退出、Run 收尾、Session 锁释放。
- 回归：`npm run build`、`npm run lint`、`npm run test:application`、`npm run test:framework`，以及新增 Web 构建/测试脚本。
- Windows 与 Linux/WSL 均验证；无法覆盖的真机/Provider 场景明确标为未验证。
- 每阶段独立提交，提交前检查依赖、构建产物和凭据泄漏。

## 18. 待裁决项

阶段 0–1 的第 1–6、9 项已按 §22.1 推荐值裁决并实施；其余项目在对应阶段前仍需裁决：

1. 架构是否正式接受新增 Web 子系统，并允许 `src/web/` 与必要的 `src/presentation/`。
2. CLI 使用 `shana web` 子命令还是独立 `shana-web` bin。
3. 默认端口、自动打开浏览器、启动地址输出格式。
4. 网页 `/exit` 是关闭整个服务，还是仅关闭页面；推荐关闭整个服务。
5. 控制权是否允许主动抢占，以及断开后的释放/宽限规则；推荐自动释放、不取消 Run。
6. `zod` 是否纳入，或使用项目既有手写运行时校验。
7. 本地 CA 的生成、存储、轮换和手机信任指引。
8. 设备元数据格式、设备命名、撤销审计和本地管理员界面。
9. 本机阶段是否也使用 TLS；推荐回环 HTTP + 令牌，局域网强制 TLS。
10. PWA 是阶段 5 默认交付，还是单独立项。
11. 首期浏览器支持矩阵与真机范围。

## 19. 风险与应对

- **远程控制等价于远程 Shell 入口**：限定私有网络、设备认证、控制权和撤销；不提供公网模式。
- **`full` 模式风险**：远端界面明确警示，不静默切换或自动启用。
- **自签名证书体验**：二维码绑定指纹，提供手机信任指引并真机验收。
- **事件不可重放**：重连以快照/历史恢复，不自动重试提交或审批。
- **多客户端竞争**：唯一控制连接，迟到命令按连接代次和真实 Controller 状态拒绝。
- **Markdown XSS**：原始 HTML 默认禁用 + DOMPurify + CSP + 危险 URL/远程图片限制。
- **流式性能**：只更新当前节点、节流解析，必要时提取稳定前缀扫描。
- **大 payload**：有界广播缓冲、大小上限、历史/图片按需加载。
- **Session 与工作区并发**：保留现有独占锁和多进程风险声明，不承诺跨进程事务隔离。
- **npm link 部署**：确认 `dist/web/` 被构建并可从全局 `shana` 入口找到。
- **手机后台限制**：不承诺后台保活，重连恢复；通知不自动授权。

## 20. 完成定义

- TUI 与 Web 共用同一 Core 和持久化语义，不存在第二套 Agent 状态机。
- 本机 Web 功能覆盖当前 TUI 主要路径，且安全边界有自动化测试。
- 局域网接入只有在 TLS、配对、撤销和单控制端全部完成后才启用。
- Session v6、工具权限、Run 不变量和现有测试无回归。
- 真实浏览器与真机未覆盖项如实记录，不将单元测试通过等同于端到端通过。

## 21. 验证记录

- 本文件创建：仅方案文档，无生产代码变更。
- 2026-11-24：根据当前代码核对补充 §22 具体实施计划；仅修改本文档，未安装依赖、未修改生产代码、未运行 build / lint / test。
- 2026-11-24：实施基线 build / lint / test:framework 通过；test:application **1382 passed | 7 skipped | 5 failed**，5 项均为已有 Git/Bash 策略失败。
- 2026-11-24：阶段 0–1 完成。build / lint / `tsc --noEmit` / test:framework 通过；test:web **42 passed**；CLI/TUI 入口与层边界定向测试 **18 passed**。完整 test:application **1426 passed | 7 skipped | 5 failed**，5 项仍为基线已有的 Git/Bash 策略失败。编译后 CLI 冒烟通过：随机端口启动、`/healthz` 200、根路径 404、`service.exit` 返回 result、进程退出码 0。
- 阶段 1 边界：根路径尚无浏览器客户端；初始全量历史超过连接 4 MiB 上限会关闭慢连接，分页与大历史优化留在阶段 2/4。`service.exit` 已纳入白名单并关闭整个服务，二次确认交互由阶段 2 页面实现。
- 2026-11-25：真实 Provider 可见浏览器走查完成，详见 §22.13。可见 Edge + 生产构建 + 真实 Controller/WebSocket + Aliyun Qwen4 MAX 已验证同步、thinking/正文流式、只读工具、slash 命令、流式取消、取消后续跑、刷新重同步与侧栏恢复；手机与 WSL Web 链路仍未验证。
- 2026-11-26：工具实时可见与 Run 级响应块修复完成，详见 §22.14。build / lint / test:framework / test:web **70 passed** 通过；完整应用 **1479 passed | 7 skipped | 5 failed**，5 项仍为既有 Git/Bash 策略失败。受控 fake ModelService 与本机可见 Edge 真实 Provider 均验证工具卡、参数/结果、Run 分组和刷新恢复；真实页面 `document.visibilityState=visible`，本轮可见窗口验收通过。
- 2026-11-24：阶段 2 首条本机浏览器纵切完成，详见 §22.11。build / lint / test:framework 通过；test:web **54 passed**；CLI/TUI 入口与层边界定向测试 **19 passed**。完整 test:application **1439 passed | 7 skipped | 5 failed**，5 项仍为基线已有的 Git/Bash 策略失败。真实 Chromium + Controller/WebSocket + fake ModelService 已验证同步、Prompt、流式、取消、运行中草稿、断线重连、刷新恢复与纯文本 XSS 边界；真实 Provider、可见浏览器目视走查、手机与 WSL 未验证。
- 2026-11-25：展示、命令与会话栏修复完成，详见 §22.12。build / lint / test:framework / test:web **62 passed** 通过；Core/TUI/投影定向测试 **168 passed**。完整 test:application **1459 passed | 7 skipped | 5 failed**，5 项仍为既有 Git/Bash 策略失败。真实 Chromium + Controller/WebSocket + fake ModelService 已验证两轮 thinking/工具顺序、工具结果配对、工作区路径、连接灯、命令补全、新建与恢复；真实 Provider、可见浏览器目视走查、手机与 WSL 未验证。

## 22. 具体实施计划（基于当前代码核对）

> 状态：阶段 0–1、阶段 2 首条本机浏览器纵切、§22.12 展示/命令/会话栏修复、§22.13 真实 Provider 可见浏览器走查及 §22.14 工具实时可见/Run 级响应块修复已完成；§22.1 阶段 0 推荐默认值作为当前实现基线。完整阶段 2–5 尚未完成，首条纵切边界见 §22.11。与代码核对不一致时，以代码事实和本节验证记录为准。
> 边界：不修改 I1–I9、Session v6、工具权限和单活动 Run 不变量；不新增第二套 Agent 状态机。

### 22.1 实施前裁决与推荐默认值

以下默认值需用户确认后才能进入对应阶段。

| 项目     | 推荐默认值                                                                                              | 阻塞阶段 |
| -------- | ------------------------------------------------------------------------------------------------------- | -------- |
| 架构边界 | 批准 `src/web/`；阶段 2 批准 `src/presentation/`。Core 不依赖 Web/展示层，浏览器代码不依赖 Node/TUI     | 阶段 0   |
| CLI      | 保留唯一 `shana` bin，增加 `shana web --port 7373`；无参数仍启动 TUI；当前不实现 `--open`               | 阶段 0   |
| 默认行为 | 绑定 `127.0.0.1`，默认不自动打开浏览器；启动输出带随机令牌片段的地址                                    | 阶段 0   |
| `/exit`  | 关闭整个服务并二次确认；断开页面不退出服务                                                              | 阶段 0   |
| 协议校验 | 版本化白名单协议，直接引入 `zod`，不依赖传递依赖                                                        | 阶段 0   |
| 传输同步 | 阶段 1 增加 `state.resync`、`history.load`；阶段 2 增加 `skill.list`。审批模式读快照，不增加 `mode.get` | 阶段 0   |
| 投影顺序 | 阶段 2 先提取共享纯投影供 Web 使用，阶段 3 再切换 TUI                                                   | 阶段 0   |
| 本机安全 | 回环 HTTP + 32 字节随机令牌；局域网阶段强制 TLS                                                         | 阶段 0   |
| 控制权   | 阶段 1 只允许一个控制连接；阶段 4 断开自动释放，不取消 Run，不主动抢占                                  | 阶段 4   |
| PWA      | 阶段 5 独立裁决，不作为本机 MVP 前置条件                                                                | 阶段 5   |

### 22.2 当前代码接入点

| 区域            | 已核实事实                                                                                                                                                          | 对 Web 实施的影响                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 公共 Runtime    | `src/application.ts:17-83` 提供 `AgentRuntime/createAgentRuntime()`，包含告警接管、启动告警缓冲和活 secrets 脱敏                                                    | Web 与 TUI 共用同一 Runtime，不重新组装 ModelService/SessionStore                                                          |
| 启动与清理      | `src/main.ts:136-169` 先创建 Runtime，再构造前端，先 `setWarningHandler` 后恰好一次回放 `startupWarnings`；失败时按前端是否构造完成分别 `dispose/controller.exit()` | Web 入口必须复用相同顺序和分层清理原则                                                                                     |
| Controller 命令 | `src/core/session-controller.ts:167-355` 已集中提交、取消、审批、压缩、Session/模型/模式/强度命令和幂等 `exit()`                                                    | Web 只做白名单映射，不复制 Busy、运行中限制、approvalId 和 Session 锁判断                                                  |
| Controller 快照 | `src/core/session-controller.ts:367-398` 返回深拷贝快照和原子订阅；快照没有 `revision`                                                                              | `revision/seq/sessionGeneration` 由 Web 适配层拥有，不进入 Core/Session Schema                                             |
| 历史读取        | `src/core/session-controller.ts:314-318` 的 `readHistory()` 没有 `commandPending` 或串行保护；`src/core/agent-loop.ts:876-885` 恒返回 `fromRecordSeq: 1`            | 历史响应必须带 Session 代次并防回退；不能在 Web 复制一个会阻断 Run 的 Core 命令锁                                          |
| 事件语义        | `src/core/events.ts:64-96` 区分正式/流式事件；`src/core/event-bus.ts:36-58` 合并 LLM delta，并将 `tool.output.delta` 作为整体替换尾快照                             | 浏览器不得拼接 Bash 输出；丢 delta 后以快照和终态历史校正                                                                  |
| TUI 投影        | `src/tui/store.ts` 混合纯投影、事件订阅、终端调度和交互状态；`src/tui/components/StatusBar.ts:40-115` 计算 Cache/Speed/Context                                      | 只提取纯函数，TUI 调度、键盘、ANSI、宽度和缓存保持原位                                                                     |
| Diff 预览       | `src/tui/components/DiffView.ts:14-70` 的 `buildDiff/reconstructEdit` 为可复用逻辑；`src/tui/approval-preview.ts:8-35` 负责 Node 读盘                               | 将纯 Diff 逻辑移到 `src/tools/edit-diff.ts`，将共享 Node 预览加载器移到 `src/tools/approval-preview.ts`，避免 Web 依赖 TUI |
| Skill           | `src/core/skills.ts:31-51` 中 `/skill:name` 是 Prompt 前置加载，`listSkillNames()` 实时读目录                                                                       | 补全需服务端 `skill.list`，浏览器不读文件系统                                                                              |
| 图片            | `src/sessions/records.ts` 的 `tool_result.images[]` 保存 base64、MIME、宽高                                                                                         | 本机阶段使用受控 data URL；移动阶段按 `recordSeq/toolCallId` 按需加载                                                      |
| 构建            | `package.json:12-20` 当前仅执行 TUI 构建；`tsconfig.json:21-22` 没有 DOM/lib 配置；`build-assets.mjs` 只清理 `dist/tui/framework/native`                            | 浏览器使用独立 tsconfig/Vite 构建；`build-assets.mjs` 不改，Web 产物输出到 `dist/web/`                                     |
| 层边界          | `eslint.config.js:40-129` 和 `tests/core/no-ui-dependency.test.ts:45-69` 已固化 Core/application→TUI 红线                                                           | 阶段 1 同步增加 Web→TUI、浏览器→Node 边界和静态测试                                                                        |

### 22.3 阶段 0：架构与基线

**修改文件**

- `AGENTS.md`：更新“仅 TUI”描述，增加 Web/展示层边界。
- `ShanaAgentArchitecture.md`：更新目标、非目标、§2 依赖方向和 §10 目录基线。
- `README.md`：增加最终 CLI 形态和分阶段状态。
- `WebPlan.md`：记录裁决结果和本节推荐值是否被接受。
- `PROGRESS.md`：仅本地记录当前基线、未验证项和下一步。

**任务**

1. 确认 §22.1 的阶段 0 阻塞项。
2. 明确公网暴露仍为非目标。
3. 明确 `src/presentation/` 只放共享纯投影，不放 Node I/O、TUI 框架或浏览器状态管理。
4. 不修改 I1–I9、Session Schema、Context 判据、工具权限和 Run 不变量。

**验收**

- 文档、ESLint 边界和目录计划一致。
- 在当前 HEAD 重新运行 `npm run build`、`npm run lint`、`npm run test:application`、`npm run test:framework`，记录真实结果。
- 未开始生产代码修改；架构未批准或基线失败无法解释时停止。

### 22.4 阶段 1：本机 WebSocket 闭环

**新增文件**

- `src/web/protocol.ts`：版本化信封、`zod` Schema、错误码、命令映射。
- `src/web/connection.ts`：单连接状态、`seq/revision/sessionGeneration`、有界发送缓冲和同步屏障。
- `src/web/server.ts`：HTTP Upgrade、认证、Runtime 生命周期、事件订阅/广播和关闭。
- `tests/web/protocol.test.ts`：非法 JSON、未知类型、超长输入、字段/版本错误。
- `tests/web/connection.test.ts`：序号缺口、缓冲上限、delta 丢弃和慢连接。
- `tests/web/server.test.ts`：真实 Controller + 临时工作区 + fake ModelService。
- `tests/web/security.test.ts`：令牌、Host、Origin、CSP、脱敏和日志。
- `tests/web/lifecycle.test.ts`：启动失败、断线、信号关闭、Run/压缩/命令/Shell 收尾和锁释放。

**修改文件**

- `src/main.ts`：增加 `shana web` 分支；将 `bindExitSignals` 的输入收窄为结构化 `dispose()` 能力，TUI 行为不变。
- `package.json`/lockfile：增加 `ws`、`@types/ws`、`zod`，增加 `test:web`。
- `eslint.config.js`、`tests/core/no-ui-dependency.test.ts`：增加 Web 和浏览器边界。
- `tsconfig.json`：阶段 1 仅编译 Node 侧 `src/web/**/*.ts`；阶段 2 再排除浏览器源码。

**协议**

公共信封：

```ts
{ v: 1, type: string, requestId?: string, payload?: unknown }
```

浏览器 → 服务端白名单：

- `prompt.submit { text }`
- `run.cancel`
- `approval.resolve { approvalId, decision }`
- `session.new`
- `session.resume { workspaceId, sessionId }`
- `session.list`
- `model.switch { providerId, modelId }`
- `mode.set { mode }`
- `effort.set { effort }`
- `compact { focus? }`
- `unknown.acknowledge`
- `state.resync`
- `history.load`
- `history.record { recordSeq, part, offset }`

会话相关命令在请求外层携带 `sessionGeneration`。`state.resync`、`session.list`、`service.exit` 是连接级命令。其余命令在连接未同步、缺少代次或代次过期时返回 `SYNC_REQUIRED`。

服务端 → 浏览器：

- `hello`：协议版本、能力和单控制连接角色。
- `snapshot`：Controller 深拷贝快照。
- `history`：当前 Session 已提交记录。
- `sync.status` 携带当前代次。同步中为 `syncing`，连续两次历史读取失败后为 `failed`，并附脱敏后的原因。
- `live.tools` 在同步时恢复活动工具及最新输出尾部。工具卡按 `assistantRecordSeq + toolCallId` 标识，工具输出仍按出现序号关联。
- `event`：现有 `BusEvent`。
- `warning`：结构化、脱敏后的运行时告警。
- `result`：按 `requestId` 返回的判别命令结果。
- `error`：稳定错误码和短消息，不含堆栈、凭据或令牌。

错误码至少区分 `INVALID_MESSAGE`、`VERSION_MISMATCH`、`UNAUTHORIZED`、`FORBIDDEN_ORIGIN`、`BUSY`、`INVALID_STATE`、`NOT_IMPLEMENTED`、`NOT_FOUND`、`PAYLOAD_TOO_LARGE`、`SYNC_REQUIRED`。

请求和事件示例：

```json
{ "v": 1, "type": "prompt.submit", "requestId": "r1", "sessionGeneration": 2, "payload": { "text": "检查 WebSocket 重连" } }
```

```json
{
  "v": 1,
  "type": "event",
  "seq": 12,
  "revision": 8,
  "sessionGeneration": 2,
  "payload": { "type": "llm.text.delta", "runId": "run-x", "delta": "你好" }
}
```

**启动顺序**

1. `bootstrap()`。
2. `createAgentRuntime()`。
3. 创建 Web Adapter，调用 `setWarningHandler()`。
4. 读取一次 `startupWarnings` 并保存在 Adapter 内存中；运行时接管只发生一次，每个新连接收到一次启动告警展示。
5. 订阅 Controller 事件。
6. 校验监听地址/端口后启动 HTTP/WebSocket。
7. 输出带令牌片段的回环地址。

Runtime 创建后的任何失败都必须关闭 Adapter 并 `await controller.exit()`；监听失败不得留下订阅或 Session 写者。

**初始化同步与竞态**

1. Upgrade 前完成令牌、Host、Origin 校验。
2. 发送 `hello`，连接进入 `syncing`。
3. 发送初始 `snapshot` 和 `sync.status`。首屏历史读取成功后依次发送屏障 `snapshot`、`live.tools` 和 `history`，连接随后进入就绪状态。
4. 同步期间事件进入有界缓冲。屏障快照携带 `revision/throughSeq/sessionGeneration`，仅释放代次一致且 `seq` 大于 `throughSeq` 的事件。
5. 首屏历史读取失败后间隔 500 ms 自动重试一次。再次失败时停止积压事件，页面保留当前代次已显示的历史，并提供「重试同步」。
6. `run.finished` 后刷新历史，确保持久化 ToolResult/assistant 记录最终一致。
7. `session.new/resume` 成功后递增 `sessionGeneration`，清理上个会话的展示状态并同步当时的连接。命令结果只发给发起连接。旧历史响应丢弃，即使切换后又回到同一 Session ID。
8. `seq` 缺口或 `SYNC_REQUIRED` 触发 `state.resync`，页面保留草稿，待用户再次提交。

**背压**

- 每连接上限建议为 256 条或 4 MiB。
- 正式事件优先；LLM delta 可合并丢弃，Bash delta 按 `runId/toolCallId` 保留最新尾快照。
- 丢 delta 必须保留 `seq` 缺口。
- 持续超限关闭慢连接并让其重连；不得等待 WebSocket 发送完成来驱动 Core。

**安全**

- 32 字节随机令牌仅放 URL fragment，通过固定 WebSocket 子协议发送。
- Upgrade 前精确校验令牌、Host、Origin；不使用查询参数或 CORS。
- 本机阶段只绑定 `127.0.0.1`。
- HTTP 设置 CSP、`nosniff`、`no-referrer`；CSP 不使用 `unsafe-inline`/`unsafe-eval`。
- 错误、告警和启动输出使用活 secrets 与 Web 令牌双重脱敏。
- 历史、工具参数、Diff、图片保持原审计内容，不做全局改写。

**关闭顺序**

1. 停止接受新连接。
2. 关闭现有 WebSocket 连接并退订广播。
3. `await controller.exit()`。
4. 等待 Run、压缩、命令和 Shell 收尾。
5. 清理连接缓冲、定时器和订阅。

关闭单个连接不调用 `controller.exit()`，不取消 Run。

**验收**

- 测试客户端完成提交、流式、审批、取消和终态历史。
- 刷新/断线不取消 Run，重连不重复提交。
- Session 切换后旧历史不覆盖新 Session。
- 服务关闭无残锁或受管子进程。
- 启动告警接管/回放次数正确，启动失败只清理一次。
- `npm run test:web`、`npm run build`、`npm run lint`、`npm run test:application`、`npm run test:framework` 通过。

### 22.5 阶段 2：原生网页 MVP

**新增文件**

- `src/web/client/index.html`、`main.ts`、`state.ts`、`websocket.ts`、`markdown.ts`、`styles.css`。
- 按需要拆分会话、输入区、审批、工具卡和 Diff 视图；不把 `web-preview.html` 作为生产单文件搬入。
- `src/presentation/conversation.ts`：消息顺序、工具配对、failed/aborted/unknown/interrupted、压缩分隔线和在途 Turn 豁免。
- `src/presentation/commands.ts`：命令可用性和运行中门控。
- `src/presentation/approval.ts`：审批选项和状态。
- `src/presentation/metrics.ts`：Context/Cache/Speed 展示模型。
- `src/tools/edit-diff.ts`：从 TUI 移出的 `buildDiff/reconstructEdit`。
- `src/tools/approval-preview.ts`：共享 Node 预览加载器，输入使用局部结构类型，不依赖 Core/TUI。
- `src/web/preview.ts`：按当前 `approvalId` 查找 pending approval、校验连接代次并调用共享加载器。
- `tests/presentation/`、`tests/web/client/` 和 Playwright 用例。

**修改文件**

- `src/tui/components/DiffView.ts`、`src/tui/approval-preview.ts`：改为使用共享纯逻辑/Node 加载器，终端渲染不变。
- `src/main.ts`：仅在单独批准自动打开浏览器后增加 `--open`；当前 CLI 不支持该参数。
- `package.json`/lockfile：增加 `vite`、`dompurify`、`@types/dompurify`；浏览器测试阶段增加 `@playwright/test`。
- 新增 `tsconfig.web.json` 和 Vite 配置；`build:web` 输出 `dist/web/`。
- `build` 串行执行浏览器类型检查/Vite 构建、Node 编译和现有 native 资产复制；Vite 先清理共享的 `dist/web/`，Node 随后补齐服务端产物，不修改 `build-assets.mjs`。
- ESLint：禁止 `src/web/client/**` 引用 Node、Core、TUI 和服务端实现；禁止 Web 服务端依赖 TUI。

**功能任务**

1. 复用预览页配色、布局和组件层次，移除 demo 状态、假命令和内联脚本 CSP。
2. 接通输入、草稿、流式正文/thinking、Bash 尾输出、工具卡、审批和 Diff。
3. 接通 `/new`、`/resume`、`/model`、`/mode`、`/effort`、`/compact`、`/cancel`。
4. 增加 `skill.list`，支持 `/skill:name` 加载、补全和失败草稿保留。
5. Markdown 管线固定为：原始 Markdown → `marked + CJK` → 受限 `highlight.js` → DOMPurify → DOM。
6. 默认转义原始 HTML；拒绝危险协议、远程图片、iframe/object/embed；外链添加 `noopener noreferrer`。
7. 流式只在当前消息上按 `requestAnimationFrame` 更新；完成后全文校正，已完成历史不重复解析。
8. 复用 `history.load` 做首屏、向前翻页和新增记录追赶，按序列化字节数控制传输量，实施见 §22.15。阶段 4 再评估 Core 增量读取。
9. 本机图片使用受控 data URL/blob。历史图片按需传输，移动端交互和性能验收留到阶段 4–5。
10. 运行中禁止提交，草稿不排队，空 Enter 不发送。

**验收**

- 投影黄金样本与 TUI 当前语义一致。
- Markdown/XSS、断线重连、Session 切换竞态、审批和 Diff 自动化通过。
- Playwright 完成本机 golden path 和移动尺寸检查。
- 大历史/大 Diff/大图片有明确边界，不导致页面无响应。
- `npm run test:web`、`npm run build`、`npm run lint`、`npm run test:application`、`npm run test:framework` 通过。

### 22.6 阶段 3：共享投影与 TUI 回归

**修改文件**

- `src/tui/store.ts`、`src/tui/components/StatusBar.ts`、`ApprovalDialog.ts`、`DiffView.ts` 及对应测试。
- Web 客户端改用同一 `src/presentation/` 输出。

**顺序**

1. 为同一快照/历史建立 TUI/Web 等价测试。
2. 先切换 store 纯派生部分。
3. 再切换状态栏和审批组件。
4. 最后运行 application/framework 全量回归。

TUI 的 `setImmediate` 调度、事件订阅、草稿、modal、选择索引、双击窗口、终端宽度、ANSI/wrap、缓存和 `dispose` 保持现状。

**验收**

- 消息 ID、顺序、aborted/unknown/compaction、工具配对、审批选项和指标无变化。
- 现有 TUI 测试零回归。
- 任何语义变化都停止并回到投影层修正，不在某一端单独打补丁。

### 22.7 阶段 4：局域网 TLS、配对与多设备

**新增文件**

- `src/web/devices.ts`：配对码、设备令牌哈希、签发、撤销、限速和审计元数据。
- `src/web/tls.ts`：本地 CA、服务器证书、SAN 和指纹。
- `tests/web/devices.test.ts`、`tests/web/tls.test.ts`、多设备集成测试。

**任务**

1. 显式局域网启动参数和私有网卡选择；未启用时不监听局域网。
2. 非回环连接强制 `wss://`，不提供关闭 TLS 的降级路径。
3. 二维码绑定服务地址、证书指纹和短期一次性配对码。
4. 设备令牌只存 SHA-256 哈希、名称、签发时间和撤销状态。
5. viewer 只读；唯一 controller；断开自动释放控制权但不取消 Run。
6. 迟到审批按 `approvalId` 和连接代次拒绝。
7. 实现真正的历史增量读取和图片按需加载。
8. 本机管理员能力不通过普通手机页面开放。

**验收**

- 未配对、错误指纹、过期、重放、超频和撤销设备均被拒绝。
- viewer 不能控制；同一时间仅一个 controller。
- 刷新不取消 Run，控制权释放/接管不重复提交命令或审批。

### 22.8 阶段 5：移动端验收与 PWA

- 至少一台 Android 和一台 iOS 真机验证 TLS 信任、触屏审批、重连、后台恢复、内存和流量。
- 根据真机结果增加本地 CA 安装指引或调整证书方案。
- PWA 安装、manifest 和 service worker 独立裁决。
- 必要时增加 KaTeX 和移动端性能优化。
- 未覆盖设备/浏览器明确标记“未验证”，不以忽略证书错误或单元测试替代真机验收。

### 22.9 第一个可独立验收的切片

推荐第一个功能提交为：**带令牌的本机 `shana web` 纵切**。

包含：

- `shana web --port` 入口。
- 令牌、Host、Origin、CSP 和消息大小边界。
- 快照/历史/事件同步。
- Prompt、取消、审批和退出清理。
- 断线重连与测试客户端。

不包含：完整 UI、Diff、Skill 补全、Vite、LAN/TLS、配对和 PWA。

**必须先红的红线测试**

1. 无令牌、错误 Host/Origin、伪造版本/字段均拒绝；令牌不进入查询参数、日志或错误。
2. 同 tick 双提交只有一个成功，另一个返回 Busy，无 Prompt 队列。
3. 断线不取消 Run；重连不重复提交；`seq` 缺口只重同步。
4. Session 切换后旧历史响应不能覆盖新会话，历史 `recordSeq` 不回退。
5. LLM delta 合并、Bash delta 替换，最终快照权威。
6. `startupWarnings` 接管和每连接展示次数正确；启动失败与信号关闭只清理一次并等待收尾。
7. 错误、告警和日志不含 API Key、Web 令牌或堆栈。
8. Node/Web 包不含 TUI/native 资产，Core/application 不依赖 Web。

### 22.10 验证与停止条件

- 每阶段独立提交；提交前检查依赖、构建产物、凭据和本机路径泄漏。
- Windows 与 Linux/WSL 均验证；无法覆盖的真机/Provider 场景明确标记“未验证”。
- `PROGRESS.md:139-164` 列出的真实 Provider、终端和 native 资产占用问题仍需单独处理。
- fake ModelService 通过只证明协议、状态和生命周期，不证明真实 Provider MVP 已完成。
- 出现鉴权绕过、旧历史覆盖、重复提交/审批、退出残锁、Core 反向依赖、TLS 降级或双控制端时立即停止。

### 22.11 阶段 2 首条本机浏览器纵切（2026-11-24）

**已交付**

- Vite + 原生 TypeScript 生产客户端，沿用已接受的视觉原型；浏览器代码只依赖自身协议、连接、会话模块与 CSS。
- 令牌片段引导、同标签页刷新恢复、URL 片段清除；真实 WebSocket 初始同步、快照/历史恢复、事件序号缺口重同步。
- Prompt、乐观用户气泡、流式正文/thinking、取消、运行中提交门控、草稿保留且不排队；终态清除废弃流式片段，权威历史去重。
- 有界指数退避重连，不重放命令；断线拒绝未确认请求；刷新不取消 Run。
- 静态资源仅开放根页面与 `/assets/` 白名单；索引不缓存，哈希资源不可变缓存；CSP 保持不变。
- 服务端选择固定公共认证子协议 `shana-token.v1`，不反射秘密令牌，修复真实浏览器 101 后拒绝连接的问题。
- 构建顺序改为浏览器先构建、Node 随后编译，避免 Vite 清理 `dist/web/` 时删除 Node 侧 `server.js`；编译后 CLI 冒烟通过。

**主要文件**

- `src/web/client/index.html`、`main.ts`、`style.css`、`connection.ts`、`session.ts`、`protocol.ts`。
- `vite.config.ts`、`tsconfig.web.json`；`package.json` 串行构建 Node、浏览器与 native 资产。
- `tests/web/client/`、`tests/web/client-assets.test.ts`、`tests/web/security.test.ts`、`tests/core/no-ui-dependency.test.ts`。

**验证与边界**

- build / lint / test:framework / test:web 54 项 / CLI 与层边界 19 项通过；完整应用 1439 passed、7 skipped、5 个既有 Git/Bash 策略失败。编译后 CLI 冒烟通过：随机端口启动、`/healthz` 200、根页面 200、`service.exit` 返回 result、进程退出码 0。
- 真实 Chromium、真实 Controller/WebSocket、fake ModelService：golden path、流式、取消、运行中草稿、断线重连、刷新恢复与恶意 HTML 纯文本展示通过；最终生产包重新加载后无控制台错误。
- 自动化浏览器页处于 `hidden`，交互走查曾临时启用帧捕获和渲染调度探针以绕过后台页暂停的 `requestAnimationFrame`；探针已从源码和最终产物移除。可见浏览器目视走查仍标未验证。
- 本纵切不含 Markdown/高亮、Diff/审批、工具流式输出、Session/模型/模式命令、Skill、图片、PWA、共享投影或 TUI 迁移；完整阶段 2 仍未完成。
- 真实 Provider、Android/iOS 真机与 WSL Web 链路未验证。

### 22.12 展示、命令与会话栏修复（2026-11-25）

**已交付**

- LLM delta 增加 `turn/attempt` 身份，新增 `llm.attempt.finished`；EventBus 与 Web 缓冲按 Attempt 分离，同 Turn 重试不再拼接；浏览器保留溢出重发的同编号多次 Attempt，取消 Run 不覆盖已失败/已完成终态。
- 新增纯 `src/presentation/conversation.ts`：持久化与流式 thinking 归属各自 assistant/Turn，工具调用按 `assistantRecordSeq + toolCallId` 配对，多 Turn 与 transient Attempt 按稳定 ID 排序；取消 thinking 隐藏，孤立工具结果仍可见。
- Web 渲染改用投影：thinking 位于 Shana 块内，工具参数与结果同卡，第二轮正文不会被工具结果冲到前面；动态文本继续使用 `textContent`。
- 工作区真实路径由 Node 边界注入 snapshot；连接灯区分 connecting、syncing、ready、offline，修复屏障快照误清同步状态与历史分页误清同步状态。
- 新增纯 `src/presentation/commands.ts` 与 `/` 补全：`/new`、`/resume`、`/cancel`、`/mode`、`/model`、`/effort`、`/compact`、`/exit`、`/quit`；`/skill:name` 仍走 Core Prompt 路径。
- 左侧会话栏接入真实 `session.list/new/resume`，包含当前会话、占用状态与 Session 代次门控；恢复请求只发送 `{ workspaceId, sessionId }`，不把列表项额外字段传给严格协议 Schema。

**验证与边界**

- build / lint / test:framework / test:web **62 passed** 通过；Core/TUI/投影定向测试 **168 passed**。完整应用 **1459 passed | 7 skipped | 5 failed**，5 项仍为既有 Git/Bash 策略失败。
- 真实 Chromium + Controller/WebSocket + fake ModelService：同步、两轮 thinking/工具顺序、工具成功结果、工作区路径、四态灯、命令补全、新建和恢复通过；浏览器验收发现的恢复协议错误已修复并复测。
- 自动化页 `hidden` 会暂停原生 `requestAnimationFrame`；结构验收临时使用构建产物中的调度探针，最终 build 已清除探针与临时验收服务。可见浏览器目视走查当时仍未验证，后续结果见 §22.13。
- 不含 Markdown、审批/Diff、图片、PWA、`skill.list`/Skill 补全或 TUI 投影迁移；完整阶段 2–5 仍未完成。真实 Provider 主路径见 §22.13，Android/iOS 真机与 WSL Web 链路未验证。

### 22.13 真实 Provider 可见浏览器走查（2026-11-25）

**环境与方法**

- 使用独立可见 Microsoft Edge 窗口、CDP 交互与截图，加载当前生产构建；浏览器 `document.visibilityState` 保持 `visible`，未使用 fake ModelService。
- 真实 Provider 为 Aliyun `qwen4-max`，界面显示 `QWen4 MAX`，thinking 开启、reasoning effort `high`、上下文窗口 256000。未记录或输出 API Key；临时 Web 访问令牌未写入本文。
- 页面通过真实 Controller/WebSocket 同步；工作区显示真实本机路径（本文不记录具体路径），连接显示“已连接 · 已同步”，状态显示“就绪”。

**已验证**

- 真实只读请求调用 `read(path=README.md)` 成功，工具参数与 `success` 结果同卡；thinking 与最终正文归属各自 Shana 块，正文位于工具结果之后。
- `/` 菜单列出全部首批命令；`/mode`、`/model`、`/effort`、`/resume` 选择器均可打开、展示真实选项并关闭。模型选择器显示 7 个模型，恢复选择器显示 7 个会话。
- 长文请求出现真实 streaming 状态、取消按钮和流式光标后触发取消；页面依次显示“已请求取消，等待运行收尾”“已取消”“Turn aborted”，最终回到 `Idle/就绪` 且无残留光标。
- 取消后发送真实 Prompt，Provider 正常返回“已恢复正常”，证明本次纯文本 aborted Turn 的后续请求未因回放配对失败。
- 显式刷新后重新同步完成；刷新前后均为 5 条用户消息、6 条 assistant 消息、12 个对话节点，末条内容一致，未重放命令。
- 从侧栏恢复历史会话“你好”成功，持久化用户消息、`read(path=PROGRESS.md)` 工具结果与最终回复均重新展示。

**观察与边界**

- 首次真实 read 请求因走查脚本在异步新建会话完成前重复提交，实际形成两次成功 Run；两次工具与最终总结均正确，未将其记为单次提交成功。
- 控制台与网络监听未发现页面异常、未处理拒绝或 WebSocket 错误；仅有 `/favicon.ico` 404，作为轻微遗留项记录，不影响本次主路径。
- Markdown 仍按原始文本展示；Markdown/高亮、审批/Diff、Skill、图片、PWA、TUI 投影迁移、局域网/TLS/配对、Android/iOS 真机与 WSL Web 链路仍未验证或未完成。

### 22.14 工具实时可见与 Run 级响应块修复（2026-11-26）

**已交付**

- `BrowserSession` 新增按 occurrence 保存的 transient 工具状态：`tool.started` 立即建卡，`tool.output.delta` 严格替换最新 2000 字符尾部快照，`tool.completed` 进入 `finalizing`；取消、断线、新 Run 和新 Session 代次按边界清理，合法 completed-without-started 不生成幽灵卡。
- 客户端声明并直接请求 `history.load(fromRecordSeq, limit)`；非同步 History 按 `recordSeq` 单调合并、去重、排序，持久化游标不倒退。工具开始/完成与 Run 结束触发增量读取，在 Run 完成前补齐权威参数和结果。
- 纯投影新增 transient/persisted 工具合并与稳定 `executionKey`，按 Run/call ID/Turn 或 occurrence 回退匹配；持久化结果优先于 liveOutput，空字符串结果也有效。参数摘要复刻 TUI 字段/默认值，Bash 使用单行预览与完整命令，不显示通用原始 JSON。
- 新增纯 `groupConversationByRun()`；同一 Run 只生成一个 Shana 头像、作者、模型、时间、状态和外层块，Turn/Attempt 降为内部段。用户气泡保持独立，跨 Run 不合并，旧 Run outcome 不污染新 Run。
- 工具卡有 liveOutput 时自动展开；仅用户点击写入手动选择，自动展开不再被原生 `toggle` 误记。最终结果到达后未操作卡片默认折叠，手动展开/折叠选择优先。

**自动化验证**

- 定向 Web/投影测试 **55 passed**；`npm run test:web` **70 passed**；`npm run build`、`npm run lint`、`npm run test:framework` 通过。
- 完整应用 **1479 passed | 7 skipped | 5 failed**。失败仍为基线五项：`checks the effective index and rechecks environment changes`、`allows split index only in auto without freshening it during analysis`、`checks both the per-worktree and common metadata directories`、`recognizes index version 4 and does not treat a filename as a link extension`、`resolves Git through the actual Bash command path`；无第六项新增失败。
- 服务端集成补测 `fromRecordSeq > 1` 的真实分页；客户端覆盖乱序页、全量/增量竞态、重复 recordSeq、工具 occurrence、ghost/late output 和缓冲事件刷新。

**实际 Edge 验收**

- 生产构建 + 真实 Controller/WebSocket + 受控 fake ModelService：同一 Run 两 Turn 复用 call ID `same`，Bash 分阶段输出 `stage-1 → stage-1/stage-2`，工具完成前卡片、参数和实时输出可见；最终结果为真实 Shell 输出，liveOutput 消失，两个工具分别归入 Turn 1/2，同一 Run 仅一个 `.shana-run` 和一个作者，刷新后无重复。
- 自动展开修复后，未操作 Bash/read 卡最终均折叠；手动展开 Bash 后最终保持展开，手动优先级通过。两轮均在真实可见 Edge 窗口复核，`document.visibilityState=visible`，截图已逐张目视检查；未使用可见性模拟或生产调度探针。
- 本机可见 Microsoft Edge + 真实 Provider `DeepSeek Flash V4.1`：一次两 Turn Run 调用两个 `read` 工具，分别读取 `package.json` 与 `src/web/client/protocol.ts` 前 30 行；参数、成功结果和最终中文总结归入同一 Run，刷新后两条工具记录完整。页面全程 `visible`，控制台无异常、未处理拒绝或 WebSocket 错误。
- 为排除桌面会话的后台页暂停，Edge 以有头模式置前台，并禁用 Windows 原生窗口遮挡判定；验收读取真实 `document.visibilityState` 和焦点状态，不以 CDP 模拟可见性代替。此前 §22.13 与本轮的可见窗口结论均基于实际页面状态。

**边界与未验证**

- 本轮真实 Provider 只验证 read 工具；真实 Provider 的 Bash 实时输出、跨 Turn 复用同一 toolCallId、DeepSeek/Qwen 之外 Provider 的工具流式行为未验证。
- 重连不恢复断线期间丢失的 liveOutput；快照不含该状态，只能等待后续快照或权威 History。
- 初始 History 超过 4 MiB、真实网络延迟/丢包/背压、手机、WSL、其他浏览器未验证；Core/Store 增量读取优化不在本轮范围。
- 未修改 Core 状态机、Session v6、I1–I9 或 Web 协议版本；未引入 React、Markdown、Diff、图片、PWA、审批 UI 或 TUI 投影迁移。

### 22.15 阶段 2 后续修复与验收

按最近历史分页、网页审批、工具重连、流式渲染的顺序交付。Web Adapter 负责传输和展示状态，`SessionController` 继续负责 Run、Session 与审批状态。Session v6 和 I1–I9 沿用现有架构约定。

#### 1. 最近历史分页与滚动定位

- [x] 在 `src/web/server.ts` 和两端 `protocol.ts` 实现有界历史响应。首次同步读取最近 5 个 Run，将当前活动 Run 纳入其中。一轮包含触发 Run 的用户 Prompt 及其模型 Turn 和工具记录。旧页沿用 `history.load` 并传排他的 `beforeRecordSeq`，返回下一页游标和是否还有更早历史。Run 进行中、结束后及重连追赶使用含起点的 `fromRecordSeq`。首连和重同步改发最近页，Run 结束只补新增历史。
- [x] 页同时限制记录数和实际出站 JSON 信封的 UTF-8 字节数。保留 4 MiB 连接背压上限，页预算留出控制消息的空间。优先在 Run 边界断页。遇到超过预算的 Run，标明该 Run 只加载了部分记录，避免工具结果跨页时误报 `unknown`。历史图片及 Diff 随页交付元数据，展开时按当前会话和记录标识请求原始内容。需要完整展示的大文本按有界块传输，浏览器拼完整后再合并该记录。Session JSONL 保留原始完整记录。
- [x] 在 `src/web/client/session.ts` 分别维护旧页和新增记录的游标，按 `recordSeq` 合并、去重和排序。旧页仅更新向前翻页的游标。`throughSeq` 负责事件同步，历史游标负责补齐已提交记录。首屏和状态快照就绪后即可操作。重连确认仍是同一会话后，保留已加载页面并追赶新增记录。刷新只加载最近页。切换会话时清空旧窗口，并丢弃旧连接或旧 Session 代次的迟到响应。
- [x] 在 `src/web/client/main.ts` 实现首屏定位底部和向上滚动加载。每次只发一个旧页请求，插入前记录第一条可见消息的稳定 ID 和像素偏移，插入后恢复。首屏太短时显示「加载更早消息」入口。加载失败保留现有消息和滚动位置，允许重试。无更早记录时停止请求。
- [ ] 在 `tests/web/server.test.ts`、`tests/web/client/session.test.ts` 和投影测试覆盖总历史或单条记录超过 4 MiB、跨页工具配对、空会话、尾部追加与旧页同时返回，以及切换会话时的迟到响应。用真实浏览器确认首屏范围、上滚锚点、断线时新增记录追赶和最后一页行为。第一版沿用 Controller 历史读取，分别测量 Store 读取与浏览器首屏耗时，再决定是否推进磁盘尾读。

#### 2. 网页审批与 Diff 成功门控

- [x] 在 `src/web/server.ts` 根据 `permission.requested` 和 `permission.resolved` 推送 Controller 快照，页面优先显示「等待审批」。新增 `approval.preview`，浏览器只传当前 `approvalId`，Node 根据对应 pending approval 派生目标并生成 Diff。加载结束后复核连接、Session 代次和当前审批 ID，再发送预览结果。
- [x] 在页面接通 `approval.resolve`。`write` / `edit` 预览加载中或失败时禁用「允许一次」和「本会话允许」，保留「拒绝」「取消 Run」，失败时显示原因和「重试预览」。成功后启用适用的批准选项，`onceOnly` 时隐藏「本会话允许」。提交后等待服务端确认。审批被解决或撤销时清理卡片与预览。
- [x] Web Adapter 开始生成预览时清除该次审批的旧预览状态，同一审批只生成一份在途预览。成功响应发送后，为当前连接、Session 代次和 `approvalId` 记录成功状态。处理 `write` / `edit` 的批准请求时复核该状态及当前 pending approval，再调用 Controller。重连需重新取得预览。旧审批或旧连接的迟到结果不能解锁新审批。拒绝和取消沿用现有 Controller 命令与校验。
- [ ] 在 `tests/web/server.test.ts` 和浏览器验收中分别对 write/edit 模拟预览失败与重试成功。断言失败时直接通过 WebSocket 提交批准也被拒绝，重试成功后才可批准。覆盖 `onceOnly`、重复提交、过期 ID、取消、重连和旧预览迟到。

#### 3. 重连恢复活动工具输出

- [x] 在 Web Adapter 按 Run 维护活动工具的 call ID、出现序号、工具名和最新输出尾部。保留同一 Run 内的出现计数，使用独立的临时展示消息在同步时补发活动工具，并与后续事件按同一连接同步屏障排序。输出尾部整体替换，新 Run、换会话、取消或完成后清理对应临时状态。最终工具结果从已提交历史恢复。
- [ ] 在服务端和 `BrowserSession` 的测试中覆盖同一 Run 两个 Turn 复用 call ID。在第二次 Bash 调用输出期间断线，重连后只恢复第二次执行的卡片并接续输出。验证最终结果覆盖实时尾部，取消或完成后的迟到输出无法复活旧卡片。

#### 4. 流式渲染保留现有节点

- [x] 在 `src/web/client/main.ts` 按 `runId` 保留 Run 容器，按消息 ID 和工具执行 ID 更新内部节点。分页时插入旧节点。高频 delta 只更新当前正文、思考块或工具输出。已提交历史到达后校正受影响的 Run。保留焦点、文本选区、手动展开状态以及上滚阅读位置，完成后再接入 Markdown 渲染。
- [ ] 用真实浏览器确认选中文本、展开思考块及上滚阅读旧消息时，新输出不会替换旧消息节点或拉回底部。覆盖新会话切换、Run 终态校正和同一组历史分多页加载。

#### 交付验证

- [ ] 每项先跑对应 Web、客户端或投影测试，最终运行 `npm run build`、`npm run lint`、`npm run test:web`、`npm run test:application` 和 `npm run test:framework`。分别记录可见浏览器、受控 ModelService 和真实 Provider 的验证结果及未验证项。
- [x] 单独诊断全量运行中的 Shell 关停用例超时。在 `tests/web/lifecycle.test.ts` 对照 Web 专项和全量运行，分别测量受管子进程启动、`server.close()` 和退出确认。依据测量判断超时发生在测试负载还是关停路径。

**实现边界与验证结果**

- 普通历史页最多 200 条记录或 512 KiB。大记录、历史图片、历史 Diff 和待审批 Diff 按每块最多 256 KiB 原始数据传输。流式快照超出预算时先省去累计文本副本，必要时只给在途 Attempt 的输出尾部并给出提示，已提交正文从分页历史恢复。
- build、lint 和 TUI 框架测试通过。Web 专项 76 项通过，Web、会话投影和 TUI Diff 定向 110 项通过。全量应用复跑 1490 项通过、7 项跳过。快照纯度回归用例改用注入时钟，避免真实耗时随测试调度漂移。
- 协议回归覆盖大历史同步、跨压缩记录的 Run 分页、write/edit 预览失败与重试、重连审批重新取预览，以及复用 call ID 时只恢复活动工具。可见浏览器工具不可用，滚动锚点和焦点的目视验收、真实 Provider、真实 Bash 浏览器重连和 WSL 均未验证。
- Shell 用例的启动、关停及退出确认耗时在 Web 专项约为 125 ms、2.26 s、1 ms，全量运行中约为 301 ms、4.29 s、1 ms。额外的等待主要发生在 `server.close()` 内。原先超时的具体子步骤仍待定位。

### 22.16 Web 异常状态机修复（2026-11-30）

依据 `WebExceptionStateMachine.md` 的 WX-01–WX-06 实施。本轮只修改 Web Adapter、浏览器客户端、Web 纯投影、测试和进度文档；未修改 Core/TUI，未改变 Session v6、I1–I9 或 Web 协议 v1，不自动重放 Prompt、审批或 Session 切换命令。

**已交付**

- `BrowserConnection` 成为唯一请求 ID 生成器；重复 ID 拒绝覆盖 pending。普通请求 10 秒、重同步 30 秒超时，断线时所有 pending 统一结算为 `UNKNOWN`，迟到回执忽略。
- `BrowserSession` 增加终态 Run 集合。四种 Run outcome 都关闭 streaming Attempt 和 running/finalizing 工具，清除 liveOutput；终态后的迟到 tool/LLM 事件只计数，不复活旧状态。
- Attempt 身份加入 occurrence，投影使用稳定 ID；同 Turn 失败 Attempt 位于最终 assistant 之前，已持久化 completed/unknown Attempt 不重复展示，工具 unknown 显示“结果未确认”。
- 新增 `HistorySync`：失败恢复 dirty，500 ms/1 s/2 s、上限 5 s 退避，读取期间的新 dirty 自动补跑，`hasMore` 继续分页，`current:false` 等待重同步，断线或代次变化使旧请求失效。
- 新增 Prompt 对账：保存请求、连接、代次、基线记录号和草稿快照；明确回执、`run.started` 或最旧的精确匹配 `user_prompt` 才能确认。未知结果保留草稿且不自动重发； submitting 期间禁用发送并拦截重复提交，确认后只清空未修改的草稿。
- 审批预览和提交使用 `(connectionEpoch, sessionGeneration, approvalId)` 令牌。未知结果释放锁但不重放；重连后仍 pending 时重新加载预览并提示上次结果未确认，审批消失时只提示已处理或失效。
- Web Adapter 用 Map 保存多个活动工具，按 Run/call ID/occurrence 隔离；同步屏障发送完整数组。历史 `limit` 的协议上限与实现统一为 200。

**自动化验证**

- `npm run test:web`：10 个文件、112 项通过。
- `npx vitest run tests/presentation`：2 个文件、25 项通过。
- `npm run build`、`npm run lint`、`npm run test:framework`：通过。
- `npm run test:application`：1522 项通过、7 项跳过、6 项失败。失败为 `tests/core/context-builder.test.ts` 的旧提示词结构断言，以及 `tests/security/bash-git-policy.test.ts`、`tests/security/bash-policy.test.ts` 的 Git 查询决策断言；均不在本轮 Web 修改范围，未擅自修复。

**可见 Edge 验收**

- 环境：生产构建、真实 Controller/WebSocket、隔离临时工作区、可控 fake ModelService、有头 Microsoft Edge `Edg/158.0.4370.45`；全程 `document.visibilityState=visible`，未使用可见性模拟。
- 已验证：流式 golden path；Prompt 回执丢失后的历史对账与 UNKNOWN 草稿保留；UNKNOWN Prompt 经同 Session WebSocket 重连后仍可收敛且不重放；Run failed 无 transient 残留；同 Turn 重试顺序；历史延迟与连续失败后的手动恢复；两个活动工具重连；seq 缺口触发一次重同步；Session 新建与恢复。
- 审批 UNKNOWN：丢弃批准请求后按钮锁释放，pending 审批和未知提示保留，不自动批准；WebSocket 重连后标记仍在。重新允许一次后 Run 正常完成，Session 仅一条 `tool_result`，文件内容只写一次。
- 最终监听窗口未捕获到网络错误或 JavaScript 异常。验收使用故障注入和 CDP 模拟断线，不是真实网络或 Provider 验收。

**未验证与边界**

- T08“审批提交后重连已不 pending”和 T14“向前分页失败”的可见浏览器走查未执行；其自动化回归已通过。
- 真实 Provider、真实断网、手机、WSL 和其他浏览器未验证。自动化测试使用 fake ModelService、假时钟和故障注入，不能替代上述验收。
- 本轮不新增 Prompt 队列、可靠事件协议、React 或顶层目录，也不把 Web 的 `seq/revision/sessionGeneration` 下沉到 Core。
