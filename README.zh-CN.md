# CCM — Codex-Compatible MCP

[English](README.md)

CCM 通过 MCP 将 ChatGPT、Gemini 等 AI 助手连接到你自己的电脑。你可以直接在聊天中让 AI 操作本地文件、执行命令、编辑项目，以及在多台电脑之间传输文件。

## 能做什么

- **操作本地项目：** 阅读文件、修改代码、运行构建与测试、使用 Git。
- **使用真实终端：** 执行 Shell 命令，保持长时间运行的进程，并与进程交互。
- **连接多台电脑：** 通过一个 MCP 连接管理工作区，将任务交给不同电脑执行。
- **管理操作权限：** Windows 工作区沙箱、手动审批、可选的 AI 自动审批及自定义权限规则。
- **交换文件：** 导入聊天附件、发布预览和下载链接、在 Worker 之间传输文件。

CCM 将源自 Codex 的执行工具带给你正在使用的 AI 助手。AI 负责思考与对话，CCM 负责在你的电脑上执行操作。

## 快速上手

**环境要求：** Node.js 20+、Rust（含 Cargo）；Windows 还需要带 C++ 工具链的 Visual Studio 2022 Build Tools 和 .NET Framework C# 编译器。目前支持受限沙箱执行的平台是 Windows。

在 PowerShell 中运行：

```powershell
git clone https://github.com/beifangzhishi-ops/codex-compatible-mcp.git
cd codex-compatible-mcp
npm ci
npm start
```

CCM 会启动 Controller 和一个本地 Worker。本地 MCP 地址为 `http://127.0.0.1:18209/ccm/mcp`。

### 连接 AI 助手

1. 本地 MCP 客户端可以使用上述本地地址。
2. ChatGPT 等云端助手需要按[部署指南](docs/deployment.md#oauth-protected-public-endpoint)配置 HTTPS OAuth 网关，再添加 `https://<host>/ccm/mcp` 作为自定义 MCP 连接并完成授权。
3. 打开私有[管理页面](http://127.0.0.1:4193/)，注册项目目录，将复制的工作区句柄发给 AI。

试着对 AI 说：**“使用这个工作区，检查我的项目并告诉我如何运行。”**

## 工作原理

```text
ChatGPT / Gemini / MCP 客户端
             |
       CCM Controller
        /          \
   本地 Worker    远程 Worker
     本机           另一台电脑
```

Controller 负责分发请求，Worker 在选定电脑上执行命令和访问文件。管理页面用于注册项目、管理权限和配置可选的自动审批。

## 详细文档

进阶文档目前以英文编写。

| 文档 | 内容 |
| --- | --- |
| [部署指南](docs/deployment.md) | 安装、HTTPS/OAuth、后台服务、远程 Worker、网络设置 |
| [使用指南](docs/usage.md) | 工作区、工具、会话、文件交换、对话历史 |
| [权限管理](docs/permissions.md) | 沙箱、审批、命令规则、限时全权限 |
| [开发文档](docs/development.md) | 架构、MCP 协议、客户端兼容性、测试 |
| [Codex 对齐](docs/codex-parity.md) | 上游源码对应关系与对齐状态 |
| [自动审批](docs/auto-review.md) | Guardian 设计与实现 |

## 许可证

MIT。上游组件的许可证见 [LICENSE](LICENSE) 和[第三方声明](THIRD_PARTY_NOTICES.md)。
