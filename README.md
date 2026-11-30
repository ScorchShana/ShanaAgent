# ShanaAgent

单 Agent 本地编码代理：TypeScript · Node.js · 内置 shana-tui 与本机 Web UI，基于 [`@earendil-works/pi-ai`](https://www.npmjs.com/package/@earendil-works/pi-ai) 接入 OpenAI Completions 兼容端点。单进程单活动 Run，多进程可共用同一工作区。

## 功能

- 六个内置工具：`read` / `glob` / `grep` / `write` / `edit` / `bash`；视觉模型另启用 `view_image`
- bash 运行中实时输出：命令执行期间每秒刷新输出尾部（最后 5 行），完成后折叠回最终结果
- 写操作与命令执行的人工审批，diff 预览
- 会话持久化为 JSONL（`~/.shana/sessions/`），诊断日志独立存放（`~/.shana/logs/`）且自动脱敏 API Key
- 长会话支持自动压缩，也可用 `/compact [重点]` 手动压缩。新请求开始前触发压缩时，会单独保留本次用户输入。执行途中压缩时优先保留当前 Run；预算不足时保留原始输入和最近几个完整 Turn，包括工具调用及结果。
- 项目规则：自动读取工作区 `AGENTS.md` 注入系统提示

## 环境要求

- Node.js >= 22.19.0
- Windows（Git Bash）或 Linux（含 WSL）

## 安装

```bash
git clone https://github.com/ScorchShana/ShanaAgent.git
cd ShanaAgent
npm install
npm run build
npm link
```

`npm link` 后可在任意目录使用 `shana` 命令。

## 配置模型

编辑 `~/.shana/model.json`（凭据仅支持明文 `apiKey` 一种方式；该文件只在本机，请勿提交到任何仓库）：

```json
{
  "current": { "provider": "deepseek", "model": "deepseek-chat" },
  "providers": {
    "deepseek": {
      "api": "openai-completions",
      "baseUrl": "https://api.deepseek.com",
      "apiKey": "sk-你的密钥",
      "models": [{ "id": "deepseek-chat", "contextWindow": 65536, "maxTokens": 8192 }]
    }
  }
}
```

- `api` 目前仅支持 `"openai-completions"`，可接入任何 OpenAI Completions 兼容端点
- `current` 可省略，默认取第一个 Provider 的第一个模型
- 模型条目必填 `id` / `contextWindow` / `maxTokens`；可选 `name` / `reasoning` / `reasoningEffort` / `samplingParams` / `cost` 等

## 使用

```bash
cd 你的工作区
shana
```

在 TUI 中直接输入需求即可开始对话；写文件与执行命令前会按配置请求审批。

本机 Web 传输服务可单独启动：

```bash
shana web --port 7373
```

服务仅监听 `127.0.0.1`，启动时输出带随机令牌的地址。可用 `/healthz` 检查服务状态。构建后，根路径提供浏览器页面，支持流式对话和思考过程、工具输出、审批、取消 Run、保留草稿、断线重连和恢复会话。恢复后先显示最近 5 个 Run，向上滚动可加载更早记录。网页批准 `write` 和 `edit` 前必须成功加载 Diff。输入 `/` 可查看命令，包括 `/new`、`/resume`、`/model`、`/mode`、`/effort`、`/compact` 和 `/cancel`。Markdown 渲染仍待实现。关闭服务会等待活动 Run 收尾并释放 Session 锁。

更新 Web 服务后请刷新已打开的标签页。同步失败时可在页面点击「重试同步」，草稿会保留在输入框中。

## 开发

```bash
npm run dev    # tsx 直跑源码
npm run dev:web # Vite 浏览器开发服务（需另行启动 shana web）
npm run build  # 编译到 dist/
npm test       # 应用测试（vitest）+ 内置 TUI 框架测试（node:test）
npm run lint   # ESLint（含层依赖边界强制）
npm run test:web # 本机 Web 协议、安全与生命周期测试
```

架构与开发约束见 [`ShanaAgentArchitecture.md`](./ShanaAgentArchitecture.md)、[`Tool.md`](./Tool.md)、[`AGENTS.md`](./AGENTS.md)。

## 许可证

[MIT](./LICENSE)
