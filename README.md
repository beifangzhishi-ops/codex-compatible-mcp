# CCM — Codex-Compatible MCP

[简体中文](README.zh-CN.md)

CCM connects AI assistants such as ChatGPT and Gemini to your own computers through MCP. Ask your AI to work on local files, run commands, edit projects, and move files between machines — directly from the conversation.

## What you can do

- **Work with local projects:** inspect files, edit code, run builds and tests, and use Git.
- **Use real terminals:** run shell commands, keep long-running processes alive, and interact with them.
- **Connect multiple computers:** manage workspaces and route tasks to different machines through one MCP connection.
- **Stay in control:** use Windows workspace sandboxing, manual approvals, optional AI-assisted reviews, and owner-managed permission rules.
- **Exchange files:** import chat attachments, publish previews and downloads, and transfer files between Workers.

CCM brings Codex-derived execution tools to your existing AI assistant. The assistant handles reasoning and conversation; CCM handles execution on your computers.

## Quick start

**Requirements:** Node.js 20+, Rust with Cargo, and on Windows, Visual Studio 2022 Build Tools with C++ support and the .NET Framework C# compiler. Windows is the supported platform for restricted execution.

Run these commands in PowerShell:

```powershell
git clone https://github.com/beifangzhishi-ops/codex-compatible-mcp.git
cd codex-compatible-mcp
npm ci
npm start
```

CCM starts a Controller and a local Worker. The local MCP endpoint is `http://127.0.0.1:18209/ccm/mcp`.

### Connect your AI assistant

1. For a local MCP client, use the local endpoint.
2. For cloud assistants such as ChatGPT, configure the HTTPS OAuth gateway following the [deployment guide](docs/deployment.md#oauth-protected-public-endpoint), then add its `https://<host>/ccm/mcp` URL as a custom MCP connection and complete authorization.
3. Open the private [management page](http://127.0.0.1:4193/), register a project directory, and copy its workspace handle into your AI conversation.

Try asking: **“Use this workspace to inspect my project and explain how to run it.”**

## How it works

```text
ChatGPT / Gemini / MCP client
             |
       CCM Controller
        /          \
  Local Worker    Remote Worker
  Your computer   Another computer
```

The Controller routes requests; Workers run commands and access files on the selected computer. The management page lets you register projects, manage permissions and configure optional automatic review.

## Documentation

| Guide | Contents |
| --- | --- |
| [Deployment](docs/deployment.md) | Installation, HTTPS/OAuth, background services, remote Workers, network settings |
| [Usage](docs/usage.md) | Workspaces, tools, sessions, files, conversation history |
| [Permissions](docs/permissions.md) | Sandbox, approvals, command rules, timed Full Access |
| [Development](docs/development.md) | Architecture, MCP contracts, client compatibility, testing |
| [Codex alignment](docs/codex-parity.md) | Upstream source mapping and alignment status |
| [Automatic review](docs/auto-review.md) | Guardian design and implementation |

## License

MIT. See [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md) for upstream components.
