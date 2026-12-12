# Deployment

[Home](../README.md) | [Chinese home](../README.zh-CN.md)

Install and run CCM, connect a cloud MCP client, and configure local or remote Workers. Run repository-relative commands from the CCM installation directory.

## Requirements

CCM requires Node.js 20 or newer and a Rust toolchain with Cargo.

On Windows, building the native execution helpers also requires Visual Studio 2022 Build Tools with the C++ toolchain and the Windows .NET Framework C# compiler. `scripts/build-native.mjs` locates these automatically when they are installed in standard locations.

## Quick start

```powershell
git clone https://github.com/beifangzhishi-ops/codex-compatible-mcp.git
cd codex-compatible-mcp
npm ci
npm start
```

By default:

```text
MCP endpoint:  http://127.0.0.1:18209/ccm/mcp
Health:        http://127.0.0.1:18209/ccm/health
WorkerHub:     127.0.0.1:18301
```

`npm start` builds the native helpers first, starts the Controller, then launches one local Remote Worker unless `CCM_SPAWN_LOCAL_WORKER=0`.

A standalone Worker can be started with:

```powershell
npm run worker
```

The `preworker` script builds the native helper for the current platform first.

## OAuth-protected public endpoint

For ChatGPT/plugin use, expose the OAuth sidecar rather than the raw Controller.

CCM's OAuth gateway uses the following authorization flow:

- OAuth 2.0 authorization code flow with PKCE S256
- dynamic public-client registration
- Protected Resource Metadata and Authorization Server Metadata
- bearer access tokens, refresh-token rotation, and revocation
- a local approval secret required at consent time
- only the OAuth sidecar is exposed through HTTPS ingress; the Controller and WorkerHub stay private

For a cloud assistant, configure the private primary origin and the public Cloudflare origin separately. If the local CCM started in Quick start is still running, stop it before starting the OAuth-enabled service group.

Prepare the primary origin:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\ccm-enable-oauth.ps1 `
  -PublicBaseUrl https://your-machine.your-tailnet.ts.net
npm run public
```

The default local ports are:

```text
OAuth sidecar: 127.0.0.1:18208
MCP Controller: 127.0.0.1:18209
WorkerHub:      127.0.0.1:18301
```

For public access, set `controller.env.CCM_ALTERNATE_ORIGIN` in `ccm.config.json` to your Cloudflare HTTPS origin. Configure Cloudflare Tunnel to forward that hostname to `http://127.0.0.1:18210`, then start or restart the OAuth-enabled service group. Keep the primary origin and management page private.

In the AI client's custom MCP/plugin settings, add `https://<public-host>/ccm/mcp` and complete OAuth consent. Copy the local approval secret from the private management page, rather than putting it in a chat or repository.

Configure the private publication endpoint after the sidecar is healthy:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\configure-ccm-publish-serve.ps1 -Apply
```

The public MCP resource is `https://<host>/ccm/mcp`. Runtime OAuth configuration is stored under `controller.env` in ignored root `ccm.config.json`; OAuth tokens/state and the local approval secret remain under ignored `.state/`.

OAuth owner controls are in the existing private 4193 management page. The secret is copied on demand with a same-origin, CSRF-protected POST; rotation generates 32 random bytes, replaces the secret file atomically, and does not revoke existing tokens. Individual/all grant revocation is explicit. The sidecar is the sole writer of OAuth token state; its owner-control listener (127.0.0.1:18211) authenticates requests with the local secret and is never routed publicly. The management page shows recent bounded security events, without token or secret values.

Consent failures are limited to five per source in 15 minutes; valid MCP calls and refreshes are not limited by this policy. Invalid bearer requests have a separate rate limit. Refresh rotation records used token hashes; a duplicate within 60 seconds is rejected without revoking the family, while later reuse for the same client/resource revokes the family. Security events are recorded in the existing HTTP log. The TS listener uses the socket address; only the dedicated Cloudflare listener trusts CF-Connecting-IP.

Set `controller.env.CCM_ALTERNATE_ORIGIN` to the public Cloudflare HTTPS origin for the dedicated `127.0.0.1:18210` listener. It has its own issuer, resource and upstream session file, shares the primary store and secret, and accepts only explicitly allowed OAuth, MCP and icon paths. Tokens are resource-bound. Cloudflare is the sole public CCM ingress. The primary TS issuer/resource and listener on 18208 remain local/Tailnet-only; the public CCM ingress uses Cloudflare only. Both listeners share the Controller. Configure `CCM_PUBLISH_ORIGIN` as the private Tailnet HTTPS origin and use Tailscale Serve on port 4194 to forward to `127.0.0.1:18212`. Apply `scripts/configure-ccm-publish-serve.ps1 -Apply` to configure that private listener. Never enable Funnel or Cloudflare forwarding for the publication listener. OAuth state, secret and both upstream session files live in `.state/oauth/`. Controller rules, Thread history, approval receipts and transfer state live in `.state/controller/`. The root `.state/` and `logs/` are ignored by Git. Keep the existing access controls on state directories. Native sandbox and operating-system service state keep their own locations.

Cloudflare Tunnel is CCM's public **ingress/control path**. Worker child processes such as `git`, `curl`, `npm`, or `pip` create independent outbound connections controlled by the proxy/direct mode described below.

若 Controller `/ccm/health`、OAuth 网关 `/health`、本地 MCP 调用及 Worker 状态正常，而公网 Host 调用失败且网关无对应请求日志，检查 Cloudflare Tunnel 的连接状态、入口规则及公开 OAuth 元数据；恢复以真实 Host 工具调用成功为准。

### ChatGPT MCP tool refresh

When any peer tool is introduced or its schema/description changes, restart the CCM Controller and refresh the ChatGPT CCM tool definitions. A new conversation or account reconnection alone may leave cached definitions.

1. Verify the running Controller responds to MCP `tools/list` with the intended complete tool inventory.
2. In ChatGPT **Settings → Plugins → CCM**, select **Refresh tools (刷新工具)**.
3. Confirm that ChatGPT can see and call the refreshed tools. A successful server response alone does not prove the Host updated its cache.

Refresh does not require recreating the connector or disclosing protected OAuth secrets. Initial plugin installation/OAuth consent remains a separate procedure.

## Windows scheduled-task operation

### Windows execution and administrator approval

Normal CCM commands run in the native Windows workspace sandbox. Its
restricted token and filesystem permissions prevent ordinary writes outside
the selected project; the separate administrator Agent provides real
administrator execution only after a frozen one-time Guardian or human
approval. Administrator commands are not workspace-confined.
The policy and sandbox status, limitations and test evidence are tracked in
`docs/codex-parity.md`.

### User-command environment refresh

CCM keeps Supervisor, Controller, and Worker runtime environments stable. On Windows,
each new user command reads the current Machine and User environment registry keys,
merges their variables (User overrides Machine), and constructs PATH in the Windows
order (Machine entries followed by User entries). The command-only environment is
applied consistently to pipe, PTY, restricted-sandbox, and approved execution. This
lets commands discover newly installed tools and DLL directories without restarting
the Supervisor or Worker. Existing running commands are unaffected.

Worker-specific `CCM_*` settings remain owned by the Worker and cannot be overwritten
by registry values. Existing command proxy-mode selection and the validated
`CURL_CA_BUNDLE` override from `ccm.config.json` (`worker.env` / `worker.child_env`) are applied afterward. Other
platforms continue using the Worker's inherited environment. The Windows registry
must be readable when starting a new command; errors are reported rather than
silently executing with an outdated environment.

CCM runs as the signed-in **ordinary Windows user**, not as an administrator.
`scripts/install-ccm-autostart.ps1` and `scripts/install-ccm-worker-autostart.ps1`
register the Controller group and Remote Worker scheduled tasks with `RunLevel
Limited`. They start at logon, retry on failure and supervise their own child
processes. Keep `CCM_PERMISSION_PROFILE=workspace-write` to restrict ordinary
command writes to the selected project. Explicit Full Access grants and trusted
unsandboxed commands use the **ordinary Worker's** Windows identity; they do not
acquire administrator rights automatically.

**Administrator execution (owner-approved CCM adaptation):** Run
`scripts/install-ccm-admin-agent.ps1` **once from an already elevated PowerShell**
on each Windows Worker machine. The installer creates a random private IPC key
under `.state`, restricts its file ACL to the account, Administrators and SYSTEM,
registers a separate `CCM Administrator Agent` Task Scheduler job with `RunLevel
Highest`, and starts it. The agent checks that its own token is elevated before
opening a random-port local TCP listener bound **only to 127.0.0.1**. Its
endpoint file is stored under `.state` and the ordinary Worker uses the
existing 256-bit secret to authenticate every IPC connection before forwarding
precisely a command invocation and its environment; the agent
streams stdout/stderr, handles stdin and cancellation, and returns an exit code.
The Worker never receives the administrator token. Missing agents, invalid keys
or broken connections fail closed rather than running as a different user.

To explicitly invoke it, set `run_as_admin=true` on `exec_command` with a valid
`workspace_handle`. The Controller freezes the exact command, Worker,
Workspace and administrator execution mode, then requests one-time approval:
Guardian decides first when enabled; its refusal blocks dispatch, and review
errors terminate without a human approval card. If Guardian is disabled, human
approval is required. An approval never persists an administrator Allow rule.
The approved command runs with full administrator permissions and **no workspace
write boundary**.
Only explicit parameter use selects the agent; no command matching or sandbox
failure should trigger an automatic administrator retry. The option cannot
combine with `sandbox_permissions=require_escalated`, `prefix_rule` or
`full_access_grant_id`; neither ordinary Full Access nor a saved Allow rule
authorizes administrator execution. `apply_patch` is not privileged.

**Model-facing permission retry hint (2026-11-13):** `exec_command` tells the
Host to consider `run_as_admin=true` after a completed Windows command fails
with clear administrator-token evidence, instead of stopping at the first
denial or asking for a manual elevated terminal. The shared execution-result
formatter adds a `permission_hint` to both text and structured content for
the protected `\\.\pipe\ProtectedPrefix\Administrators\...` pipe and explicit
Windows elevation-required errors. Generic `Access is denied`, path, network
and sandbox failures do not qualify. This is Host-facing guidance only: CCM
does not auto-retry, change execution permissions, bypass Guardian/human
approval, or hide the original process error; the model still must judge task
authorization before making a new administrator call.

For a completed command that fails due to sandbox restrictions, `exec_command`
also advises the Host to proactively consider an authorized retry with
`sandbox_permissions=require_escalated` (normal approval flow), or use a valid
owner-supplied `full_access_grant_id`. This is tool-level guidance only; it
does not change the sandbox, approval policy or administrator retry formatter.

To repair or upgrade an administrator agent that cannot be reached through
`run_as_admin=true`, execute `scripts/install-ccm-admin-agent.ps1` **from an
independent, elevated Windows PowerShell on that machine**. The installer
stops the registered task, removes only stale agent Node processes launched
from this installation, replaces the task, and verifies the new elevated
loopback endpoint before reporting success. Do **not** run this recovery
installer through the administrator agent itself: stopping the agent would
also terminate the command connection. A CCM ordinary-command sandbox
approval does not elevate the Windows account token and cannot repair an
inaccessible `Highest` task.

**Deployment order (both 6v and noha):** Install and test the separate elevated
agent **before** replacing the currently scheduled CCM tasks; then run the
relevant normal-task installer, restart that scheduled task and check that its
actual principal is `Limited`. Test ordinary Git/Node/Python, a denied
outside-project write and an explicitly elevated command. Reinstalling the
scheduled tasks changes their saved principal; editing the scripts or using
`ccm.restart` alone does not. Keep a recoverable session on each machine until
the normal Worker reconnects. A Task Scheduler administrator authorization may
be required for one-time installation. Each subsequent administrator command
requires Guardian or human approval.

For an assistant-operated restart use `ccm.restart` rather than `exec_command`/`taskkill` or any command-prefix authorization. Its input is restricted to `{ "component": "controller_service_group" | "worker", "environment_id": "<registered id>" }`. The Controller checks `ccm.config.json` (`restart_allowlist`) on **every request**, requiring exact environment IDs in `controller_service_groups` or `workers` (no wildcard). The Controller group may only target the locally supervised Controller identity; a Worker request may only target an actively connected, healthy registered Worker. Neither action accepts an executable, shell, script, PID, path, nor arbitrary arguments; no `exec_command` or approval-policy permissions are created. Add new Worker identities by updating the allowlist, without changing code or restarting the Controller. Invalid/missing configuration fails closed.

The dedicated restart RPC makes the supervised target exit after acknowledging the request. `ccm-supervisor.ps1` restarts the Controller, local Worker and OAuth sidecar as a group; `ccm-worker-supervisor.ps1` or `LocalWorkerSupervisor` restores an individual Worker. Controller service-group restart checks the existing Supervisor-owned gateway parent PID; remote-Worker restart checks the Supervisor-owned Worker PID; the local Worker uses its Supervisor launch marker. Processes without verified supervision reject restart. An accepted response means **requested, not recovered**: after the relevant reconnect, independently verify Controller health, Worker normal state, and OAuth sidecar health. The Controller connection will be interrupted when restarting its service group. The installer scripts manage startup, not routine restart; do not alter Task Scheduler configuration just to issue a restart.

主动重启现已增加停止期限：Worker 在停止清理完成后明确退出，清理超过 10 秒则以失败状态退出，避免残留句柄使旧进程永久存活。本地 Supervisor 只在白名单重启请求成功受理后设置 15 秒停止期限；届时只终止其仍拥有的旧子进程，收到退出事件后才启动替代进程。普通网络断线仍由 Worker 自行重连，不触发此强制终止。远端 Worker 同样使用上述 10 秒退出兜底，其现有 Supervisor 负责重新启动。

`ccm.restart` initiates an asynchronous Worker restart, with duplicate in-flight restart requests coalesced by the Controller. Check `ccm.list_workers` before and after restarting: successful recovery requires a normal Worker state with a new `connected_at` timestamp, not merely the old connection still reporting online. A Worker absent from discovery has not yet reconnected; timeouts and errors must not be reported as success. Controller service-group restarts additionally require separate Controller, OAuth, and Worker health checks.

For a Controller machine that should run the Controller, its local Worker, and the OAuth sidecar as one service group:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-ccm-autostart.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\ccm-status.ps1
```

Remove it with:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall-ccm-autostart.ps1
```

For a standalone Windows Remote Worker, create its machine-local root
`ccm.config.json` from the tracked `ccm.config.example.json` and customize
`worker.env`, `worker.child_env` and `codex.homes`. The root JSON is the only
CCM runtime configuration; each machine keeps its own ignored file.

Set at least `CCM_WORKER_HUB_CONNECT_HOST`; normally also give the Worker a stable `CCM_ENVIRONMENT_ID`. `CCM_WORKSPACE` is a Worker bootstrap workspace seed and is not a GPT-visible default project. Then install and inspect the Worker task:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-ccm-worker-autostart.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\ccm-worker-status.ps1
```

Remove it with:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\uninstall-ccm-worker-autostart.ps1
```

The Remote Worker supervisor reads root `ccm.config.json` itself, builds the native helpers on startup, and launches `src/worker/agent.mjs`. The Worker agent owns connection retry/reconnect behavior, so temporary Controller/network loss does not cause a process restart. `ccm.config.json`, PID files, and supervisor logs are local runtime state and are not committed.

`list_workers` reports connected Worker health and capabilities without project metadata. The management webpage queries projects per Worker; one unavailable Worker does not hide healthy Workers.

The Worker task installer resolves the current fully qualified Windows identity for both the logon trigger and task principal. This also supports machines whose hostname and local username are identical.

## Remote Worker example

The WorkerHub has no authentication or transport encryption in v0.1. Keep it on loopback or a trusted/private network.

On the Controller:

```powershell
$env:CCM_SPAWN_LOCAL_WORKER = "0"
$env:CCM_WORKER_HUB_BIND_HOST = "0.0.0.0"
npm start
```

On a trusted remote Windows Worker:

```powershell
$env:CCM_WORKER_HUB_CONNECT_HOST = "<controller-private-ip>"
$env:CCM_WORKER_HUB_PORT = "18301"
$env:CCM_ENVIRONMENT_ID = "build-windows"
$env:CCM_PERMISSION_PROFILE = "workspace-write"
npm run worker
```

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `CCM_HOST` | `127.0.0.1` | MCP HTTP bind host. |
| `CCM_PORT` | `18209` | MCP HTTP port. |
| `CCM_MCP_PATH` | `/ccm/mcp` | MCP endpoint path. |
| `CCM_WORKER_HUB_BIND_HOST` | `127.0.0.1` | Controller-side WorkerHub bind host. |
| `CCM_WORKER_HUB_CONNECT_HOST` | `127.0.0.1` | Worker-side Controller address. |
| `CCM_WORKER_HUB_PORT` | `18301` | WorkerHub TCP port. |
| `CCM_SPAWN_LOCAL_WORKER` | enabled | Set to `0` to prevent `npm start` from spawning a local Worker. |
| `CCM_ENVIRONMENT_ID` | OS hostname | Environment id advertised by a Worker. |
| `CCM_WORKER_ID` | environment id | Worker connection id. |
| `CCM_WORKSPACE` | current directory | Worker bootstrap workspace seed. It may seed Worker-local registry state, but it is not a GPT-visible default workspace/project or a new-project parent. |
| `CCM_PROJECTLESS_ROOT` | `~/Documents/CCM` | Root used for automatically created projectless workspaces. |
| `CCM_WORKSPACE_REGISTRY_FILE` | `<install>/.state/workspaces.json` for the packaged Worker | Worker-local registered and projectless workspace registry. |
| `CCM_WORKSPACE_HANDLE_FILE` | `<install>/.state/workspace-handles.json` for the packaged Controller | Persistent Controller workspace-handle registry. |
| `CCM_CONTROLLER_STATE_DIR` | Installation-relative `.state/controller` | Controller state directory, including execution policies and trusted package-script rules. |
| `CCM_APPROVAL_TTL_MS` | 259200000 ms (3 days) | Lifetime of pending execution approvals before they expire. Invalid or non-positive values fall back to the default. |
| `CCM_PROCESS_RESULT_TTL_MS` | 600000 ms (10 minutes) | Worker retention window for the unread final result of a yielded process after it exits. Expired completed records are removed automatically and do not count toward the 64 live-process limit. Invalid or non-positive values fall back to the default. This does not terminate live processes. |
| `CCM_PERMISSION_PROFILE` | `workspace-write` | `read-only`, `workspace-write`, or `full-access`. `full-access` uses normal Worker host permissions and skips execution escalation prompts. |
| `CCM_PROXY` | unset | Optional explicit HTTP(S) proxy URL used in child-process `proxy` mode before standard proxy environment variables or the enabled Windows user proxy. |
| `CCM_MAX_MCP_TOOL_RESULT_BYTES` | 2 MiB | Serialized MCP tool-result limit for ordinary results. |
| `CCM_MAX_MCP_FILE_RESULT_BYTES` | 24 MiB | Serialized MCP result limit when returning an embedded file resource. |
| `CCM_MAX_VIEW_IMAGE_BYTES` | 1 MiB | Maximum encoded image size returned by `view_image`. Oversized images are automatically compressed on the Worker. |
| `CCM_MAX_SEND_FILE_BYTES` | 12 MiB | Legacy single-RPC Worker file-read threshold; larger `publish` transfers automatically use chunks instead of being rejected. |
| `CCM_MAX_RECEIVE_FILE_BYTES` | 512 MiB | Maximum raw file size accepted by `ccm-extra.import_chatgpt_file`. |
| Download link TTL | 72 hours (fixed) | Links expire from creation time; retries do not extend lifetime. |
| `CCM_FILE_TRANSFER_CACHE_BYTES` | 1 GiB | Maximum on-disk file body bytes in the Controller HTTPS download cache; oldest files are evicted first. |
| `CCM_WORKER_RECONNECT_MS` | 1000 ms | Worker reconnect delay. |

### Worker child-process CA configuration

Each machine uses one Git-ignored root `ccm.config.json`. Worker bootstrap variables
(`CCM_*`) reside in the `worker.env` object, and a machine-local absolute
`CURL_CA_BUNDLE` path may be provided in `worker.child_env`. The Worker supervisor
reads bootstrap variables at startup. The native executor re-reads
`worker.child_env` for every new pipe or PTY command. The CA override is
applied **before** Codex `shell_environment_policy`, so that policy may
exclude or override it. Invalid entries and absent CA files fail the command;
neither OAuth nor Controller credentials are injected into shell children.

### Single CCM configuration file

`ccm.config.json` in the repository root is the sole active CCM configuration
file. It is ignored by Git and can differ between 6v and noha.
`ccm.config.example.json` is the tracked template. Configuration version 1
includes `controller`, `worker`, `restart_allowlist`,
`worker_quarantine_errors`, and `codex.homes` (used by the conversation
reader, an array of absolute Home paths on that Worker; null selects CODEX_HOME or the user default). For multiple profiles, list each Home, for example the desktop Home and the separate CodexMobileUI Home. Changes apply to the next conversation request without a restart. General command authorization is stored separately in the
protected Controller Codex Starlark `.rules` file, not in the machine
configuration. Bootstrap secrets stay in private local configuration.

Restart permissions are checked for each restart request; worker-quarantine
errors are hot-reloaded with the last valid settings retained if a live
change is invalid. Invalid startup configuration fails closed.

### Worker child-process proxy/direct mode

Worker-launched commands have a local hot-switchable network mode. The mode is stored in ignored Worker state at `<install>/.state/child-proxy.json`, persists across Worker restarts, and is re-read for every newly spawned process. Existing shell or PTY sessions keep the environment they were started with.

- `proxy` is the default when the state file does not exist. CCM discovers the child proxy in this order: `CCM_PROXY`, standard uppercase/lowercase HTTP(S)/ALL proxy environment variables, then the enabled Windows user proxy. The discovered URL is injected into the common uppercase and lowercase proxy variables for the new child process.
- `direct` explicitly removes `CCM_PROXY`, `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `http_proxy`, `https_proxy`, and `all_proxy` from the new child environment. `NO_PROXY` / `no_proxy` may remain because they do not create a proxy route by themselves.

Manage the mode on a Worker without restarting it:

```powershell
node scripts/manage-child-proxy.mjs status
node scripts/manage-child-proxy.mjs proxy
node scripts/manage-child-proxy.mjs direct
```

`status` reports the current mode and, in `proxy` mode, the proxy URL that would currently be discovered. The state writer uses a same-directory temporary file plus rename, so normal mode changes are atomic. If the state file is manually corrupted, a running Worker keeps the last known-good mode and logs the invalid update until valid state is restored.

This switch applies only to commands spawned by the Worker, including normal pipe, PTY, sandboxed, trusted, and full-access execution paths. It does not change the WorkerHub connection, Controller/OAuth sidecar networking, Cloudflare ingress, or `receive_file`'s own HTTP(S) transfer proxy selection.

## Security notes

Both the MCP HTTP server and WorkerHub bind to loopback by default. v0.1 does not provide authentication or TLS for the WorkerHub. Do not expose it directly to an untrusted network.

The Controller routes execution but does not execute repository commands itself. Shell, PTY, sandbox, patch, and image filesystem operations happen inside the selected Remote Worker.

Generated native binaries, Cargo build output, dependency directories, runtime state, logs, and local environment files are excluded from Git.
