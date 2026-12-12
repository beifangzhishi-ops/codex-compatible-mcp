# CCM Conversation Tool

The single deferred tool **ccm-extra.conversation** handles public ChatGPT shares, including cloud Work conversations, Gemini public shares, Codex sharing links, and local Codex threads. The three parsers are `share.py` (Chat/Work HTML), `gemini.py` (Gemini public Share RPC), and `codex.py` (Codex JSON share turns and native local JSONL sessions). No browser automation or BMG is used for importing.

- Import a public share with action `import`, `share_url`, and optional `environment_id` and `branch`. The selected Worker fetches and validates the source, then atomically persists original data and normalized records under ignored `.state/conversations/`. A successful import returns `conversation_id`.
- Discover histories with `thread/list`. `source` defaults to `all`, or select `ccm`, `codex` (local, including archived), `codex-share`, `chatgpt`, or `gemini`. Omit `environment_id` to include all connected Workers and Controller threads; use `workspace` to match a CCM workspace name/root/handle or local Codex cwd (case-insensitive substring). Unassociated shares are excluded by a workspace filter. Results contain metadata only, ordered newest activity first (`sort_direction=asc` reverses); `limit` defaults to 20, maximum 50. Continue with `next_cursor` and the same filters/order. Unavailable Worker sources or malformed records are reported separately. Public shares are only the already-imported local snapshots, ordered by import time, not the cloud conversation list. Local Codex list uses native session headers, optional session index titles, and rollout modification times; CCM list uses compact call summaries and recorded execution routes.
- A CCM entry returns `ccm_thread_id` (target history), and other entries return `conversation_id` and `environment_id`. Read any target with the corresponding ID while reusing the calling `thread_id`; reading does not change its workspace. CCM history is stored on the Controller, not a Worker.
- Read the saved snapshot offline using `thread/read`, `thread/turns/list`, or `thread/items/list` with the returned ID and the same Worker. Lists support `cursor`, `limit`, `sort_direction`, and items support `turn_id` and `mode`. Re-importing refreshes the snapshot; old cursors are rejected.
- For local Codex, supply `conversation_id` as the session UUID or the official `codex://threads/<uuid>` deep link, plus the owning Worker environment. The deep link is interpreted as a read-only local session reference: CCM does not invoke or open the Codex app. The configured `codex.homes` array of absolute paths (default: `CODEX_HOME` or `~/.codex`) restricts lookups to native Codex session and archived-session files across all configured Homes. List and read report `codex_home`; UUIDs resolve automatically and duplicates are rejected instead of arbitrarily selecting a profile. `codex://threads/new` is not a stored session; unrelated/decorated links are rejected.
- Export an imported or local thread with `action=export` and `format=md/json`, `mode=text/full`. Export output is stored under ignored `.cache/conversation/`. It can subsequently be published using `ccm-extra.publish`.

Public-share imports inherit the selected Worker's dynamically reloaded child proxy policy and machine-local CA bundle. Proxy mode provides the same HTTP(S) proxy environment as ordinary commands; direct mode explicitly disables Python's Windows-registry proxy fallback. An explicit import proxy overrides the Worker mode for that request.

ChatGPT shares with serialized conversation mappings preserve upstream records and branch relationships. Newer cloud Work/ChatGPT Share pages may instead expose only server-rendered `data-message-role` containers. CCM then saves the visible user/assistant text and message IDs, excluding hidden controls and recovery placeholders, without storing HTML scripts, browser cookies, or page state. `source_type=chatgpt-rendered` and `source_completeness=rendered-messages-only` are returned by import, read, and list operations; JSON/Markdown exports carry the same limitation. On this fallback, original tool invocations, hidden messages, timestamps, other branches and attachment bytes are not recoverable, even in `mode=full` or `branch=all`. Reading/exporting an imported snapshot remains offline. Local `full` JSON retains native Codex JSONL events.

**Tool output redaction:** a serialized public snapshot may retain tool-role messages while replacing every response body with `The output of this plugin was redacted.`. Import, read, list and exported JSON metadata now expose `public_tool_record_count` and `redacted_tool_result_count` for serialized ChatGPT shares. These counts describe **only the public snapshot**; they do not reconstruct arguments, hidden data or outputs. A single link may also serve the rendered-message-only variant on another request; imports replace the saved snapshot with the latest observed response. Rendered SSR assistant answers can be inside `<noscript>` fallbacks, which must be read while excluding surrounding hidden controls, scripts and recovery placeholders.

Gemini accepts `https://share.gemini.google/...`, `https://gemini.google.com/share/...`, and `https://g.co/gemini/share/...`. Official short links resolve to the canonical URL; the public RPC `ujx1Bf` returns the share snapshot. User prompts and selected assistant Markdown answers are grouped by turn, ordered by the supplied turn timestamps when present. Import returns `source_type=gemini`; full JSON includes the original public RPC snapshot. Attachment binaries and original tool executions are outside this export.

When Gemini returns a selected answer ID with a null body, import preserves its turn with a `missing_answer` record and an explicit omission marker. Import, read, list and JSON exports report `missing_answer_count` and `source_completeness=partial-public-share-snapshot` when any answer is missing.

The Controller checks each Worker's advertised `conversation` capability before sending any request. A Worker without the method receives no request, avoiding `unknown_method` quarantine during staggered deployments.

Example inputs:

```json
{"action":"import","share_url":"https://chatgpt.com/share/EXAMPLE"}
{"action":"thread/list","source":"all","limit":20}
{"action":"thread/list","source":"ccm","workspace":"codex-compatible-mcp"}
{"action":"thread/items/list","ccm_thread_id":"<target CCM UUID>","thread_id":"<calling CCM UUID>","limit":5}
{"action":"thread/read","conversation_id":"share:worker-id:<hash>","environment_id":"worker-id"}
{"action":"thread/turns/list","conversation_id":"share:worker-id:<hash>","environment_id":"worker-id","limit":20}
{"action":"thread/items/list","conversation_id":"01a1ad26-84a2-7b91-87bc-32b31a875889","environment_id":"DESKTOP-KFL6V1F","mode":"full","limit":5}
{"action":"thread/read","conversation_id":"codex://threads/01a1ad26-84a2-7b91-87bc-32b31a875889","environment_id":"DESKTOP-KFL6V1F"}
```
