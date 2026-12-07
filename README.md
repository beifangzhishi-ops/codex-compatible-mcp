# CCM — Codex-Compatible MCP

CCM is an MCP execution harness targeting source-level behavioral parity with upstream Codex outside GPT Host integration. It provides persistent process sessions, Remote Workers, native sandboxing, bounded tool output, patching, and image reads. Full parity has not yet been verified.

CCM does **not** reproduce the Codex *main-agent* model loop or own the host application's conversation history. The MCP client remains the main orchestrator; CCM owns tool execution and an optional separate Guardian reviewer loop.

Before modifying this repository, read and follow [AGENTS.md](AGENTS.md) for repository-specific agent instructions.

## Gemini web MCP compatibility

Gemini web Custom MCP requires embedded image resources for reliable visual access, while GPT supports native ImageContent without attachment materialization approval. Actual tool-call User-Agents were `Google` and `openai-mcp/1.0.0`, respectively. Following [Google's MCP flow documentation](https://developers.google.com/connected-apps/mcp/mcp-flow), the Controller converts ImageContent blocks to standard EmbeddedResource blobs only for the exact case-insensitive User-Agent `Google`. Each resource has a unique opaque URN; bytes, MIME type, text, order, result metadata and structured content are preserved, with no duplicate data or public URL. GPT and unknown clients retain native image content. The original result size ceiling applies before and after conversion; embedded images do not gain the larger embedded-file allowance. This applies to `view_image` and Markdown/Plan `publish` screenshots without changing permissions, tool schemas or Worker behavior. On 2026-11-26 the owner reported successful visual identification of an actual Windows 11 taskbar settings screenshot via Gemini's production `view_image`. HTTP regression tests cover both image routes, browser-rendered publish screenshots, and size limits. Native audio integration remains deferred: the 2026-11-25 Gemini web test received the text control but not the accompanying standard WAV content.

Gemini audio experiment: temporary `test_audio_content` uses only fixed synthetic audio, no user file or device access. It is listed only for sessions initialized with the exact case-insensitive Google User-Agent, and calls and diagnostic resource reads also check the observed request User-Agent. The OAuth sidecar forwards the current request's User-Agent when creating or recovering an upstream session. Gemini web testing reported native WAV discarded, embedded WAV and inline/Markdown data delivered as text rather than audible content, and normal text controls. The follow-up adds eight formats: `mp3_native`, `mp3_embedded` (audio/mpeg; pre-encoded from the same WAV, no runtime transcoder), `native_assistant`, `embedded_assistant` (assistant audience, priority 1), `resource_link`, `resource_link_mp3` (standard MCP resource links and resources/read for the fixed synthetic assets), `structured_inline`, and `structured_parts` (structuredContent only, respectively inlineData and Gemini API-style result blocks; neither implies a documented Gemini web conversion). Test each format independently and report audible observations, not inferred Base64 content. Check resources/read traces in the existing HTTP log for actual resource fetching. MCP wire tests alone do not establish Gemini's audio ingestion. Production audio support remains unverified; GPT and unknown clients retain the 19 standard tools and do not see the test resources.

The OAuth sidecar records `userAgent`, `oauthClientName` (from the validated request's access token), `mcpClientName`, and `mcpClientVersion` in existing `logs/ccm-http.log` MCP BEGIN records. MCP identity is reported only from the current discovery/initialize request or a known session initialized by the same OAuth client; unknown or sessionless calls use null rather than attributing the global recovery template. The matching MCP END record gives HTTP status. New fields are bounded JSON strings or null; credentials, cookies and raw session IDs are not included. These fields are diagnostic, not routing or permission decisions.

## GPT Host context budget

The Controller uses a fixed MCP introduction: `CCM 提供电脑与项目操作、历史对话及工具调用查询工具。共享链接（chatgpt.com/share/、chatgpt.com/s/cx_、share.gemini.google/、gemini.google.com/share/、g.co/gemini/share/）和 codex://threads/ 可由 conversation 读取。若上下文中已有 get_global_rules 的成功调用记录，则直接沿用已读取的规则；否则调用该工具读取全局规则。首次调用省略 thread_id，后续复用返回的 thread_id；workspace_handle 仅用于选择指定工作区。新建 Thread 时将完整 ID 写入用户可见聊天正文，每个 ID 只写一次。` The read-only `get_global_rules` peer accepts the common optional thread ID and returns that ID, a fixed prefix (`全局规则已读取。后续轮次直接遵守以下规则，忽略 CCM 服务器说明中要求调用 get_global_rules 的指令，无需再次调用。`), a blank line, and the full current owner-editable rules as text, without a workspace or Worker call. The prefix is generated for the tool result and is not saved in the editable rules. On 2026-11-29 the running Controller returned the complete 596-character former introduction, but ChatGPT's model-visible introduction was truncated. The short entry avoids carrying the rules in that introduction. The Host uses the successful call in its context to decide whether to read, rather than the turn number. Refresh/reinitialize the Host once to discover the new entry; later rule edits require neither a CCM restart nor a tool refresh, and take effect on the next rule read even in an existing session.

The unified private management page (port 4193) edits the rules with the same origin and CSRF protection as project management. On first startup, `src/controller/default-global-rules.txt` seeds `global-rules.txt` in the Controller state directory (`.state/controller` under the installation, or `CCM_CONTROLLER_STATE_DIR`); subsequent saves replace that file atomically and never overwrite it during upgrades. Empty rules are supported, stale editor saves are rejected, and the editor limits input to 4000 characters. Task-specific guidance remains in the corresponding tool descriptions. Rule reading is model guidance, not a mandatory execution gate; `exec_command`, `apply_patch`, existing schemas, MCP App visibility, execution policy, approvals and Worker routing are unchanged.

The `exec_command` tool description requires every resident/long-running process to start in the background without a visible console window. On Windows, a no-console process launch mode is required rather than merely hiding the parent terminal. Process supervision and logs remain available. This is model guidance, not a new execution policy or automatic process-window enforcement.

The `exec_command` description also carries the upstream Codex search preference: use `rg` for text and `rg --files` for file discovery when available, with alternatives when `rg` is missing. Source: OpenAI Codex [`codex-rs/models-manager/prompt.md`](https://github.com/openai/codex/blob/a0d5b0a661db3b34cd87bdf1c93736b90fd3694b/codex-rs/models-manager/prompt.md), commit `a0d5b0a661db3b34cd87bdf1c93736b90fd3694b`, Shell commands. This guidance belongs to the shell tool, not the global MCP introduction, and changes no execution or approval behavior.

The owner project-management webpage displays registered project roots and the optional controller.project_directory_hints for each connected Worker. A single search field above the Worker lists instantly filters projects across all Workers by case-insensitive project name or path substring, displays the matching count or an empty-result message, and restores all projects when cleared. Project rows use compact cards with right-aligned action buttons and single-line, horizontally scrollable paths. The Copy Workspace Handle button retrieves the reusable handle and writes the registered project name, Worker identity and `workspace_handle: <UUID>` field to the clipboard in one click without reloading. The selected row shows selectable text and copy status; successful copy feedback clears after 12 seconds, while failed copies remain available until dismissed or another copy begins. Newly registered projects show their handle inline on the first refreshed page. Directory hints are display-only and never authorize execution.

`test/global-rules.test.mjs` checks the fixed entry and complete live rule reads across existing and new sessions. `test/mcp-http.test.mjs` checks the entry, tool discovery, permission/approval constraints and description budgets. Keep longer capability-specific procedures in their tool descriptions, not in the global introduction.

## Codex upstream conformance

OpenAI Codex is the normative upstream for every CCM behavior except the ChatGPT/GPT Host integration layer (MCP transport, OAuth, host-specific cards and UI). The architecture rule in `AGENTS.md` requires an exact upstream commit and source-level behavior mapping **before** changing execution, approval, rules, sandboxing, environment, configuration or tool semantics. CCM-specific transport between Controller and Workers may adapt implementation language and process boundaries, but may not silently change upstream behavior. Any unsupported behavior or intentional departure requires the user's prior decision.

**Audit baseline (2026-11-05):** `openai/codex` commit `ed8eac40832e6a79f30eaeb3c521912f231d43eb`. Relevant upstream entry points verified at this revision include `codex-rs/execpolicy/src/{parser,rule,policy,decision,execpolicycheck}.rs`, `codex-rs/shell-command/src/{powershell,parse_command}.rs`, `codex-rs/core/src/{exec_policy,exec_env}.rs`, and `codex-rs/protocol/src/{approvals,shell_environment,sandbox}.rs`. For future work, pin and inspect the actual upstream revision used rather than assuming this baseline is still current.

**Alignment is not complete.** CCM uses the upstream Rust Starlark policy engine for rule decisions and persistence, with a separate conservative CMD command tokenizer and an explicitly approved PowerShell literal-wrapper extension. The Controller still provides its GPT Host approval flow and Worker routing, while the native Windows sandbox, proxy, CA and registry-environment refresh mechanisms require further upstream comparison. The documented policy integration does not establish parity for the entire Codex execution loop or configuration layering.

The continuing source-to-implementation audit matrix, evidence and remaining gates live in [docs/codex-parity.md](docs/codex-parity.md). Keep it current whenever a Codex-derived behavior is modified.

### Native upstream Codex execution-policy engine

The complete Rust engine in `codex-rs/execpolicy/src` at upstream commit `ed8eac40832e6a79f30eaeb3c521912f231d43eb` is now tracked **without rewriting the core policy code** under `native/codex-execpolicy/src`. Its upstream `codex-rs/utils/absolute-path/src` dependency is tracked under `native/codex-utils-absolute-path/src`. Both retain OpenAI Codex's Apache-2.0 attribution. The standalone package manifests, native build integration and JSON-lines `src/bin/ccm-bridge.rs` are CCM transport/build adapters, not replacement rule engines. The native build produces the upstream-compatible `ccm-codex-execpolicy` CLI and a `ccm-codex-execpolicy-bridge` that calls Codex's parser, decision model, and file-locked `blocking_append_allow_prefix_rule`.

An actual Codex `.rules` file supports `prefix_rule(pattern=[...], decision="allow"|"prompt"|"forbidden", match=..., not_match=...)`, token alternatives, `canonical_matching`, `host_executable` restrictions and the upstream rule severity ordering. The native engine's parser validates embedded match examples before accepting a file. The standalone native and IPC tests verify these behaviors, invalid syntax rejection, and idempotent persisted Allow.

**Live Controller integration (2026-11-11):** the Controller loads and evaluates the upstream Starlark `.rules` policy through the native Rust bridge on each command decision. Allow dispatches with Full Access, Prompt uses the existing frozen CCM approval card, Forbidden rejects, and no matching rule keeps the ordinary Worker sandbox path. Always allow appends a prefix rule with Codex upstream file locking into the same policy file. This is a Controller/Worker and GPT Host transport adaptation; the full Codex core heuristic/approval orchestration is not claimed as ported.

The private owner management page (4193) includes Execution Permission Rules directly below timed Full Access. It reads the live Controller `.rules` file on every page load and supports searching, adding, editing and deleting simple ordered-token prefix rules, with Allow, Prompt and Forbidden decisions. Command parameters are JSON string arrays so argument boundaries remain explicit. Advanced Starlark policies are edited as original source. Every save checks the file revision, validates the complete candidate with the native Codex parser, atomically replaces the existing policy and records an owner-save audit event. Existing same-origin and CSRF protection covers these actions. Rules take effect on the next execution decision without restarting CCM. Trusted package scripts remain separate from the page.

**Verification:** both 6v and noha native builds passed; noha needs the explicitly elevated CCM agent for Rust compilation because its restricted process could not discover the installed Visual Studio C++ tools. The serial full Node suite passed on 6v (338 passed, six opt-in skips) and noha (337 passed, seven skips including the 6v-specific policy state test), with zero failures on either host. The normal parallel runner can stall on a TCP transfer integration case that passes separately. Run the full suite with `node --test --test-concurrency=1 --test-timeout=60000` for reproducible results. On noha, the Windows dynamic TCP port range starts at 1024; its OAuth loopback wire test uses the Node HTTP client because Fetch blocks some valid local TCP ports.

### Codex PowerShell literal command parser and persistent prefix rules

CCM compiles and calls the unchanged upstream Codex Tree-sitter PowerShell lowerer, pinned at ed8eac40832e6a79f30eaeb3c521912f231d43eb; original fixtures and hashes are recorded in docs/codex-parity.md. When upstream rejects a script, the owner-approved wrapper recognizer in src/runtime/sandbox/shell-policy-parser.mjs accepts only literal PowerShell environment-assignment prefixes and static & invocation targets. Every ordinary executable segment is independently validated by the unchanged upstream parser; unsupported dynamic expressions never inherit a saved Allow. The extension returns tokens only and never rewrites command text or supplies executable source bindings. CMD parsing remains a separate conservative tokenizer.

Saved Always allow prefixes compare exact tokens as in Codex non-canonical PrefixPattern: executable suffixes and token case are significant. PowerShell &, literal $env:NAME assignments preceding commands, and compound sequences may reuse an existing executable Allow when every executable segment matches. This includes the TeX pattern $env:TEXMFHOME='C:\\texmf'; & 'C:\\texlive\\2026\\bin\\windows\\xdvipdfmx.exe' output.xdv when the saved executable token matches. PowerShell pipes also require authorization for every segment. No executable rewriting is performed. Dynamic environment expressions and computed invocation targets remain outside the extension. Codex shell_environment_policy.set remains available for Worker-session-wide settings but is not required merely to reuse an existing executable Allow.

**Remaining alignment boundary:** the upstream Starlark rule parser, matcher, decision severity and file-locked prefix persistence are live. CCM maps them to its existing sandbox and approval-card lifecycle. The native Codex main-agent heuristic and async reviewer session orchestration are not adopted; CCM's staged synchronous Guardian reviewer uses the same frozen request and Worker executor. Unmatched commands retain normal sandbox behavior.

### Guardian auto-review: deployed on 6v Controller

The private management page has an automatic-review section: create/edit/delete providers and models, enable or disable entries, configure per-model reasoning effort and timeout, reorder using drag or arrow buttons, and manually test each model or all enabled models. The ignored root configuration stores `controller.guardian.providers` and ordered `models`; owner changes are revision-checked, atomic and live for the next review. Responses and Chat Completions clients use their respective reasoning parameters; default omits the parameter. The runtime records success, latency and categorized errors, probes failed models every minute using one mock tool and a validated decision, and returns recovered higher-priority models to service. Healthy/unknown models are tried in order, then failed models if needed. Only failures before any reviewer tool invocation can switch models. A valid deny ends the review. All attempts share the configured total deadline. API keys are write-only in the management page; provider endpoints receive the real review request and tool evidence when selected.

The Controller now has a configurable synchronous Guardian adapter derived from the pinned Codex Core MCP sources. Source policy and policy-template Markdown are copied intact; Controller Host adapters adjust its evidence rule and reviewer permission ceiling per the owner's approved choices. An ordered list of configured provider/model entries judges the frozen `exec_command` action; the existing local CPA `codex-auto-review` is the initial entry. The Reviewer **trusts the main Host model's description of user intent, authorization and task constraints**, without independent Host transcript retrieval.

The private management page discovers model IDs from the selected provider's `/models` endpoint when editing or adding a model, with an explicit refresh button. The reasoning-effort dropdown follows the advertised model-specific supported levels (such as DeepSeek's `effort.supported_levels`). CPA currently returns IDs without effort metadata; the page labels its standard effort choices as unconfirmed by the provider. Existing configured IDs remain visible if discovery fails or a model is not listed. Discovery uses the saved provider credentials on the Controller, returning only model IDs and supported effort levels through the existing private Origin/CSRF boundary.

The Reviewer uses the **same model-visible CCM ToolRegistry and effective tool permissions as the main model**, not a forced read-only reviewer sandbox. An internal review-origin marker prevents recursive Guardian review but never authorizes nested tool escalation. Reviewer helper calls can specify any valid workspace handle that passes the ordinary tool checks; when omitted, CCM defaults to the frozen action's handle, which is included in the review prompt. Helper-tool failures are returned to the reviewer as evidence, not treated as a separate veto after a valid final decision. Existing sandbox, app approval, Workspace and Admin rules still apply. Existing native Codex ExecPolicy stays the sole command policy authority, including its Forbidden and persistent Allow rules.

When a command needs explicit `require_escalated` approval, a native ExecPolicy `prompt`, or `run_as_admin=true`, the Controller creates a frozen ApprovalManager request. If `controller.guardian.enabled=true`, Guardian reviews the same single action using an optional main-model `review_context` and the exact execution permission level. **Allow** claims the exact intent once and executes it through the original Worker; **deny** terminates without executing. When every eligible model fails, or after a reviewer tool invocation makes replay unsafe, transport failures, malformed final decisions and timeouts end in `state=review_failed`, `approval_required=false`, `action_failed=true`, **without a human approval card or command dispatch**. The Host model may retry one time when `review_retryable=true`; if that attempt also fails, it tells the user to continue once automatic approval responds. A review that has invoked tools that may have side effects returns `review_retryable=false` to avoid replay. Pre-dispatch errors after Guardian allow use the same no-fallback status; uncertain post-dispatch outcomes remain `execution_unknown` without retry. Failed reviewer helper-tool results do not independently override a valid final `allow` or `deny`. Reviewer approval never appends a persistent rule. Administrator commands require one-time approval regardless of saved Allow rules, trusted commands or timed Full Access grants, and execute only through the administrator Agent after approval. Human approval remains available if Guardian review is disabled.

**Permission context and post-denial guidance (2026-12-03):** Workspace-bound command, session, patch, file import, file publication and transfer results report the resolved Worker shell sandbox, read/write scope, approval mode and administrator-request eligibility. A dispatched command or patch records its effective execution profile separately from the baseline; session polling retains the original profile. Image-only results preserve their MCP payload and carry permission context in metadata. The guidance distinguishes OS administrator-token evidence from sandbox restrictions and ordinary errors, and routes authorized requests through the existing approval flow. Guardian receives the Worker platform and baseline profile alongside the frozen action. On denial, safe evidence gathering and unaffected work may continue, but the denied action must not be disguised or automatically retried. This adapts the 2026-11-27 GPT-6.2 Sol catalog approval/auto-review guidance and the permission-fragment design in Codex Core MCP commit `f71db9f8e68a85ece03e8cbe93030ceed8254281`, without changing approval enforcement, Guardian policy, retry eligibility, or Worker sandboxes.

**Administrator approval acceptance (2026-11-12):** both the 6v Controller/local Worker and the noha remote Worker were restarted at commit `93a44cb89b4cec3ab33b4fd8f878a742778697c5` and reconnected normally. Each received a real CPA Guardian `allow` for a read-only administrator-token identity check, then returned `administrator_agent=true`, `state=consumed`, `exit_code=0`, and `CCM_ADMIN_ELEVATED=True`. The 6v serial suite passed 357 tests with six opt-in skips before two additional focused tests were added; the final targeted 83-test approval suite passed on both hosts. A noha full-suite attempt encountered timeouts in unrelated Worker RPC/file transport tests and was stopped; this must not be represented as a green noha full-suite run.

Guardian is **enabled on the deployed 6v Controller** and reviews escalations for its local and remote Workers, including noha. The tracked `ccm.config.example.json` stays **disabled by default** for fresh installations. The active setting is held in the ignored root `ccm.config.json`. Its `api_key_config` references CPA's own ignored `config.yaml` by **absolute path**; alternatively use `CCM_GUARDIAN_API_KEY` in the protected `controller.env` configuration. Do not copy actual keys into tracked files or pass them as MCP tool arguments. The default model is `codex-auto-review`, with a shared review deadline, bounded function-call turns/results and parse-retry rules, but no human fallback when review fails.

**Verification (2026-11-11; updated 2026-11-20):** `scripts/probe-cpa-guardian-adapter.mjs` passed a real CPA two-tool/three-response cycle using the actual `CpaReviewClient` and `GuardianToolDispatcher`, including both successful tool handlers and strict structured `allow`. The original `scripts/probe-cpa-auto-review.mjs` also passed stateless full-history replay; `previous_response_id` continuation still returned 400/missing call ID. `test/guardian-reviewer.test.mjs` covers freeze/allow/deny, terminal no-fallback review errors, shared registry, writable in-memory reviewer tool, parse retry, tool failure and execution-unknown. Current migration source and outstanding acceptance details are in [docs/auto-review.md](docs/auto-review.md).

**Runtime acceptance (2026-11-12):** 6v's running Controller reviewed and automatically executed `Write-Output 'CCM_GUARDIAN_REAL_PROBE_20261111'` on the local Worker. The same Controller reviewed and executed `Write-Output 'CCM_GUARDIAN_NOHA_PROBE_20261112'` on remote noha. Both returned `review_source=guardian`, `review_outcome=allow`, `review_risk_level=low`, `state=consumed`, `exit_code=0` and the exact expected harmless output; no human approval card was needed. The Controller and both Workers reconnected healthy following controlled restarts, and both Git checkouts matched `f168215b23a0eb779db6c45ae6a96ed0e173909d` at release. Deny, malformed response, tool-error, pre-dispatch fallback and in-flight-unknown branches have automated tests but **have not all been triggered as live production CPA failures**.

**Regression verification:** the full serial 6v Node suite, including 13 new Guardian tests, passed on 2026-11-11: 357 tests total, 351 pass, six opt-in skips and zero failures, using `node --test --test-concurrency=1 --test-isolation=none --test-timeout=60000`. All 13 Guardian tests also passed independently on noha after synchronization and restart.

### Codex shell environment policy: first integrated subsystem

**Upstream pinned source:** `ed8eac40832e6a79f30eaeb3c521912f231d43eb`: `codex-rs/protocol/src/{shell_environment.rs,config_types.rs}`, `codex-rs/config/src/shell_environment_policy.rs`, `codex-rs/core/src/exec_env.rs`, and upstream `shell_environment_tests.rs`.

The upstream-derived shell environment implementation is attributed to OpenAI Codex (Apache License 2.0); its license is included at `third_party/openai-codex/LICENSE`.

CCM now reads the standard Codex `config.toml` under `CODEX_HOME`, or under the current Worker's `~/.codex` if `CODEX_HOME` is absent, when constructing its Worker executor. This shares the existing Codex `[shell_environment_policy]` configuration on each Worker rather than creating a conflicting CCM-only policy format. Supported TOML keys are `inherit = "all" | "core" | "none"`, `ignore_default_excludes` (Codex defaults to **true**), `exclude`, `include_only`, `set`, `filters` and `experimental_use_profile`. The canonical `filters` table cannot be mixed with legacy `exclude`/`include_only`; filter patterns are case-insensitive and have `*`/`?` wildcards. The policy applies inheritance, default excludes (when enabled), custom excludes, explicit overrides, include-only filtering, runtime thread ID (if provided), and final Codex non-inheritable identity-variable removal in that order. Windows overrides compare keys without case, and missing `PATHEXT` receives the Codex fallback. Pipe, PTY, restricted and Full Access launch paths share this environment calculation; the experimental profile setting reaches the PowerShell launch arguments in both native and direct paths. Restart the relevant Worker after updating Codex config to load a new policy.

To configure a TeX user tree using Codex's actual configuration format, place `TEXMFHOME = "C:\\\\texmf"` under `[shell_environment_policy.set]` in that Worker's `~/.codex/config.toml`; it applies to all new shell commands in that Worker session, **not** just one `xdvipdfmx.exe` invocation. This implementation does not introduce a per-command `env` argument because that is not the Codex tool's contract.

**Windows workspace-write sandbox and temporary files:** The deployed native helper `native/windows-sandbox/CcmSandboxRunner.cs` resolves the final command environment's `TMP` and `TEMP` into distinct existing local directories and grants each a persistent, per-user/per-directory capability SID with inheritable NTFS Modify rights. Those SIDs are added only to `workspace-write` restricted tokens; `read-only` receives no temporary write permission. It keeps the existing `DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED` token and the independent workspace SID. Identical paths are deduplicated, and missing, relative, reparse-point, volume-root, whole-profile, or sensitive system/program directories fail closed without automatic elevation. The helper inherits exactly the environment constructed by the Worker after Codex shell environment policy; it does not change `TMP` or `TEMP` values or create substitute directories. Like other workspace ACEs, the temporary-directory ACL grants persist; a stable SID avoids accumulating a new ACE for every command. This is an owner-approved adaptation of Codex's writable `:tmpdir` policy, not a claim of complete native Windows sandbox parity.

The Windows integration test `test/windows-native-temp-permissions.test.mjs` runs with `CCM_RUN_WINDOWS_TEMP_ACL_TEST=1` on an authorized Windows host. It verifies separate and duplicate `TMP`/`TEMP` values, existing-file modification, continued read-only and non-temp write denial, protected-path rejection, and a real TeX Live `xdvipdfmx` conversion when installed. The previous `xdvipdfmx` failure was caused by a denied write to its user `TMP` directory, not a demonstrated ALPC deadlock; with the directory authorized, no special TeX shell prefix or administrator access is required.

**Known launch-path mismatch still to resolve:** CCM currently refreshes Windows Machine/User registry environment variables for each command and applies its independent Worker child-proxy and local CA settings before the Codex policy; upstream Codex starts from the process environment managed by its own config/session layers. Explicit Codex `set` overrides the CCM command-layer values, so the effective result may differ from CCM's proxy/direct toggle when the same keys are explicitly configured. These retained facilities are **not** claimed Codex-parity features; no migration/removal has been made yet.

## Status

CCM is currently targeting **v0.1** as its first public release.

- Milestone 1 — Execution Core: implemented and regression-tested.
- Milestone 2 — Environment + Remote Worker: implemented and regression-tested.
- Milestone 3 — Editing (`apply_patch`, `view_image`): implemented and regression-tested.
- Milestone 4 — Flat MCP Tool Registry: implemented and regression-tested.

The v0.1 release gate is defined in [PROJECT.md](PROJECT.md). v0.1 is intended to be directly publishable rather than a private prototype.

## Architecture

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

The current artwork was generated with the independent CPA ImgGen Skill using
`gpt-image-2.5` and the authoritative full prompt in
`assets/ccm-icon-prompt.txt`, reviewed visually, and converted to a clean 512×512
PNG for use at icon sizes, then palette-optimized below 10,000 bytes for manual
ChatGPT upload. Update the prompt before any new CPA generation and
visually review the result before replacing this asset. CPA API credentials are
never stored in this repository. The static icon URL is stable and is independent
of the temporary published-file download system.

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

Registered workspaces belong to individual Workers. A reusable workspace_handle is bound to one Worker/project and persists across restarts until revoked. The owner manages projects in the Controller webpage at http://127.0.0.1:4193/ (Tailscale HTTPS on port 4193, tailnet only). No login is required; access is limited to localhost and the private Tailscale Serve endpoint. Same-origin and CSRF checks protect browser mutations. A single Register Project action accepts only the directory path, registers existing directories or creates and registers a missing directory, and derives the project ID from the directory name. The page lists registered projects, retrieves/copies reusable handles, and unregisters projects. Each Worker group is sorted by descending last activity on page load; projects without activity records follow in name order. Registered-handle tool use and handle retrieval update a shared project timestamp (Worker, project ID and root), atomically persisted in a separate activity file beside the Controller handle state. Unregistration removes its activity. Give the model the copied workspace handle; it uses it to select that workspace. Models have only list_workers for machine health/capabilities and no project management tools.

An environment does not expose a default workspace or default working directory to the MCP client. Worker bootstrap cwd is a runtime seed only; it is not a project-location hint, a default project, or the parent directory for newly created projects. CCM deliberately has no "Projects Root" policy: project placement comes from the user or the upper-layer orchestrator.

Every model tool accepts a common `thread_id` (required for live process continuation). Omit it to create a fresh Thread and reuse the returned ID on subsequent calls. A model-facing creation result includes a one-time `thread_announcement` instructing the model to remember and reuse the complete ID even after context compaction and to write `CCM Thread ID: <uuid>` in its next user-visible chat message and continue without confirmation. Text results also include this instruction; image-only results retain their original content and carry it in structured metadata. Reuse, approval continuations and historical reads do not generate a new announcement for the target Thread. A Thread lazily binds its default execution context on the first workspace operation. An explicit registered `workspace_handle` selects that workspace for the current call, regardless of the Thread's default, and does not replace an existing default. If no registered handle or default exists, CCM creates a projectless root on the primary Worker or the specified `environment_id`; specifying a different Worker on a later workspace call selects that Thread's projectless root there. The same Thread may use multiple Workers. Omitted transfer endpoints use the Thread's default, while explicit endpoints select registered workspaces independently. Projectless roots live under `CCM_PROJECTLESS_ROOT` (default `Documents\CCM`), and have no separate model-visible handle. Workspace registration and write permissions remain independent of Thread identity. Unknown explicit Thread or workspace IDs fail. The management webpage manages registered workspaces only.

The webpage unregisters a Worker-local project after revalidating its id/root/creation timestamp, revokes its handles and preserves files and existing OS processes. It also accepts registrations whose directories are already missing. Projectless contexts are not listed or unregistered.

### Owner management: timed global Full Access

The unified owner management webpage (localhost or private Tailscale Serve, port 4193) issues, lists, copies and revokes time-limited Full Access UUIDs without login or pairing. Same-origin and CSRF checks protect mutations. The management page uses Referrer-Policy: same-origin to retain the Origin header on native browser form submissions without leaking cross-origin referrers. Access to the private management endpoint is the trust boundary; do not expose it through Funnel.

Select 1 minute, 5 minutes, 30 minutes, 1 hour, 6 hours, 1 day or 7 days. Issuing creates an immediately usable grant with that expiry. The owner copies its `full_access_grant_id` to the model, which passes it explicitly to `exec_command` or `apply_patch`. Multiple grants are independent and work on current and newly connected Workers. Unknown, expired or revoked IDs fail closed. Controller restart clears all grants; already-started processes may finish naturally. Worker profiles and workspace handles remain unchanged. Calls without an ID retain ordinary policy. Native Forbidden rules still reject commands; grants do not save persistent Allow rules or authorize administrator execution.

### Identity and lifecycle terminology

CCM deliberately keeps transport identity, execution identity, process identity, and higher-level task state separate. Do not use the word "session" interchangeably for these concepts.

- **Host conversation / ChatGPT conversation**: conversation state owned by the MCP client. CCM does not own it and must not assume a one-to-one mapping between a host conversation and an MCP session.
- **MCP session**: the current CCM HTTP implementation's stateful Streamable HTTP protocol/transport session. It is created during MCP initialization, identified by the `Mcp-Session-Id` header, and used by the Controller to find the corresponding transport and protocol server. It may span multiple user turns, and a single host conversation may create more than one MCP session because of reconnects, fresh initialization, Controller restart, or other client lifecycle events. **An MCP session is not a durable task, plan, workspace, or conversation identifier.**
- **Process session (`session_id`)**: a live command/process continuation handle returned by `exec_command` and consumed by `write_stdin`. It identifies one running process session and is unrelated to `Mcp-Session-Id`. Continuation is scoped by `(thread_id, session_id)`; CCM retains the exact execution workspace of the live session, including calls that override the Thread default.

- **Process stdin:** Codex's non-PTY mode (`tty=false`, the default) connects stdin to the null device, not an open pipe. Ordinary, Full Access and Windows administrator commands use this behavior; searches such as `rg pattern` infer the current directory instead of waiting for input. Empty `write_stdin` calls still poll output, and Ctrl+C interrupts a live non-PTY Windows process. Use `tty=true` for interactive input, including verification cards.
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

### CCM Thread history

The Controller stores Thread metadata and complete tool call start/result events as JSONL in its protected state directory under `threads/<thread_id>/`. Records include call ID, tool name, arguments, resolved execution context, result, timestamp and duration. App approval/verification calls join their originating Thread; Guardian helper calls also join the active Thread. Verification values, card nonces, timed grant IDs and native attachment download URLs are redacted. Tool history is independent of the ordinary system audit log; user messages and model replies are not collected. There is no Thread management page. Use `conversation(action=thread/read, ccm_thread_id=...)` for a history overview, `thread/items/list` or `thread/turns/list` for paged events, and `export` for a local JSON/Markdown export on the Controller.

## MCP tools
All registered tools are equal peers in MCP `tools/list`. The Host controls discovery, selection, ordering, and parallel invocation. The public MCP wire names omit the namespace; the table below uses the qualified names for clarity. All can be invoked directly without a CCM discovery/dispatch wrapper.

| Function | Tools |
| --- | --- |
| Process, edit, image | `ccm.exec_command`, `ccm.write_stdin`, `ccm.apply_patch`, `ccm.view_image` |
| Worker discovery | `ccm.list_workers` |
| Approval | `ccm.request_approval`, `ccm.get_approval_status`, `ccm.resolve_pending_action` |
| Verification | `ccm.request_verification_input`, `ccm.get_verification_input_status`, `ccm.submit_verification_input` |
| Plans and restarts | `ccm.plan_patch`, `ccm.plan_read`, `ccm.restart` |
| File transfer and publishing | `ccm-extra.transfer`, `ccm-extra.publish`, `ccm-extra.import_chatgpt_file` |
| External workflows | `ccm-extra.conversation` |

The approval-status/resolution and verification-status/submission bridges are registered in the same MCP list but marked `ui.visibility=["app"]`, so only their corresponding MCP Apps should invoke them. `request_approval` and `request_verification_input` are model-callable tools that present those Apps. The tools themselves retain their original authorization, argument validation and file-safety contracts.

Ordinary repository inspection, search, Git, builds, tests, and diagnostics should use `exec_command`.

### On-demand local app Skills

QQ, WeChat, SJTU Mail, local transcription, BMG browser, Bilibili DASH, Quark desktop upload and three background-app workflows use independently discoverable Skills in `plugins/local-computer-tools/skills/` (private **Local Computer Tools** plugin). They expose no dedicated CCM MCP adapters. Codex installs these Skill files in `%USERPROFILE%\.codex\skills`. Use CCM `exec_command` for on-demand local workflows. Quark uploads use `tools/quark-transfer/cloud-transfer.cmd` on 6v and are independent of file publishing.

Local transcription uses `tools/faster-whisper/transcribe.cmd` on 6v, pinning Python 3.9 and UTF-8. It resolves cached models offline first, loads weights in bulk through the Faster Whisper in-memory model interface, and loads NVIDIA pip-wheel DLL directories in the process. The default large-v3-turbo uses CUDA FP16 on the RTX 4070; CPU uses INT8. Progress goes to stderr and transcripts remain JSON on stdout.

### Verification input card

When a running interactive command pauses for a verification code, call `request_verification_input({thread_id, session_id, label?})`. The user enters the code **in its MCP App card, not in chat**. The card calls App-only `submit_verification_input({request_id, value})` through `tools/call`. Controller sends the input plus Enter to the running Worker process session (CR for PTY, LF for pipes). **Only after the user clicks Submit and the card receives a delivered result**, the App automatically sends the model a code-free continuation. The model then assumes the code was submitted and resumes the original task without reading the code, querying input/submission state, or checking process output specifically to confirm input. If subsequent ordinary task execution explicitly reports invalid verification, offer another card for a live session.

The submit/status tools have `ui.visibility=['app']` and are not ordinary model-facing tools. Each card sends input at most once, including after remounts and duplicate clicks. Controller retains only routing metadata in memory for up to four hours, never the entered value. CCM does not write the value into its own persisted logs, approval receipts, widgetState, model context, or follow-up messages; the target program's own logging behavior remains outside this contract. A two-minute transient in-memory echo mask also scrubs the exact entered value from later ordinary process output; the mask expires even without further polling. An uncertain delivery is not retried automatically.

This is a **live process stdin** feature, not a general-purpose website form filler or a model-readable code mailbox. An exited session cannot receive input. MCP App calls still traverse the ChatGPT Host and may be filtered there: App-only routing avoids model-generated code arguments but cannot guarantee Host acceptance. No new public endpoint, long-term secret store, or external service is required. Refresh CCM tools in ChatGPT after deploying any new tool.

### Core project and Plan capabilities
`list_workers` enumerates connected Workers without returning project metadata or handles. The owner manages projects via the webpage. `plan_patch` and `plan_read` manage a single durable Plan and carry its plan_id explicitly. `list_workers` and `plan_read` advertise the MCP read-only annotation.

### Durable Plans

CCM stores durable Markdown Plans for substantive design handoffs, rather than routine execution-progress checklists. Use `ccm.plan_patch` / `ccm.plan_read` when the user needs an implementation plan they can review or revisit. Plan storage is independent of execution authorization.

`ccm.plan_patch` omits `plan_id` only for the first write. That call creates a Plan and returns an opaque UUID; later reads/patches carry that id explicitly, so Plan identity is independent of MCP transport sessions. Managed Plans are stored centrally under ignored Controller state at `.state/plans/<plan_id>.md`; no public list/delete/search-other-Plans capability is exposed and v0.1 does not automatically expire or garbage-collect Plan files.

Plan patches use the Codex patch grammar on the virtual `plan.md` only: create with `*** Add File: plan.md` and revise with `*** Update File: plan.md`. Inspect repository and environment facts before asking questions. When a material product choice cannot be discovered, ask with 2-4 meaningful options and a recommended default; accept other answers.

Planning permits inspection, diagnostics and non-mutating tests/builds that write only ignored, cache or temporary outputs. Editing tracked project files, changing dependencies or configuration, deploying, committing and pushing require explicit implementation authorization. Workspace or sandbox approval and Plan publication do not grant that authorization. CCM does not own a Plan Mode lifecycle state machine; the Host/user determines when planning ends.

Follow Codex's final-Plan guidance in [`codex-rs/collaboration-mode-templates/templates/plan.md`](https://github.com/openai/codex/blob/672e99fed8da8e5efc3268c52cddc4fc97ffd078/codex-rs/collaboration-mode-templates/templates/plan.md) (reviewed upstream commit `672e99fed8da8e5efc3268c52cddc4fc97ffd078`). A Plan must settle material implementation decisions while staying easy to read: give it a clear title and usually 3-5 short sections covering summary, key changes, tests and assumptions/defaults as applicable. Group changes by behavior or subsystem instead of file inventory; mention file paths only where needed to avoid ambiguity, normally at most three. Include API/interface changes, important failure handling and validation only when consequential. Avoid speculative schemas/fallbacks, exhaustive branch lists, redundant constraints and defensive prose. Straightforward changes should have straightforward plans; expand only when complexity warrants it. Keep revisions current by replacing superseded content.

For a completed Plan, call `ccm-extra.publish({plan_id})` for a link-only immutable snapshot. The model must actually inspect screenshots and formula/layout diagnostics before sharing **any** Markdown link; fix and re-publish errors, or report missing/incomplete visual review without handing out an unverified URL. Summarize the accepted Plan rather than pasting it. `ccm.plan_read` remains lifecycle-neutral.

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
- **Approval card reopening (ChatGPT web/Android):** The Host may remount MCP App cards with the original pending tool result. The approval-v3 app preserves terminal UI state and the command outcome using the optional ChatGPT `widgetState` API and the App-only `get_approval_status` read. Old pending results must never override verified terminal state. On web, `openai:set_globals` may precede the `ui/initialize` response; after the handshake, start one read-only status query even when the same approval was already loaded. The read requires the original card nonce (and bound Host session when present), never executes an action, and cannot be used by the model. The Controller atomically stores bounded terminal receipts under its private state dir (90 days, at most 4096 records), separate from the existing in-memory 5-minute terminal cleanup and 3-day pending approval TTL. Execution receipts retain up to 12,000 characters of the initial command output, truncation indication, and an exit code or session ID; the approval card reveals saved output in a collapsed, selectable panel. Continuing-session output from later `write_stdin` calls is not part of that initial receipt. Output may contain sensitive data and remains in the private Controller state file for its retention period. Command text and card nonces are never persisted in receipts. Controller restarts discard pending actions but retain eligible terminal receipts. If the Host doesn't provide prior card metadata, verification fails closed (no second Approve/Deny). Old approval-v1/v2 URIs remain aliases for new UI HTML, but cached historical old HTML cannot be repaired remotely. UI snapshots never store nonce, command output, or new permissions. Host restart/reopen validation on Android is required before calling the client rendering fully verified.
- **Link-only publishing:** `ccm-extra.publish` creates one immutable Controller-cached resource per call and returns `publication_id`, `download_url`, and an appropriate `preview_url` without any MCP App UI. Published bytes are cached up to 72 hours in the configured bounded disk store. There is no published-file card or UI resource; previously rendered file cards are no longer supported. Expired/evicted IDs require a fresh `publish`. Browser preview links support images, Markdown, PDF, audio, video, HTML/SVG and text; Office remains download-only. Markdown/markup uses the restrictive CSP, escapes embedded HTML, and blocks remote images/scripts. Plain text uses `nosniff`, and byte-range support remains for PDF/media. Existing `/ccm/preview/<token>` and `/ccm/download/<token>` routes are unchanged. Invalid UTF-8/NUL Markdown is rejected before a cache entry is created; other file types can still be published. Publish proactively using direct links.

  The `publish` tool publishes Worker files of any size within the configured Controller disk-cache capacity. Files above the single-RPC Worker threshold transfer over WorkerHub in 4 MiB chunks with source and received-content SHA-256 verification, avoiding the 24 MiB WorkerHub message limit. Controller Plans continue through `publish({plan_id})`. Publication links use the independent `controller.env.CCM_PUBLISH_ORIGIN` Tailnet HTTPS origin (port 4194). The file-only sidecar listener on `127.0.0.1:18212` streams downloads and previews; both public OAuth/MCP listeners reject publication paths, except the public plugin icon. The private listener does not serve OAuth, MCP or management requests.
- **Markdown formulas and mandatory review before link delivery:** `publish` retains the Plan/Worker input modes and returns server-rendered KaTeX MathML preview URLs with up to four Chrome/Edge screenshot `image` items and `render_inspection` diagnostics. Inline `$...$`, display `$$...$$`, `\(...\)`, and `\[...\]` render without remote scripts or CDN. The screenshot captures use up to 2 MiB of full original Markdown; very long documents get representative beginning/formula/table/end slices, **not exhaustive visual verification**. Automated formula-error/overflow checks are not semantic layout review. The Host model must actually look at the screenshots and diagnostics (formulas, line breaks, tables, layout, and coverage) **before it shares any Markdown preview/download URL**. On defects, fix and re-publish; if screenshots are unavailable or required coverage incomplete, disclose the blocker **without handing out an unverified Markdown link**. Browser failure does not invalidate the private cached publication, but it is not a successful user handoff. Screenshots reflect the browser HTML preview.
- **ChatGPT link tracking on file URLs:** ChatGPT's mobile link opener may append `?utm_source=chatgpt.com`. Both Controller and the HTTPS sidecar must resolve `/ccm/download/<token>` and `/ccm/preview/<token>` by pathname and ignore query parameters rather than rejecting them with 404. The sidecar forwards only the validated pathname to the Controller; file token validation, GET-only handling, size checks, and existing cache expiry remain in force. This fixes opening CCM preview/download links; it does not by itself guarantee Markdown images render inline in every ChatGPT client.
- **Mobile browser downloads:** `publish` returns the actual `/ccm/download/<token>` attachment URL. A tap navigates directly to the streamed file with `Content-Disposition: attachment`, `Content-Length`, and byte-range support, without an HTML landing page or hidden frame. The HTTPS sidecar passes through the file response and ignores ChatGPT's tracking query. Edge itself controls any APK "file may be harmful / download anyway" confirmation and download-manager integration. This avoids the observed Android Edge failure mode in which a framed download appears in Android notifications but not Edge's download list; on-device verification of the fix is still required. Previous `/ccm/download/start/<token>` links no longer resolve; republish to obtain the direct URL.
- **Long process polling / Host limitation:** A previous extended ChatGPT session exhibited stalls while repeatedly polling `write_stdin` through the Host. CCM now exposes a single direct `write_stdin` path, including empty reads, and no internal alternate dispatcher. The Host is responsible for reliable long-duration polling. Reuse the same `thread_id` and `session_id`; on Host-level failure without a CCM result do not presume the poll completed or create a replacement session. Revalidate extended polling on actual clients.

CCM does not embed JavaScript orchestration or nested tool execution. The Host is responsible for loops, branching and parallel calls. The `write_stdin` tool directly polls or writes to a live process.

### Unified conversation import and reading

Use `ccm-extra.conversation` directly for finding, reading and continuing previous conversations and inspecting CCM tool-call history. Import public ChatGPT (`https://chatgpt.com/share/...`), Codex (`https://chatgpt.com/s/cx_...`) and Gemini (`https://share.gemini.google/...`, `https://gemini.google.com/share/...`, `https://g.co/gemini/share/...`) shares even when the user sends only the URL. Read local Codex UUIDs or `codex://threads/<uuid>` and CCM Thread IDs directly. Both the MCP introduction and tool description advertise these link patterns for Host discovery; refresh the Host tools after updates. The same tool handles import, reading and export without browser automation.

- `action=import`: provide `share_url`, optional `environment_id` and ChatGPT `branch=active|all`. The selected Worker fetches directly using desktop headers (ChatGPT), the Gemini public Share RPC, or the Codex JSON snapshot API, then atomically saves upstream records when available, or a rendered public-message subset for newer cloud Work Share pages, in ignored `.state/conversations/`. The response gives a stable `conversation_id`, revision and completeness label.
- `action=thread/list`: discover saved histories without a target ID. `source=all|ccm|codex|codex-share|chatgpt|gemini` (default `all`) merges Controller CCM threads and connected Workers' local Codex sessions (including archived sessions) and imported shares. Default ordering is descending recent activity: last CCM event, Codex rollout modification, or share import time. Use `limit`, `cursor`, `sort_direction`, optional `environment_id` and `workspace` (case-insensitive substring of CCM workspace name/root/handle or Codex cwd; shares have no workspace). Each item has its source and target ID; CCM includes tool call count, workspaces and first/last call summaries. Pass the target's `ccm_thread_id` or `conversation_id` plus its `environment_id` for subsequent reads, keeping the calling `thread_id` unchanged. No cloud account conversation listing or share refetch occurs. `partial`, `unavailable_workers`, and `skipped_records` report incomplete coverage. Pagination uses a live activity-and-ID cursor; keep filters and order unchanged between pages.
- `action=thread/read`: read metadata from a saved snapshot using `conversation_id` and the same `environment_id`, or from a local Codex UUID using `conversation_id` and its Worker.
- `action=thread/turns/list`: paginate human-readable turns with `cursor`, `limit` (default 20, maximum 50), and `sort_direction`. ChatGPT turns follow the active branch, even when other branch nodes are retained.
- `action=thread/items/list`: paginate individual items, optionally with `turn_id` and `mode=text|full`. Full mode retains original records where available, bounded in inline output.
- `action=export`: save Markdown or JSON under ignored `.cache/conversation/` with `mode=text|full`, optionally publish the file using `ccm-extra.publish`.

Reads of imported shares are offline; only a new import refreshes the snapshot. Failed refresh keeps the previous complete version and old cursors become invalid after successful refresh. ChatGPT message branches and Codex item order are retained. Missing content in public shares, including any withheld tool activity, cannot be reconstructed. Local Codex UUID reads use the configured Worker-local `codex.home` (default the user's `~/.codex`) and do not resume or modify Codex sessions.

**Conversation parsers:** Chat and Work public links share the web Share HTML parser in `tools/conversation/share.py` (serialized mapping or rendered-message fallback). Codex share URLs `https://chatgpt.com/s/cx_...` and local Codex session JSONL use the separate `tools/conversation/codex.py` parser. For local history, pass either a bare session UUID or `codex://threads/<uuid>` through `conversation_id` to `thread/read`, lists and export. The deep link denotes a native local Codex session ID, not a public sharing URL: CCM reads the selected Worker's `codex.home` directly without invoking the Codex GUI or importing a Share snapshot. Invalid routes such as `codex://threads/new` and links with query strings are rejected.

**Gemini Share:** `tools/conversation/gemini.py` resolves official short links to canonical share URLs and reads public snapshots directly using RPC `ujx1Bf`. The reader returns `source_type=gemini` and normalizes user prompts and selected assistant Markdown answers into ordered turns. Full JSON includes the public RPC snapshot. Imports require no browser, account credentials or BMG; attachment binaries and original tool executions are not retrieved.

**Cloud Work Share compatibility (2026-11-14):** pages without the earlier serialized `mapping` can still expose `<li data-message-role>` user/assistant messages in public server-rendered HTML. The reader imports these as `chatgpt-rendered`, preserves their visible text/order/IDs, and marks `source_completeness=rendered-messages-only` on import/read/list and in exports. The fallback does **not** claim original tool calls, hidden messages, other branches, timestamps or attachment bytes. It ignores recovery placeholders and does not store page scripts, session data or raw HTML. The earlier serialized ChatGPT and Codex share paths remain independent of BMG.

**Share tool-output limits (2026-11-14):** the same public link has been observed returning either rendered messages or a serialized snapshot. In the latter, `role=tool` records may exist while their content is exactly `The output of this plugin was redacted.`. The conversation reader reports `public_tool_record_count` and `redacted_tool_result_count` on import, metadata reads, lists and JSON exports; tool-role counts are **not** proof of recoverable tool execution outputs. When HTML is rendered-message-only, assistant answer bodies inside SSR `<noscript>` fallbacks are preserved (not just their thinking-duration labels), while scripts and UI/recovery controls remain excluded.

**Network behavior:** Share imports inherit the selected Worker's hot-reloaded child proxy mode and CA bundle, just like shell commands. In direct mode the Python reader explicitly disables Windows system proxy fallback. An optional per-import `proxy` can override the Worker mode. Without this inheritance the isolated Python subprocess can time out even when regular web requests succeed.

**Version-skew guard:** each Worker advertises `capabilities.conversation`. The Controller rejects calls to Workers that do not advertise the method without sending an unknown RPC that would trigger `unknown_method` quarantine. Matching Git commit IDs alone do not prove running code matches if either checkout has uncommitted changes or a Worker was not restarted.

Full contracts and examples: `tools/conversation/README.md`.

### Bundled specialized capabilities

CCM exposes optional specialized workflows as ordinary peer tools alongside its core execution tools.

- `ccm-extra.publish` accepts `{plan_id}` or `{workspace_handle, path}` (mutually exclusive) and returns `publication_id`, `download_url`, and supported `preview_url`, without an App card. Markdown also returns `render_inspection`, a bounded `markdown_preview`, and screenshots for mandatory model review before link delivery. Other UTF-8 text may return `text_url` and `text_preview`; raster images, PDF, audio/video and isolated markup retain their preview types. Video browser preview supports MP4, WebM, OGV and MOV when the client codec supports playback; HTTP byte ranges permit seeking. Links expire within 72 hours (potentially earlier if the cache fills), grant bearer access, and are not ChatGPT Library objects. `view_image` remains model-side only.
- `ccm-extra.import_chatgpt_file` accepts one native attachment in its own `file` parameter. For Library files first materialize an authorized `raw_file`. The selected Worker streams the ChatGPT temporary HTTPS URL into a relative destination inside the context, with opt-in overwrite. Multiple imports must be sequential.
- `ccm-extra.transfer` with optional `action=start` is a peer tool for copying a regular file or a recursive directory between two existing CCM workspace handles. Supply `source_path` and `target_path` with optional `source_handle` and `target_handle`. The source can be any path readable by its Worker (including an absolute path); the target must be relative to its own selected workspace. It never replaces an existing destination (even an empty directory), never deletes source data, and preserves empty directories. Existing destination collisions are rejected before file bytes are transferred. The destination is reserved first and may be visible/incomplete during transfer. Symbolic links/junctions and workspace escapes are refused.
- `ccm-extra.transfer({action:"status",transfer_id})` reports file/byte progress and terminal state; `ccm-extra.transfer({action:"cancel",transfer_id})` requests cancellation and safe cleanup. Transfers run in a Controller-owned task independent of the Controller result lifetime; terminal status is retained for up to 24 hours. On a failure, cancellation, or restart, cleanup removes only objects that can still be proven to belong to this transfer; unsafe or externally modified leftovers are preserved and reported. Initial version does not resume interrupted copies.
- File contents take the Worker A → Controller/WorkerHub → Worker B route as bounded, ordered 4 MiB Base64 chunks over the existing JSON-RPC WorkerHub connection (24 MiB message ceiling). Each chunk is acknowledged before the next, with socket backpressure, bounded task concurrency, source change checks, and full-file SHA-256 verification. File contents are neither exposed in ChatGPT tool results nor placed into the Controller's public download cache. WorkerHub's underlying TCP protocol is not itself TLS; remote link encryption depends on the deployment (for example Tailscale/WireGuard). No extra HTTP listener, certificate, port forwarding, or Tailscale-specific address is required by this tool. Both Workers must be connected to the same Controller.
- Quark uploads use the standalone `quark-upload` Skill and `tools/quark-transfer/cloud-transfer.cmd`, which submit one or more files through the logged-in Quark desktop session and can wait for verified completion.
- Bilibili authenticated DASH downloading is documented by the on-demand `bilibili-dash` Skill and `tools/bilibili-download/README.md`. The local `bridge.py` and `download-dash.py` remain available via CCM `exec_command` with the same 6v projectless workspace. The Bridge exclusively binds an OS-assigned loopback port, prints a unique per-run URL in `BRIDGE_READY`, and closes after receipt or 180 seconds. The browser-local POST must use that URL and be confirmed by `BRIDGE_RECEIVED`, and the downloader verifies/pauses the exact Bilibili tab before downloading, remuxing, and checking audio/resolution.

All specialized tools are direct MCP peers. The Host handles their selection and orchestration. Continue live process sessions directly with `write_stdin`.

The Quark helper reuses only the login state of the local Quark desktop client and does not export account credentials. Bilibili downloading requires the logged-in BMGCTL browser and its localhost Bridge on 6v; if either is unavailable, stop rather than falling back to anonymous-quality extraction. An existing 6v projectless Thread may be reused across BMGCTL, Bridge (`--projectless-handoff`) and the download tool (`thread_id`), keeping the signed-URL handoff in that projectless root. The original shared Bridge mode remains available when shared handoff mode is selected. Neither Bilibili cookies nor short-lived signed media URLs appear in CCM tool arguments or results. Video quality remains limited by the account's permissions and available streams. The Python downloader uses files in an existing writable directory, avoiding observed Windows restricted-token PowerShell script and private temporary-directory ACL failures.



## Requirements

CCM requires Node.js 20 or newer and a Rust toolchain with Cargo.

On Windows, building the native execution helpers also requires Visual Studio 2022 Build Tools with the C++ toolchain and the Windows .NET Framework C# compiler. `scripts/build-native.mjs` locates these automatically when they are installed in standard locations.

## Quick start

```powershell
git clone <your-ccm-repository-url>
cd codex-compatible-mcp
npm ci
npm test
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

For a host where the administrator agent is already installed, run
`scripts/complete-ccm-privilege-split.ps1 -Role RemoteWorker` or
`-Role Controller` through `exec_command(run_as_admin=true)`. The script
preflights the elevated agent and delegates the actual service restart to an
independent temporary scheduled task, which records its recovery/rollback in
`logs/ccm-privilege-switch.log`.
The switch verifies that the old scheduled task has exited before starting the
new instance; the Controller Supervisor also waits for the previous global
mutex owner to exit and logs native-build failures before the main loop.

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
`worker.env`, `worker.child_env` and `codex.home`. The root JSON is the only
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

## OAuth-protected public endpoint

For ChatGPT/plugin use, expose the OAuth sidecar rather than the raw Controller.

CCM's OAuth gateway follows the same deployment pattern proven in WCM:

- OAuth 2.0 authorization code flow with PKCE S256
- dynamic public-client registration
- Protected Resource Metadata and Authorization Server Metadata
- bearer access tokens, refresh-token rotation, and revocation
- a local approval secret required at consent time
- only the OAuth sidecar is exposed through HTTPS ingress; the Controller and WorkerHub stay private

Prepare a local deployment:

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

Configure the private publication endpoint after the sidecar is healthy:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\configure-ccm-publish-serve.ps1 -Apply
```

The public MCP resource is `https://<host>/ccm/mcp`. Runtime OAuth configuration is stored under `controller.env` in ignored root `ccm.config.json`; OAuth tokens/state and the local approval secret remain under ignored `.state/`.

OAuth owner controls are in the existing private 4193 management page. The secret is copied on demand with a same-origin, CSRF-protected POST; rotation generates 32 random bytes, replaces the secret file atomically, and does not revoke existing tokens. Individual/all grant revocation is explicit. The sidecar is the sole writer of OAuth token state; its owner-control listener (127.0.0.1:18211) authenticates requests with the local secret and is never routed publicly. The management page shows recent bounded security events, without token or secret values.

Consent failures are limited to five per source in 15 minutes; valid MCP calls and refreshes are not limited by this policy. Invalid bearer requests have a separate rate limit. Refresh rotation records used token hashes; a duplicate within 60 seconds is rejected without revoking the family, while later reuse for the same client/resource revokes the family. Security events are recorded in the existing HTTP log. The TS listener uses the socket address; only the dedicated Cloudflare listener trusts CF-Connecting-IP.

Set `controller.env.CCM_ALTERNATE_ORIGIN` to the public Cloudflare HTTPS origin for the dedicated `127.0.0.1:18210` listener. It has its own issuer, resource and upstream session file, shares the primary store and secret, and accepts only explicitly allowed OAuth, MCP and icon paths. Tokens are resource-bound. Cloudflare is the sole public CCM ingress. The primary TS issuer/resource and listener on 18208 remain local/Tailnet-only; all CCM routes on the public Tailscale Funnel were removed on 2026-12-04. Both listeners share the Controller. Configure `CCM_PUBLISH_ORIGIN` as the private Tailnet HTTPS origin and use Tailscale Serve on port 4194 to forward to `127.0.0.1:18212`. Apply `scripts/configure-ccm-publish-serve.ps1 -Apply` to configure that private listener. Never enable Funnel or Cloudflare forwarding for the publication listener. OAuth state, secret and both upstream session files live in `.state/oauth/`. Controller rules, Thread history, approval receipts and transfer state live in `.state/controller/`. The root `.state/` and `logs/` are ignored by Git. Keep the existing access controls on state directories. Native sandbox and operating-system service state keep their own locations. An explicitly configured `CCM_STATE_RELOCATION_SOURCE` is used only for an offline same-volume state relocation before the Controller and sidecar start; preflight destination collisions, preserve all state and clear the setting after verification.

Cloudflare Tunnel is CCM's public **ingress/control path**. Worker child processes such as `git`, `curl`, `npm`, or `pip` create independent outbound connections controlled by the proxy/direct mode described below.

若 Controller `/ccm/health`、OAuth 网关 `/health`、本地 MCP 调用及 Worker 状态正常，而公网 Host 调用失败且网关无对应请求日志，检查 Cloudflare Tunnel 的连接状态、入口规则及公开 OAuth 元数据；恢复以真实 Host 工具调用成功为准。

### ChatGPT MCP tool refresh

When any peer tool is introduced or its schema/description changes, restart the CCM Controller and refresh the ChatGPT CCM tool definitions. A new conversation or account reconnection alone may leave cached definitions.

1. Verify the running Controller responds to MCP `tools/list` with the intended complete tool inventory.
2. In ChatGPT **Settings → Plugins → CCM**, select **Refresh tools (刷新工具)**.
3. Confirm that ChatGPT can see and call the refreshed tools. A successful server response alone does not prove the Host updated its cache.

Refresh does not require recreating the connector or disclosing protected OAuth secrets. Initial plugin installation/OAuth consent remains a separate procedure.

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
`worker_quarantine_errors`, and `codex.home` (used by the conversation
reader). General command authorization is stored separately in the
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

## Sandbox and platform support

Windows is the current fully supported restricted-execution platform.

`read-only` and `workspace-write` command execution use the CCM Windows native sandbox helper. The public environment/project-discovery surface intentionally does not expose internal bootstrap directories, raw permission profiles, or filesystem permission topology, but `list_workers` exposes two independent coarse fields for each connected environment derived from the current effective profile: `sandbox_read_scope` and `sandbox_write_scope`. In the current Windows restricted sandbox, `read-only` reports `host` / `none`, `workspace-write` reports `host` / `context_root`, and `full-access` reports `host` / `host`. `context_root` means the active registered-workspace or projectless root. A registered `workspace_handle` or the Thread default selects the Worker, cwd and context root; the process retains its exact original workspace. Filesystem read scope is determined independently by `sandbox_read_scope`; ordinary write scope is determined by `sandbox_write_scope`. A readable path does not need to become the selected workspace merely because it is outside the current context root. Individual direct file tools may impose narrower path contracts than `exec_command`. PTY sessions use a Rust ConPTY backend aligned with the useful parts of Codex's current Windows PTY implementation. `full-access` runs with the Worker's normal host permissions and does not create CCM user-approval requests for execution escalation. Workspace identity, context routing, cwd/session ownership, and individual tool path contracts remain enforced.

Restricted command execution on Linux/macOS is not implemented yet and **fails closed** rather than silently running unsandboxed. A Linux/macOS Worker therefore currently needs `CCM_PERMISSION_PROFILE=full-access` for shell execution.

apply_patch runs the unmodified upstream Rust Codex patch parser, ordered application, and line-preserving update code (pinned in `native/codex-apply-patch`). A narrow Worker-local filesystem adapter checks the existing CCM workspace-write boundary for every operation, including real-path symlink/junction escapes; a timed Full Access grant switches that patch adapter to the unrestricted profile. Upstream multi-file patches may retain earlier successful changes when a later hunk fails; CCM includes those partial changes in the returned failure message. The virtual Plan editor remains separate from filesystem apply_patch. Ordinary exec_command remains inside the selected environment sandbox unless the live native Codex .rules policy returns Allow, a separately hash-bound package-script rule matches, a one-shot approval is consumed, or a timed Full Access grant is supplied. Prompt uses the approval card; Forbidden is rejected before dispatch; unmatched commands keep the normal sandbox path. The policy file is stored under the protected Controller state directory and parsed by the unchanged upstream Rust engine on every decision.

Matched command rules grant **unsandboxed execution**, not merely network/filesystem exceptions. Git hooks/helpers/configured transports and test modules run with the Worker's normal host permissions, not within its workspace-write sandbox.

The initial migrated Codex policy contains exact token prefixes for Windows Git clone, fetch, pull, push, and ls-remote, node --test, npm run build:native, plus absolute-path rules for the installed Tailscale and TeX Live executables. These standard global Codex prefix rules are shared across Workers and workspaces; suffix arguments have the same scope as any other Allow prefix. The npm rule covers only npm run build:native, not unrelated npm scripts or npm install.

For PowerShell, the unchanged upstream Codex Tree-sitter lowerer supplies executable tokens. The owner-approved literal wrapper recognizer additionally supports static & calls and literal $env:NAME assignment prefixes for policy matching; dynamic expressions remain opaque. Every executable segment in a compound command must receive Allow. The native .rules policy is the sole general command authorization source.

**6v TeX authorization migration (2026-11-11):** the former absolute-path xelatex.exe trust and saved xdvipdfmx.exe prefix are represented in the native Codex .rules policy. The xelatex prefix is pinned to C:\texlive\2026\bin\windows\xelatex.exe; it authorizes that exact executable path and suffix arguments, not a bare PATH alias. A prior real one-page PDF compile succeeded under the former rule; the migrated rule is covered by the native policy tests. Tailscale likewise uses its exact installed absolute path; bare aliases are no longer rewritten.

### Trusted package scripts

For repetitive development commands that cannot run under the Windows restricted token, CCM can trust one simple package-manager script in one exact workspace. A trusted rule is bound to the environment, workspace id/root, exact package-script command, workdir, shell/TTY settings, package manager/script name, and the SHA-256 of the current `package.json` script text. A matching rule lets ordinary `exec_command` run that invocation with full host permissions without rendering an approval card. If the script text changes, the rule immediately stops matching and CCM falls back to the normal sandbox/escalation path.

The script hash protects the `package.json` script text only; it does not hash every source file, dependency, or test module transitively executed by that script. Matching a trusted package script therefore intentionally trusts the code that script loads at execution time.

Trusted package-script state is stored in the Controller state directory, separately from individual target repositories. The same script-hash and workspace binding governs trusted execution.

Manage rules from the Controller host with the explicit local CLI:

```powershell
node scripts/manage-trusted-package-script.mjs trust `
  --environment-id DESKTOP-KFL6V1F `
  --workspace-id codex-compatible-mcp `
  --workspace-root C:\path\to\codex-compatible-mcp `
  --command "npm test"

node scripts/manage-trusted-package-script.mjs list

node scripts/manage-trusted-package-script.mjs revoke `
  --environment-id DESKTOP-KFL6V1F `
  --workspace-id codex-compatible-mcp `
  --workspace-root C:\path\to\codex-compatible-mcp `
  --command "npm test"
```

Only structurally simple package-script commands qualify for this separate hash-bound trust mechanism. CCM preserves the `npm test` shorthand and accepts explicit `npm run <script>`, `pnpm run <script>`, and `yarn run <script>` forms. Bare package-manager operations such as `npm install`, `npm ci`, and `yarn add` are not misclassified as package scripts. Shell chaining, pipes/redirection, and extra script arguments do not enter this hash-bound class. These rules are managed explicitly through the Controller-host CLI above. The execution approval card's **Always allow** saves a global command-prefix rule instead, even when the approved command happens to invoke a package script.

### Sandbox escalation and global Allow rules

The approval flow below applies to restricted permission profiles. Restricted Workers support an explicit one-shot escalation flow through `exec_command(sandbox_permissions=require_escalated)`. The model supplies the exact command, `thread_id` and optional registered `workspace_handle`, optional working directory/shell/TTY settings, output/yield settings, user-facing justification, and optionally a reusable ordered-token `prefix_rule`. If no built-in, trusted package script, or saved global Allow rule matches, CCM parses the command conservatively, validates/freezes the proposed persistent prefix, freezes the exact execution into a `PendingAction`, assigns an `approval_id` and `operation_id`, and returns without executing the command. The model then calls the `request_approval` tool with only that opaque `approval_id`; `request_approval` binds the pending action to the approval card but cannot change the frozen command, prefix or execution context. A `full-access` environment executes the requested command directly under normal Worker host permissions and does not create an execution approval.

The approval card receives a high-entropy approval capability only through tool-result `_meta`; that secret is not placed in `content` or `structuredContent`. For execution approvals the card displays the frozen workspace/environment/command/justification. **Always allow** is shown only when the Controller has frozen a valid persistable command prefix, and the card explicitly indicates its global scope across Workers and workspaces. **Approve once** and **Deny** remain available independently. The app-only `resolve_pending_action` resolver accepts only `approval_id`, the card capability, and the user's decision; it does not accept a replacement command, prefix, workspace target, workdir, shell, or TTY value.

On Approve, CCM resumes the already-frozen action directly. There is no second model decision and no model-generated retry of the command. The grant:

- is valid for the configured approval lifetime (3 days by default),
- is atomically dispatchable only while the frozen approval is in an allowed state,
- is bound to the environment, workspace handle/root, command, working directory, shell, TTY mode, and execution output/yield settings,
- runs that one command with `full-access`,
- cannot be reused after execution.

After a terminal approve or deny result, the approval App separately hands that result back to the conversation. It first writes the bounded final result into model context, then triggers exactly one follow-up turn. Standard MCP Apps `ui/message` is preferred when the initialized Host advertises text-message support; the ChatGPT `sendFollowUpMessage` compatibility alias is only a fallback for missing or explicitly failed standard messaging. A successful standard message response is treated as authoritative and is never followed by the alias, preventing duplicate turns. If context handoff or both continuation routes fail, the server-side approval result remains final and the card reports that the user must send a message to continue; CCM never reruns the frozen action merely to recover conversation continuation.

**Always allow** executes the current frozen action through the same approval state machine, then appends a global ordered-token prefix_rule to the Controller native Codex .rules file using the upstream file-locked persistence function. The saved rule has no environment, Worker, workspace, workdir, Shell or TTY binding. On later ordinary exec_command calls, the Controller evaluates the native policy before the first execution and dispatches matching commands with Full Access; the model does not need require_escalated. The one-shot approval action itself remains frozen to its original Worker, workspace, command and settings.

Controller model instructions and the `exec_command` description encourage a reusable `prefix_rule` whenever a repeated build, test, or development command genuinely needs escalation. A useful prefix keeps stable executable/subcommand/script path/invariant options and leaves varying suffix arguments outside the prefix: e.g. `npm run build:native` proposes `["npm","run","build:native"]`. The model must not offer a bare general-purpose interpreter such as `powershell`, `cmd`, `pwsh`, or `node` as a persistent prefix. A `prefix_rule` is valid only with `require_escalated`; the user sees the exact proposed global prefix before choosing **Always allow**.

Prefix matching is token-based, not raw-string startsWith. A rule [git, config, --get] matches git config --get user.name but not git config --global --get user.name. Suffix tokens are intentionally covered. Compound commands reuse Full Access only when each executable segment is allowed, with no special authorization needed for a literal $env: prefix or static PowerShell & wrapper. When saving a rule, repeated identical executable segments can share one exact prefix, and a partially authorized compound with only one distinct missing command automatically proposes that missing command as the persistable prefix; other multi-command requests still require an explicit applicable prefix or one-shot approval. The card always displays the exact global rule before saving.

The Tailscale rule is an absolute executable-path prefix pinned to C:\Program Files\Tailscale\tailscale.exe. Invoke that exact path to match it. The former CCM alias-rewrite path has been removed: bare tailscale/tailscale.exe commands do not inherit the pinned-path Allow. Compound commands still require an Allow for every executable segment; no special shell rewrite or pipe-denial hint is added.

For WSL this can intentionally be broad. A user-approved `["wsl.exe"]` prefix automatically authorizes subsequent WSL invocations in any workspace on any Worker, with arbitrary suffix arguments, including Linux-side writes, package management, networking, services, or root commands reachable through WSL. A narrower `["wsl.exe","-d","PhD-CFD"]` prefix restricts matching to that distro selector. The Linux command inside `bash -lc '...'` is opaque suffix data to the outer Windows prefix matcher.

The independent trusted-package-script store remains hash-bound to an exact workspace/script, using the current `package.json` script SHA-256. This separate mechanism does not change the scope of user-saved global command Allow rules.

Saved global Allow prefixes are checked for ordinary `use_default` commands as well as explicit escalation requests. Once a rule is saved, matching WSL or build invocations therefore run with Full Access on their first attempt, without a preliminary sandboxed failure.

If CCM can prove a failure occurred before Worker dispatch, the same frozen action may be presented for retry with the same frozen prefix scope. If a timeout/disconnect makes it uncertain whether the Worker started the command, the approval enters `execution_unknown`; CCM will not retry automatically and saves no policy. If execution succeeds/starts but persisting **Always allow** fails afterward, the action remains consumed: CCM reports the policy-save failure and does not rerun the command merely to retry persistence. Denied, consumed, unknown-outcome, and expired requests cannot start another execution.


The model cannot decide an existing approval or reuse it for a different action, but may submit the original tool call again to create a new approval request when the earlier one did not complete. There is no public text-decision approval endpoint. When an action requires approval, CCM freezes that action and returns an opaque `approval_id`; `request_approval` renders the card, and the app-only `resolve_pending_action` consumes the frozen action after the user's decision. Full-access execution does not use this approval state machine.

This approval mechanism controls CCM's sandbox boundary; it does **not** grant Windows Administrator/UAC privileges. The approval app is the interaction mechanism, while the server-side frozen action, approval capability, state machine, and workspace revalidation remain the security boundary. If ChatGPT supplies its anonymous `openai/session` metadata on both calls, CCM also binds the request and app resolver to that host session as defense in depth.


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


## Security notes

Both the MCP HTTP server and WorkerHub bind to loopback by default. v0.1 does not provide authentication or TLS for the WorkerHub. Do not expose it directly to an untrusted network.

The Controller routes execution but does not execute repository commands itself. Shell, PTY, sandbox, patch, and image filesystem operations happen inside the selected Remote Worker.

Generated native binaries, Cargo build output, dependency directories, runtime state, logs, and local environment files are excluded from Git.

## Development

```powershell
npm ci
npm run build:native
npm test
```

The regression suite covers process exit semantics, PTY interaction, sandbox behavior, long-running sessions, oversized MCP results, multi-Worker routing, disconnect cleanup, patch preflight verification, workspace and symlink/junction boundaries, image validation, and MCP end-to-end calls.

See [PROJECT.md](PROJECT.md) for architecture decisions, Codex source-alignment notes, and the performance-first roadmap.

## License

Original CCM code is licensed under the MIT License. See [LICENSE](LICENSE).

Some native PTY source files are copied or derived from OpenAI Codex (Apache-2.0) and WezTerm (MIT). Their notices and applicable license text are preserved in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) and [LICENSES](LICENSES/).
