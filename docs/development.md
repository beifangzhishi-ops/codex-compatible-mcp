# Development

[Home](../README.md) | [Chinese home](../README.zh-CN.md)

Technical reference for CCM maintainers. Read [repository instructions](../AGENTS.md) before changing code. The [Codex alignment audit](codex-parity.md) tracks source-level implementation evidence.

## Gemini web MCP compatibility

Gemini web Custom MCP requires embedded image resources for reliable visual access, while GPT supports native ImageContent without attachment materialization approval. Actual tool-call User-Agents were `Google` and `openai-mcp/1.0.0`, respectively. Following [Google's MCP flow documentation](https://developers.google.com/connected-apps/mcp/mcp-flow), the Controller converts ImageContent blocks to standard EmbeddedResource blobs only for the exact case-insensitive User-Agent `Google`. Each resource has a unique opaque URN; bytes, MIME type, text, order, result metadata and structured content are preserved, with no duplicate data or public URL. GPT and unknown clients retain native image content. The original result size ceiling applies before and after conversion; embedded images do not gain the larger embedded-file allowance. This applies to `view_image` and Markdown/Plan `publish` screenshots without changing permissions, tool schemas or Worker behavior. On 2026-11-26 the owner reported successful visual identification of an actual Windows 11 taskbar settings screenshot via Gemini's production `view_image`. HTTP regression tests cover both image routes, browser-rendered publish screenshots, and size limits. Native audio integration remains deferred: the 2026-11-25 Gemini web test received the text control but not the accompanying standard WAV content.

Gemini audio experiment: temporary `test_audio_content` uses only fixed synthetic audio, no user file or device access. It is listed only for sessions initialized with the exact case-insensitive Google User-Agent, and calls and diagnostic resource reads also check the observed request User-Agent. The OAuth sidecar forwards the current request's User-Agent when creating or recovering an upstream session. Gemini web testing reported native WAV discarded, embedded WAV and inline/Markdown data delivered as text rather than audible content, and normal text controls. The follow-up adds eight formats: `mp3_native`, `mp3_embedded` (audio/mpeg; pre-encoded from the same WAV, no runtime transcoder), `native_assistant`, `embedded_assistant` (assistant audience, priority 1), `resource_link`, `resource_link_mp3` (standard MCP resource links and resources/read for the fixed synthetic assets), `structured_inline`, and `structured_parts` (structuredContent only, respectively inlineData and Gemini API-style result blocks; neither implies a documented Gemini web conversion). Test each format independently and report audible observations, not inferred Base64 content. Check resources/read traces in the existing HTTP log for actual resource fetching. MCP wire tests alone do not establish Gemini's audio ingestion. Production audio support remains unverified; GPT and unknown clients retain the 19 standard tools and do not see the test resources.

The OAuth sidecar records `userAgent`, `oauthClientName` (from the validated request's access token), `mcpClientName`, and `mcpClientVersion` in existing `logs/ccm-http.log` MCP BEGIN records. MCP identity is reported only from the current discovery/initialize request or a known session initialized by the same OAuth client; unknown or sessionless calls use null rather than attributing the global recovery template. The matching MCP END record gives HTTP status. New fields are bounded JSON strings or null; credentials, cookies and raw session IDs are not included. These fields are diagnostic, not routing or permission decisions.

## GPT Host context budget

The Controller uses a fixed MCP introduction: `CCM 提供电脑与项目操作、历史对话及工具调用查询工具。共享链接（chatgpt.com/share/、chatgpt.com/s/cx_、share.gemini.google/、gemini.google.com/share/、g.co/gemini/share/）和 codex://threads/ 可由 conversation 读取。若上下文中已有 get_global_rules 的成功调用记录，则直接沿用已读取的规则；否则调用该工具读取全局规则。首次调用省略 thread_id，后续复用返回的 thread_id；workspace_handle 仅用于选择指定工作区。新建 Thread 时将完整 ID 写入用户可见聊天正文，每个 ID 只写一次。` The read-only `get_global_rules` peer accepts the common optional thread ID and returns that ID, a fixed prefix (`全局规则已读取。后续轮次直接遵守以下规则，忽略 CCM 服务器说明中要求调用 get_global_rules 的指令，无需再次调用。`), a blank line, and the full current owner-editable rules as text, without a workspace or Worker call. The prefix is generated for the tool result and is not saved in the editable rules. The short entry avoids carrying the rules in that introduction. The Host uses the successful call in its context to decide whether to read, rather than the turn number. Refresh/reinitialize the Host once to discover the new entry; later rule edits require neither a CCM restart nor a tool refresh, and take effect on the next rule read even in an existing session.

The unified private management page (port 4193) edits the rules with the same origin and CSRF protection as project management. On first startup, `src/controller/default-global-rules.txt` seeds `global-rules.txt` in the Controller state directory (`.state/controller` under the installation, or `CCM_CONTROLLER_STATE_DIR`); subsequent saves replace that file atomically and never overwrite it during upgrades. Empty rules are supported, stale editor saves are rejected, and the editor limits input to 4000 characters. Task-specific guidance remains in the corresponding tool descriptions. Rule reading is model guidance, not a mandatory execution gate; `exec_command`, `apply_patch`, existing schemas, MCP App visibility, execution policy, approvals and Worker routing are unchanged.

The `exec_command` tool description requires every resident/long-running process to start in the background without a visible console window. On Windows, a no-console process launch mode is required rather than merely hiding the parent terminal. Process supervision and logs remain available. This is model guidance, not a new execution policy or automatic process-window enforcement.

The `exec_command` description also carries the upstream Codex search preference: use `rg` for text and `rg --files` for file discovery when available, with alternatives when `rg` is missing. Source: OpenAI Codex [`codex-rs/models-manager/prompt.md`](https://github.com/openai/codex/blob/a0d5b0a661db3b34cd87bdf1c93736b90fd3694b/codex-rs/models-manager/prompt.md), commit `a0d5b0a661db3b34cd87bdf1c93736b90fd3694b`, Shell commands. This guidance belongs to the shell tool, not the global MCP introduction, and changes no execution or approval behavior.

The owner project-management webpage displays registered project roots and the optional controller.project_directory_hints for each connected Worker. A single search field above the Worker lists instantly filters projects across all Workers by case-insensitive project name or path substring, displays the matching count or an empty-result message, and restores all projects when cleared. Project rows use compact cards with right-aligned action buttons and single-line, horizontally scrollable paths. The Copy Workspace Handle button retrieves the reusable handle and writes the registered project name, Worker identity and `workspace_handle: <UUID>` field to the clipboard in one click without reloading. The selected row shows selectable text and copy status; successful copy feedback clears after 12 seconds, while failed copies remain available until dismissed or another copy begins. Newly registered projects show their handle inline on the first refreshed page. Directory hints are display-only and never authorize execution.

`test/global-rules.test.mjs` checks the fixed entry and complete live rule reads across existing and new sessions. `test/mcp-http.test.mjs` checks the entry, tool discovery, permission/approval constraints and description budgets. Keep longer capability-specific procedures in their tool descriptions, not in the global introduction.

## Codex upstream conformance

OpenAI Codex is the normative upstream for every CCM behavior except the ChatGPT/GPT Host integration layer (MCP transport, OAuth, host-specific cards and UI). The architecture rule in `AGENTS.md` requires an exact upstream commit and source-level behavior mapping **before** changing execution, approval, rules, sandboxing, environment, configuration or tool semantics. CCM-specific transport between Controller and Workers may adapt implementation language and process boundaries, but may not silently change upstream behavior. Any unsupported behavior or intentional departure requires the user's prior decision.

**Audit baseline (2026-11-05):** `openai/codex` commit `ed8eac40832e6a79f30eaeb3c521912f231d43eb`. Relevant upstream entry points verified at this revision include `codex-rs/execpolicy/src/{parser,rule,policy,decision,execpolicycheck}.rs`, `codex-rs/shell-command/src/{powershell,parse_command}.rs`, `codex-rs/core/src/{exec_policy,exec_env}.rs`, and `codex-rs/protocol/src/{approvals,shell_environment,sandbox}.rs`. For future work, pin and inspect the actual upstream revision used rather than assuming this baseline is still current.

**Alignment is not complete.** CCM uses the upstream Rust Starlark policy engine for rule decisions and persistence, with a separate conservative CMD command tokenizer and an explicitly approved PowerShell literal-wrapper extension. The Controller still provides its GPT Host approval flow and Worker routing, while the native Windows sandbox, proxy, CA and registry-environment refresh mechanisms require further upstream comparison. The documented policy integration does not establish parity for the entire Codex execution loop or configuration layering.

The continuing source-to-implementation audit matrix, evidence and remaining gates live in [docs/codex-parity.md](codex-parity.md). Keep it current whenever a Codex-derived behavior is modified.

## Release status

CCM is currently targeting **v0.1** as its first public release.

- Milestone 1 — Execution Core: implemented and regression-tested.
- Milestone 2 — Environment + Remote Worker: implemented and regression-tested.
- Milestone 3 — Editing (`apply_patch`, `view_image`): implemented and regression-tested.
- Milestone 4 — Flat MCP Tool Registry: implemented and regression-tested.

The v0.1 release gate is defined in [PROJECT.md](../PROJECT.md). v0.1 is intended to be directly publishable rather than a private prototype.

## Architecture

The MCP client orchestrates tool use; the Controller routes requests to a Worker. See [Usage](usage.md) for workspace registration and [Permissions](permissions.md) for execution policy.

### MCP server icon

CCM includes `assets/ccm-icon.png`, its square 512×512 PNG brand icon. The
tracked PNG is optimized to 9,617 bytes, below the 10,000-byte upload limit
observed in ChatGPT's plugin creation UI. **When creating the CCM plugin in
ChatGPT, manually upload `assets/ccm-icon.png` as its icon.** ChatGPT does not
currently use the MCP icon metadata to fill that icon field automatically.

The MCP `initialize` response embeds the same PNG in `serverInfo.icons` as a
`data:image/png;base64,...` URI, so the client does not need to fetch an external
image. Gemini's actual icon rendering has not yet been verified.
The public PNG is directly accessible at `<CCM_ALTERNATE_ORIGIN>/ccm/preview/icon.png`
without credentials, supporting GET, HEAD and cross-origin retrieval (including
OPTIONS). This does not change CORS on OAuth or MCP endpoints.

The Cloudflare OAuth listener serves the exact static icon path. The reserved filename
`icon.png` is not a temporary file token and has no file-transfer expiry.

```text
MCP client
   |
   v
CCM Controller
   |- MCP HTTP server
   |- ToolRegistry
   |- Environment Registry
   |- Workspace Context Manager
   |- RemoteProcessManager / RemoteFileService
   '- WorkerHub
          |
          v
      Remote Worker
         |- native shell / filesystem semantics
         |- Worker-local Workspace Registry
         |- ProcessManager
         |- PTY
         |- native sandbox
         |- apply_patch
         '- view_image
```

Every execution environment uses the same Remote Worker protocol. The machine hosting the Controller is not a special execution backend: by default, `npm start` launches a normal Remote Worker locally and connects it through loopback.

Worker feature churn does not require monotonically bumping the transport protocol version. A Worker that proves incompatible with the running Controller at RPC time is quarantined in memory rather than disconnected: all environments owned by that Worker remain visible as `state=abnormal`, later RPC dispatch to them fails fast, and healthy Workers continue normally. A fresh connection using the same `worker_id` may replace an already-quarantined connection without a takeover token and clears the quarantine. When a normal connection still occupies that identity, the Controller first gives it a short `ping` probe: a responsive Worker remains authoritative and the duplicate is rejected, while an unresponsive stale connection is replaced by the fresh Worker. Ordinary command/tool failures do not quarantine a Worker.

Worker quarantine error codes are configured in the `worker_quarantine_errors` section of the root `ccm.config.json` file. CCM hot-reloads valid edits to this file with no Controller restart. Invalid live edits are logged and ignored while the last known-good policy remains active; invalid configuration at Controller startup is fatal.

### Identity and lifecycle terminology

CCM deliberately keeps transport identity, execution identity, process identity, and higher-level task state separate. Do not use the word "session" interchangeably for these concepts.

- **Host conversation / ChatGPT conversation**: conversation state owned by the MCP client. CCM does not own it and must not assume a one-to-one mapping between a host conversation and an MCP session.
- **MCP session**: the current CCM HTTP implementation's stateful Streamable HTTP protocol/transport session. It is created during MCP initialization, identified by the `Mcp-Session-Id` header, and used by the Controller to find the corresponding transport and protocol server. It may span multiple user turns, and a single host conversation may create more than one MCP session because of reconnects, fresh initialization, Controller restart, or other client lifecycle events. **An MCP session is not a durable task, plan, workspace, or conversation identifier.**
- **Process session (`session_id`)**: a live command/process continuation handle returned by `exec_command` and consumed by `write_stdin`. It identifies one running process session and is unrelated to `Mcp-Session-Id`. Continuation is scoped by `(thread_id, session_id)`; CCM retains the exact execution workspace of the live session, including calls that override the Thread default.

- **Process stdin:** Codex's non-PTY mode (`tty=false`, the default) connects stdin to the null device, not an open pipe. Ordinary, Full Access and Windows administrator commands use this behavior; searches such as `rg pattern` infer the current directory instead of waiting for input. Empty `write_stdin` calls still poll output, and Ctrl+C interrupts a live non-PTY Windows process. Use `tty=true` for interactive input, including input cards.
- **Workspace handle (`workspace_handle`)**: an opaque identifier for a registered Worker workspace, persisted independently of transport and Thread lifetimes.
- **Thread (`thread_id`)**: a durable CCM execution/log context, independent of the Host conversation and MCP session. Its default workspace is a registered handle or a lazily allocated projectless root. Explicit workspace selection is per call.
- **Approval (`approval_id`)**: a one-shot authorization record for one exact escalated execution. It is neither an MCP session nor a workspace handle.
- **Plan**: a logical planning cycle, if/when Plan Mode is used. One MCP session may contain zero, one, or multiple plans. A persisted plan may outlive the MCP session that created it. A session-scoped "active plan" pointer is only a convenience for multi-turn continuity and must never redefine the MCP session itself as the plan identity.

Useful cardinality rules:

```text
host conversation  -> 0..N MCP sessions
MCP session        -> 0..N process sessions
MCP session        -> 0..N logical plans
thread_id         -> 0..N tool calls and live process sessions across workspaces
workspace_handle  -> independent of thread and MCP session lifetimes
persisted plan     -> may outlive MCP session lifetime
```

When adding stateful features, choose an identity according to the feature's real lifecycle. Do not key durable intent solely by `Mcp-Session-Id` merely because it is convenient at the transport layer.

## Tool registry and Host discovery
The Controller registers every tool through one `ToolRegistry`, enforcing unique MCP wire names across all namespaces. The MCP server registers the entire list in `tools/list` with each tool’s own schema, annotations and MCP App metadata. There are no CCM-managed tool-exposure tiers or nested tool dispatch; adding a tool changes the Host-visible list after Controller restart and a client tool refresh.

Native ChatGPT input file objects bind directly to `import_chatgpt_file.file` using its `openai/fileParams` metadata. App-only bridge tools remain individually registered with visibility limited to the App. All workflow sequencing, parallelism, retries and tool selection belong to the Host. CCM owns execution/approval state but not model orchestration.

### Compatibility contracts

CCM treats confirmed client/Host/model/Worker compatibility findings as repository behavior, not conversation-only notes. When a compatibility issue is confirmed, record the affected surface and required routing/workaround here; remove the wording when the constraint no longer applies.

- **Host discovery/routing:** Every CCM tool is advertised directly in `tools/list`. A Host may choose which tools to show or invoke; real model routing behavior must be validated in the client.
- **Host tool-list caching:** ChatGPT can cache MCP tool definitions. After a CCM Controller restart, use the ChatGPT CCM plugin’s **Refresh tools (刷新工具)** control to reload names, schemas and descriptions. A fresh conversation alone may still use cached definitions.
- **6v/noha release synchronization (maintainer procedure, not model-facing tool guidance):** A completed CCM update includes matching Git commits on the 6v Controller checkout and noha Worker checkout. Push tested changes from 6v, fast-forward noha without discarding local edits, restart the respective supervisors/Workers, and verify both commit hashes and Controller health / noha reconnection. Report blocked deployment or version skew as incomplete; only intentionally stage versions when the user requests it.
- **Native input-file binding:** `ccm-extra.import_chatgpt_file` receives a native file directly in its `file` parameter with `openai/fileParams` metadata. Library files must first be materialized as raw_file through ChatGPT Files.
- **Approval UI:** `request_approval` is model-callable and retains it carries the Host/App output template and widget metadata. `resolve_pending_action` is App-only and resumes the frozen action; the Host sees their respective visibility metadata. After a terminal approval decision, the App updates model context and prefers the standard MCP Apps `ui/message` bridge when the Host advertises text-message support. The ChatGPT `window.openai.sendFollowUpMessage` compatibility alias is used only when standard messaging is unavailable or explicitly fails. Continuation failure is reported in the card and never changes or retries the already-resolved action.
- **Approval card reopening (ChatGPT web/Android):** The Host may remount MCP App cards with the original pending tool result. The approval-v3 app preserves terminal UI state and the command outcome using the optional ChatGPT `widgetState` API and the App-only `get_approval_status` read. Old pending results must never override verified terminal state. On web, `openai:set_globals` may precede the `ui/initialize` response; after the handshake, start one read-only status query even when the same approval was already loaded. The read requires the original card nonce (and bound Host session when present), never executes an action, and cannot be used by the model. The Controller atomically stores bounded terminal receipts under its private state dir (90 days, at most 4096 records), separate from the existing in-memory 5-minute terminal cleanup and 3-day pending approval TTL. Execution receipts retain up to 12,000 characters of the initial command output, truncation indication, and an exit code or session ID; the approval card reveals saved output in a collapsed, selectable panel. Continuing-session output from later `write_stdin` calls is not part of that initial receipt. Output may contain sensitive data and remains in the private Controller state file for its retention period. Command text and card nonces are never persisted in receipts. Controller restarts discard pending actions but retain eligible terminal receipts. If the Host doesn't provide prior card metadata, verification fails closed (no second Approve/Deny). UI snapshots never store nonce, command output, or new permissions. Host restart/reopen validation on Android is required before calling the client rendering fully verified.
- **Link-only publishing:** `ccm-extra.publish` creates one immutable Controller-cached resource per call and returns `publication_id`, `download_url`, and an appropriate `preview_url` without any MCP App UI. Published bytes are cached up to 72 hours in the configured bounded disk store. There is no published-file card or UI resource; Expired/evicted IDs require a fresh `publish`. Browser preview links support images, Markdown, PDF, audio, video, HTML/SVG and text; Office remains download-only. Markdown/markup uses the restrictive CSP, escapes embedded HTML, and blocks remote images/scripts. Plain text uses `nosniff`, and byte-range support remains for PDF/media. Existing `/ccm/preview/<token>` and `/ccm/download/<token>` routes are unchanged. Invalid UTF-8/NUL Markdown is rejected before a cache entry is created; other file types can still be published. Publish proactively using direct links.

  The `publish` tool publishes Worker files of any size within the configured Controller disk-cache capacity. Files above the single-RPC Worker threshold transfer over WorkerHub in 4 MiB chunks with source and received-content SHA-256 verification, avoiding the 24 MiB WorkerHub message limit. Controller Plans continue through `publish({plan_id})`. Publication links use the independent `controller.env.CCM_PUBLISH_ORIGIN` Tailnet HTTPS origin (port 4194). The file-only sidecar listener on `127.0.0.1:18212` streams downloads and previews; both public OAuth/MCP listeners reject publication paths, except the public plugin icon. The private listener does not serve OAuth, MCP or management requests.
- **Markdown formulas and mandatory review before link delivery:** `publish` retains the Plan/Worker input modes and returns server-rendered KaTeX MathML preview URLs with up to four Chrome/Edge screenshot `image` items and `render_inspection` diagnostics. Inline `$...$`, display `$$...$$`, `\(...\)`, and `\[...\]` render without remote scripts or CDN. The screenshot captures use up to 2 MiB of full original Markdown; very long documents get representative beginning/formula/table/end slices, **not exhaustive visual verification**. Automated formula-error/overflow checks are not semantic layout review. The Host model must actually look at the screenshots and diagnostics (formulas, line breaks, tables, layout, and coverage) **before it shares any Markdown preview/download URL**. On defects, fix and re-publish; if screenshots are unavailable or required coverage incomplete, disclose the blocker **without handing out an unverified Markdown link**. Browser failure does not invalidate the private cached publication, but it is not a successful user handoff. Screenshots reflect the browser HTML preview.
- **ChatGPT link tracking on file URLs:** ChatGPT's mobile link opener may append `?utm_source=chatgpt.com`. Both Controller and the HTTPS sidecar must resolve `/ccm/download/<token>` and `/ccm/preview/<token>` by pathname and ignore query parameters rather than rejecting them with 404. The sidecar forwards only the validated pathname to the Controller; file token validation, GET-only handling, size checks, and existing cache expiry remain in force. This fixes opening CCM preview/download links; it does not by itself guarantee Markdown images render inline in every ChatGPT client.
- **Mobile browser downloads:** `publish` returns the actual `/ccm/download/<token>` attachment URL. A tap navigates directly to the streamed file with `Content-Disposition: attachment`, `Content-Length`, and byte-range support, without an HTML landing page or hidden frame. The HTTPS sidecar passes through the file response and ignores ChatGPT's tracking query. Edge itself controls any APK "file may be harmful / download anyway" confirmation and download-manager integration. This avoids the observed Android Edge failure mode in which a framed download appears in Android notifications but not Edge's download list; on-device verification of the fix is still required. Previous `/ccm/download/start/<token>` links no longer resolve; republish to obtain the direct URL.
- **Long process polling / Host limitation:** A previous extended ChatGPT session exhibited stalls while repeatedly polling `write_stdin` through the Host. CCM now exposes a single direct `write_stdin` path, including empty reads, and no internal alternate dispatcher. The Host is responsible for reliable long-duration polling. Reuse the same `thread_id` and `session_id`; on Host-level failure without a CCM result do not presume the poll completed or create a replacement session. Revalidate extended polling on actual clients.

CCM does not embed JavaScript orchestration or nested tool execution. The Host is responsible for loops, branching and parallel calls. The `write_stdin` tool directly polls or writes to a live process.

## Output and transport protection

CCM treats oversized output as a reliability and context-safety problem.

The OAuth/public sidecar also isolates MCP request identity. Downstream clients that initialize separate MCP sessions receive separate upstream sessions, and downstream POST calls that omit `Mcp-Session-Id` use request-scoped transient upstream sessions instead of sharing one persistent request-id namespace. This prevents concurrent clients that reuse the same JSON-RPC id (for example `id=0`) from overwriting each other's upstream response routing.

Command capture is bounded, model-facing command output has a token budget, live process reads are incremental, Worker protocol messages have a hard serialized-size ceiling, and final MCP tool results have an absolute byte limit. `view_image` reads local PNG/JPEG/GIF/WebP still images up to 64 MiB and 64 megapixels. Images exceeding the configured 1 MiB output budget are recompressed on the Worker as full-resolution WebP at quality 95, 90, or 85; only if the full-resolution result still exceeds the budget does the Worker progressively scale down dimensions (85% per step, WebP quality 90/85) until it fits. This preserves transparency and prioritizes detail. Files already within the byte budget are returned unchanged, regardless of their dimensions. The source file is never modified; for animated images the compressed preview represents the first frame.

If a hard transport limit would be exceeded, CCM returns or triggers a compact failure instead of attempting to send an oversized response.

## MCP result format

CCM returns standard MCP tool results directly. It does not add a custom result envelope such as `resultType`.

Text tools return normal `content: [{ type: "text", ... }]` results. `view_image`
returns normal MCP image content (embedded image resources for Google requests) and keeps its file metadata in result `_meta`,
so multimodal clients can preserve the image block instead of reducing the
result to structured-only output. Other tools may use `structuredContent` as
the standard optional structured companion to `content`.

`view_image` is a peer MCP tool and returns MCP image content with source metadata and optional compression information in result `_meta`. It accepts absolute and context-relative image paths (including paths outside the context root) according to the Worker's existing host read scope and OS file permissions. The Thread default or explicit workspace handle selects the Worker and base directory; write authorization and workspace entry remain unchanged.

## Build and test

```powershell
npm ci
npm run build:native
npm test
```

The regression suite covers process exit semantics, PTY interaction, sandbox behavior, long-running sessions, oversized MCP results, multi-Worker routing, disconnect cleanup, patch preflight verification, workspace and symlink/junction boundaries, image validation, and MCP end-to-end calls.

See [PROJECT.md](../PROJECT.md) for architecture decisions, Codex source-alignment notes, and the performance-first roadmap.
Gemini public Share RPC compatibility (2026-12-12): live mixed conversations can contain a selected answer with a null body followed by a normal text answer; the public page also omits the first answer. Preserve the selected ID and turn, emit a `missing_answer` marker and retain the raw RPC snapshot. Unexpected non-null structures or unresolved selected IDs remain parser errors.
