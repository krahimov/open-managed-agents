// Reasoning levels + per-provider mapping live in ./reasoning (single
// source of truth for the harness, routes and console).
import type { ReasoningLevel } from "./reasoning";

// --- Model Card ---

export interface ModelCard {
  id: string;
  /** Tenant-unique handle. Agents reference cards via `agent.model = card.model_id`. */
  model_id: string;
  /** LLM string sent to the provider on each turn (e.g. "claude-sonnet-4-6"). */
  model: string;
  provider: string;             // API compat: "ant" | "oai" | "ant-compatible" | "oai-compatible"
  api_key_preview?: string; // last 4 chars only, for display
  base_url?: string;        // custom base URL (compatible providers)
  custom_headers?: Record<string, string>; // custom HTTP headers (compatible providers)
  is_default?: boolean;
  created_at: string;
  updated_at?: string;
  archived_at?: string;
}

// --- Agent ---

export interface ToolsetConfig {
  type: string; // "agent_toolset_20260401"
  default_config?: {
    enabled: boolean;
    permission_policy?: { type: "always_allow" | "always_ask" };
  };
  configs?: Array<{
    name: string;
    enabled: boolean;
    permission_policy?: { type: "always_allow" | "always_ask" };
  }>;
}

export interface CustomToolConfig {
  type: "custom";
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export type ToolConfig = ToolsetConfig | CustomToolConfig;

/** Agent-level cross-session memory mode (rides the `_oma` wire envelope). */
export type AgentMemoryMode = "off" | "shared" | "per_user";
export const AGENT_MEMORY_MODES: readonly AgentMemoryMode[] = ["off", "shared", "per_user"];

/** How the DefaultHarness / pi send MCP tool definitions to the model
 *  (rides the `_oma` wire envelope).
 *    auto     — whole servers load directly while their definitions fit
 *               the size budget (and the provider's tool-count cap); the
 *               rest are deferred behind search_mcp_tools / call_mcp_tool.
 *    eager    — every server loads directly (the provider's hard tool-count
 *               cap still applies).
 *    deferred — every MCP server is deferred, whatever its size.
 *  Unset = auto. */
export type McpToolLoading = "auto" | "eager" | "deferred";
export const MCP_TOOL_LOADING_MODES: readonly McpToolLoading[] = ["auto", "eager", "deferred"];

export interface AgentMemoryConfig {
  mode: AgentMemoryMode;
  /** The agent's own store for `shared`. Auto-provisioned (and pinned back
   *  here) when memory is enabled without one; kept while `off` so
   *  re-enabling finds the same notes. */
  store_id?: string;
}

/** Which MCP servers a session gets from its vaults (rides the `_oma`
 *  wire envelope). See AgentConfig.vault_mcp_servers. */
export type VaultMcpServersMode = "declared" | "all";
export const VAULT_MCP_SERVERS_MODES: readonly VaultMcpServersMode[] = ["declared", "all"];

/** `AgentConfig.sdk_tools` values. */
export const SDK_TOOLS_MODES = ["native", "bridged"] as const;
export type SdkToolsMode = (typeof SDK_TOOLS_MODES)[number];

export interface AgentConfig {
  id: string;
  name: string;
  model: string | { id: string; speed?: "standard" | "fast" };
  system: string;
  tools: ToolConfig[];
  mcp_servers?: Array<{
    name: string;
    type: string;
    /** Required for remote (HTTP/SSE) servers. Optional when `stdio` is set —
     *  in that case the URL is derived from the spawned process's localhost port. */
    url?: string;
    authorization_token?: string;
    /** URL servers only, opt-in: send the calling session's identity
     *  upstream as `X-OMA-Session-Id`, `X-OMA-Agent-Id` and
     *  `X-OMA-Tenant-Id` on every MCP request, so a first-party server can
     *  key state per session without the model passing ids. Off by default;
     *  the values are identifiers, never credentials. */
    forward_session_context?: boolean;
    /** Spawn this MCP server in the sandbox container. The process binds to
     *  127.0.0.1:port using its built-in SSE transport, and OMA routes the
     *  existing HTTP-based MCP tool wiring at it. Lets us host stdio-only
     *  third-party MCP servers without a separate gateway. */
    stdio?: {
      command: string;             // e.g. "uvx"
      args?: string[];             // e.g. ["my-mcp-server", "--transport", "sse", "--port", "8765"]
      env?: Record<string, string>;
      port: number;                // port the server listens on inside the sandbox
      sse_path?: string;           // default "/sse"
      ready_timeout_ms?: number;   // default 60000 — how long to wait for the port to bind
    };
  }>;
  skills?: Array<{ skill_id: string; type: string; version?: string }>;
  callable_agents?: Array<{ type: "agent"; id: string; version?: number }>;
  /**
   * Optional auxiliary model used by tools for in-process LLM work
   * (e.g. web_fetch summarization). Same shape as `model`.
   * When unset, tools that would benefit from summarization fall back to
   * returning raw content. Set this to opt into compressed tool results.
   */
  aux_model?: string | { id: string; speed?: "standard" | "fast" };
  harness?: string;
  /**
   * How a subscription engine (claude-agent-sdk, codex-sdk) gets its tools.
   * OMA-only, rides the `_oma` wire envelope. Unset = "native".
   *   native  — the vendor CLI's own tools, where the engine allows them.
   *   bridged — vendor built-ins off; every tool is an engine tool (policy-
   *             checked, run in the session's sandbox) served through the
   *             loopback MCP bridge.
   * A session may switch to an SDK engine (`session.metadata.harness`) only
   * when the agent is "bridged" or lists the engine in `allowed_harnesses`.
   */
  sdk_tools?: SdkToolsMode;
  /**
   * Engines a session of this agent may switch to through
   * `session.metadata.harness`. OMA-only (`_oma`). Unset: the agent's own
   * harness, the non-SDK harnesses, and the SDK engines when `sdk_tools`
   * is "bridged".
   */
  allowed_harnesses?: string[];
  /**
   * How hard the model should reason on this agent's turns
   * (low|medium|high|xhigh|max; legacy "instant" still accepted). Unset =
   * "medium". See ./reasoning for the per-provider mapping. A session can
   * override it via `session.metadata.reasoning_level`. Honored by the
   * DefaultHarness, pi and codex-sdk; claude-agent-sdk maps it to the
   * SDK's effort option.
   */
  reasoning_level?: ReasoningLevel;
  /**
   * Cross-session memory. OMA-only, rides the `_oma` wire envelope like
   * harness / reasoning_level, and is snapshotted onto sessions like every
   * other config field.
   *   off      — no agent store attached; each session starts blank. An
   *              explicit "off" is a user decision: the platform never
   *              auto-enables over it.
   *   shared   — one store per agent (`store_id`), attached read-write to
   *              every new working session at /mnt/memory/<store name>/.
   *   per_user — one store per (agent, calling principal), provisioned
   *              lazily at session start.
   * Unset = off, but still eligible for the automatic enable that happens
   * when the agent gets its first ambient rule (each firing is a fresh
   * session, so memory is the only continuity).
   */
  memory?: AgentMemoryConfig;
  /**
   * MCP tool-definition loading (see McpToolLoading). OMA-only, rides the
   * `_oma` wire envelope. Unset = "auto".
   */
  mcp_tool_loading?: McpToolLoading;
  /**
   * What the session's vaults contribute to its MCP servers. OMA-only,
   * rides the `_oma` wire envelope.
   *   declared — (default) vault credentials only AUTHENTICATE the agent's
   *              declared `mcp_servers` (plus any server an integration
   *              injects for the session); a login in an attached vault
   *              never adds tools on its own.
   *   all      — legacy: every active mcp_oauth / static_bearer /
   *              composio_mcp credential in the session's vaults also
   *              becomes a session MCP server (a Composio credential is
   *              skipped when a Composio server is already declared).
   */
  vault_mcp_servers?: VaultMcpServersMode;
  /**
   * SESSION-SNAPSHOT-ONLY enrichment — never present on live agent rows.
   * The access policy resolved from the agent's permission grants at
   * session-create time and pinned into the session's agent_snapshot (the
   * same enrichment pattern as the Slack signal-protocol system append and
   * console-injected mcp_servers). Enforcement reads it wherever the
   * snapshot flows: buildTools() filters the DefaultHarness tool dict, the
   * claude-agent-sdk harness compiles it to SDK options. Mid-session grant
   * edits never affect a running session — by design (snapshot determinism).
   */
  effective_policy?: import("./policy").EffectivePolicy;
  /**
   * When set, agent runs on a user-registered local ACP runtime instead of
   * OMA's cloud SessionDO loop. `harness` MUST be "acp-proxy" for this to
   * take effect; SessionDO routes the AcpProxyHarness which proxies via the
   * RuntimeRoom DO addressed by `runtime_id` to the daemon, which spawns the
   * ACP child identified by `acp_agent_id` (matching KNOWN_ACP_AGENTS).
   */
  runtime_binding?: {
    runtime_id: string;
    acp_agent_id: string;
    /**
     * Skill ids the user wants HIDDEN from this agent's ACP child. Default
     * (omitted / empty) = all locally-detected skills allowed. Each id matches
     * a skill the daemon reported in the runtime hello manifest's
     * `local_skills[acp_agent_id]`. Daemon enforces by NOT symlinking the
     * blocked dir into spawn cwd's CLAUDE_CONFIG_DIR.
     */
    local_skill_blocklist?: string[];
  };
  description?: string;
  metadata?: Record<string, unknown>;
  /**
   * Opt-in registry of prompt IDs (managed by appendable-prompts subsystem)
   * to inject as additional system prompt segments at session/turn start.
   * Resolved by session-do at init; empty/missing = no extra segments.
   */
  appendable_prompts?: string[];
  /**
   * Opt-in built-in delegation tool. When true, the harness exposes a
   * `general_subagent(task)` tool that spawns a generic sub-agent thread
   * (reserved id "general"). The sub-agent inherits this agent's model
   * + sandbox, runs with a generic system prompt + a safe built-in tool
   * subset, and cannot delegate further. Bypasses the `callable_agents`
   * roster — useful for one-off task delegation without managing a
   * dedicated sub-agent definition.
   */
  enable_general_subagent?: boolean;
  version: number;
  created_at: string;
  updated_at?: string;
  archived_at?: string;
}

// --- Environment ---

export interface EnvironmentConfig {
  /** Always `"environment"` on the wire — Anthropic SDK uses this discriminator
   *  to recognize the resource type. Optional so existing internal callers that
   *  construct EnvironmentConfig literals without the field still compile. */
  type?: "environment";
  id: string;
  name: string;
  description?: string;
  config: {
    type: string; // "cloud"
    packages?: {
      pip?: string[];
      npm?: string[];
      apt?: string[];
      cargo?: string[];
      gem?: string[];
      go?: string[];
    };
    networking?: {
      type: "unrestricted" | "limited";
      allowed_hosts?: string[];
      allow_mcp_servers?: boolean;
      allow_package_managers?: boolean;
    };
    /** Self-host runtime hints. The hosted Anthropic surface treats
     *  environments as provider-owned; Open Managed Agents uses this block
     *  to map an approved environment to a concrete sandbox backend. */
    sandbox?: {
      provider?: string;
      image?: string;
      workdir?: string;
      ephemeral?: boolean;
      bootstrap_tools?: boolean;
      bootstrap_apt_packages?: string[];
      max_file_bytes?: number;
      /** `session` (default): one sandbox per session, discarded at the
       *  end. `agent`: one persistent "agent machine" shared by every
       *  session of the agent. Node supports Daytona only and rejects
       *  other providers for agent scope. */
      scope?: "agent" | "session";
      /** Run a Chromium inside the agent machine and expose it to
       *  the agent's browser tools + the console live view. Defaults to
       *  true in agent scope; ignored in session scope. */
      browser?: boolean;
      /** Enable Daytona desktop, headed Chromium, and authenticated VNC. */
      desktop?: boolean;
      /** Minutes of inactivity before the agent machine auto-stops
       *  (Daytona autoStopInterval). Default 30. */
      idle_stop_minutes?: number;
      /** Named Daytona snapshot to boot the machine from instead of
       *  `image`. When set, `image`/resources are not sent to Daytona. */
      snapshot?: string;
      /** Reserved; nothing reads it. SDK harnesses run their tools on the
       *  agent computer through the loopback bridge (see `sdk_tools`). */
      sdk_mode?: "tools" | "tools_only" | "off";
    };
    /** Default memory stores mounted whenever a session uses this
     *  environment. Session-level resources can still add or override
     *  these mounts for a specific session. */
    memory?: {
      stores?: Array<{
        id?: string;
        store_id?: string;
        memory_store_id?: string;
        name?: string;
        access?: "read_write" | "read_only";
        instructions?: string;
      }>;
    };
    /** Environment resources that should be attached by default. */
    resources?: {
      outputs?: boolean;
      memory_stores?: Array<{
        id?: string;
        store_id?: string;
        memory_store_id?: string;
        name?: string;
        access?: "read_write" | "read_only";
        instructions?: string;
      }>;
    };
    /** Free-form Dockerfile body — RUN/COPY/ENV lines only. Required
     *  when `image_strategy === "dockerfile"`. The platform PREPENDS
     *  `FROM openma/sandbox-base:latest` and REJECTS user-supplied
     *  FROM/WORKDIR/USER/ENTRYPOINT/CMD (it owns those to keep the
     *  harness runtime hooks intact). */
    dockerfile?: string;
  };
  metadata?: Record<string, unknown>;
  created_at: string;
  updated_at?: string;
  archived_at?: string;
}

// --- Session ---

export type SessionStatus = "idle" | "running" | "rescheduling" | "terminated";

export interface SessionMeta {
  /** Always `"session"` on the wire — Anthropic SDK uses this discriminator
   *  to recognize the resource type. Optional so existing internal callers
   *  that build SessionMeta literals without the field still compile. */
  type?: "session";
  id: string;
  agent_id: string;
  environment_id: string;
  title: string;
  status: SessionStatus;
  metadata?: Record<string, unknown>;
  vault_ids?: string[];
  archived_at?: string;
  updated_at?: string;
  created_at: string;
}

// --- Content Blocks ---

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ImageBlock {
  type: "image";
  source: {
    type: "base64" | "url" | "file";
    media_type?: string; // e.g. "image/jpeg", "image/png", "image/gif", "image/webp"
    data?: string;       // base64 data (when type=base64)
    url?: string;        // URL (when type=url)
    file_id?: string;    // reference to uploaded file (when type=file)
  };
}

export interface DocumentBlock {
  type: "document";
  source: {
    type: "base64" | "url" | "file" | "text";
    media_type?: string; // e.g. "application/pdf", "text/plain"
    data?: string;       // base64 data or plain text content
    url?: string;        // URL (when type=url)
    file_id?: string;    // reference to uploaded file (when type=file)
  };
  title?: string;        // optional document title
  context?: string;      // optional context about the document
  citations?: { enabled: boolean }; // optional citation support
}

export type ContentBlock = TextBlock | ImageBlock | DocumentBlock;

// --- Event Base ---

export interface EventBase {
  id?: string;
  processed_at?: string;
  /**
   * Optional causal predecessor in the product domain. v1-additive
   * (docs/trajectory-v1-spec.md "Causality"): existing data without this
   * field stays valid; consumers must not require it. Conventions:
   *   agent.tool_result.parent_event_id            → agent.tool_use.id
   *   agent.thread_message_received.parent_event_id → agent.thread_message_sent.id
   *   outcome.evaluation_end.parent_event_id        → agent.message.id evaluated
   *   user.message (wakeup).parent_event_id         → span.wakeup_scheduled.id
   * Other event types may set it where the relationship is unambiguous.
   */
  parent_event_id?: string;
  /**
   * Free-form harness/platform metadata. Wire-compatible extension point —
   * existing consumers ignore unknown fields. Use to namespace harness-emitted
   * sub-types without inventing new top-level event types (which would break
   * the wire format). Convention: include `harness: "<harness-name>"` plus
   * a `kind: "..."` discriminator inside.
   *
   * Example: a custom RAG marker reuses `user.message` as wire type and
   * tags `metadata: { harness: "rag", kind: "chunk", chunk_id: "..." }`.
   */
  metadata?: Record<string, unknown>;
}

// --- Session Events ---

export interface UserMessageEvent extends EventBase {
  type: "user.message";
  content: ContentBlock[];
}

export interface UserInterruptEvent extends EventBase {
  type: "user.interrupt";
}

export interface UserToolConfirmationEvent extends EventBase {
  type: "user.tool_confirmation";
  tool_use_id: string;
  result: "allow" | "deny";
  deny_message?: string;
}

export interface UserCustomToolResultEvent extends EventBase {
  type: "user.custom_tool_result";
  custom_tool_use_id: string;
  content: ContentBlock[];
  is_error?: boolean;
}

export interface AgentMessageEvent extends EventBase {
  type: "agent.message";
  content: ContentBlock[];
  /** Identifier shared with the in-flight stream events
   *  (`agent.message_chunk` / `_stream_start` / `_stream_end`) that
   *  produced this final committed message. Clients group all four
   *  event types by this id to render a single message. Set when the
   *  message came from a streaming step (the common case); legacy /
   *  non-streamed messages may omit it. */
  message_id?: string;
  /** See AgentToolUseEvent.model_request_start_id. */
  model_request_start_id?: string;
  /** Set by the harness on the reply that ENDS its model loop: the last
   *  text of a step with no tool calls, non-empty, written once the whole
   *  step is known. Crash recovery finalizes a turn from the log only when
   *  this is present (docs/durable-execution.md). Absent = not known final. */
  step_final?: boolean;
}

export interface AgentMessageStreamStartEvent extends EventBase {
  type: "agent.message_stream_start";
  message_id: string;
}

/** A token-level delta emitted while an LLM step's text is being
 *  generated. NOT persisted to the events log (`runtime.broadcastChunk`
 *  bypasses `history.append`); only broadcast over WS/SSE and buffered
 *  in the streams table for restart recovery. Clients append `delta` to
 *  the in-progress text for `message_id`; once the matching
 *  `agent.message` (same id) lands, replace the in-progress text with
 *  the final canonical content. */
export interface AgentMessageChunkEvent extends EventBase {
  type: "agent.message_chunk";
  message_id: string;
  delta: string;
}

export interface AgentMessageStreamEndEvent extends EventBase {
  type: "agent.message_stream_end";
  message_id: string;
  /** completed = LLM finished cleanly. aborted = explicit abort
   *  (user.interrupt or harness retry). interrupted = recovery scan on
   *  cold start detected the runtime was killed mid-stream. */
  status: "completed" | "aborted" | "interrupted";
  error_text?: string;
}

/** Live thinking-block streaming. Anthropic's extended-thinking can sit
 *  for 5–30s before the canonical `agent.thinking` lands; these
 *  lifecycle + delta events let the client render reasoning as it
 *  arrives. NOT persisted to the events log — only `agent.thinking`
 *  with the same `thinking_id` is canonical history. */
export interface AgentThinkingStreamStartEvent extends EventBase {
  type: "agent.thinking_stream_start";
  thinking_id: string;
}

export interface AgentThinkingChunkEvent extends EventBase {
  type: "agent.thinking_chunk";
  thinking_id: string;
  delta: string;
}

export interface AgentThinkingStreamEndEvent extends EventBase {
  type: "agent.thinking_stream_end";
  thinking_id: string;
  status: "completed" | "aborted" | "interrupted";
}

/** Live tool-input streaming. `tool_use_id` is the same id the eventual
 *  `agent.tool_use` / `agent.mcp_tool_use` / `agent.custom_tool_use`
 *  carries, so the client can swap the in-flight bubble for the
 *  canonical tool widget once the model commits the call. NOT persisted. */
export interface AgentToolUseInputStreamStartEvent extends EventBase {
  type: "agent.tool_use_input_stream_start";
  tool_use_id: string;
  tool_name?: string;
}

export interface AgentToolUseInputChunkEvent extends EventBase {
  type: "agent.tool_use_input_chunk";
  tool_use_id: string;
  delta: string;
}

export interface AgentToolUseInputStreamEndEvent extends EventBase {
  type: "agent.tool_use_input_stream_end";
  tool_use_id: string;
  status: "completed" | "aborted" | "interrupted";
}

export interface AgentThinkingEvent extends EventBase {
  type: "agent.thinking";
  /** Reasoning text emitted by the model. Must be preserved verbatim when
   *  reconstructing assistant turns — some providers validate cryptographic
   *  signatures and reject modified blocks; others require thinking blocks
   *  in history to keep planning context. */
  text?: string;
  /** Provider-specific metadata round-tripped with the reasoning. For
   *  Anthropic: { anthropic: { signature: "...", redactedData: "..." } }.
   *  Other providers may store opaque token IDs. Pass through verbatim. */
  providerOptions?: Record<string, unknown>;
  /** Same id as the matching `agent.thinking_chunk` /
   *  `_stream_start` / `_stream_end` events. Lets the renderer swap the
   *  in-flight reasoning bubble for the canonical event. Set when the
   *  thinking came from a streaming step; legacy/non-streamed
   *  thinking events may omit it. */
  thinking_id?: string;
  /** See AgentToolUseEvent.model_request_start_id. */
  model_request_start_id?: string;
}

/**
 * Crash-recovery class of a tool call (docs/durable-execution.md):
 *   idempotent  — read-only / safe to repeat; recovery may re-execute it.
 *   side_effect — may have changed external state; never auto-repeated.
 *   client      — executed by the client (custom tools) or awaiting user
 *                 confirmation; the server never fabricates its result.
 */
export type ToolExecutionClass = "idempotent" | "side_effect" | "client";

export interface AgentCustomToolUseEvent extends EventBase {
  type: "agent.custom_tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** Durable-execution metadata (see docs/durable-execution.md). Stamped
   *  by the default harness on write-ahead tool calls. `idempotency_key` =
   *  `${session_id}:${tool_use_id}` — stable across retries/recovery so
   *  tool backends can dedupe. `execution_class` drives crash recovery:
   *  `idempotent` calls may be re-executed, `side_effect` calls get an
   *  "outcome unknown" error result, `client` calls wait for the client. */
  idempotency_key?: string;
  execution_class?: ToolExecutionClass;
  /** Id of the `span.model_request_start` of the model step that produced
   *  this event. Lets the history projection keep one step's content in a
   *  single assistant message even when tool results were persisted
   *  between that step's tool calls (write-ahead execution). */
  model_request_start_id?: string;
}

export interface AgentToolUseEvent extends EventBase {
  type: "agent.tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
  evaluated_permission?: "allow" | "ask";
  /** Durable-execution metadata (see docs/durable-execution.md). Stamped
   *  by the default harness on write-ahead tool calls. `idempotency_key` =
   *  `${session_id}:${tool_use_id}` — stable across retries/recovery so
   *  tool backends can dedupe. `execution_class` drives crash recovery:
   *  `idempotent` calls may be re-executed, `side_effect` calls get an
   *  "outcome unknown" error result, `client` calls wait for the client. */
  idempotency_key?: string;
  execution_class?: ToolExecutionClass;
  /** Id of the `span.model_request_start` of the model step that produced
   *  this event. Lets the history projection keep one step's content in a
   *  single assistant message even when tool results were persisted
   *  between that step's tool calls (write-ahead execution). */
  model_request_start_id?: string;
}

export interface AgentToolResultEvent extends EventBase {
  type: "agent.tool_result";
  tool_use_id: string;
  // string for text/JSON results; ContentBlock[] for multimodal results
  // (e.g. Read tool returning an image). When ContentBlock[] is used,
  // downstream consumers (UI, scorers, projections) should extract a
  // text representation if they only need text.
  content: string | ContentBlock[];
  /** True when the result reports a failure (e.g. a crash-recovery
   *  "outcome unknown" result). Mirrors Anthropic's tool_result.is_error. */
  is_error?: boolean;
}

export interface SessionRunningEvent extends EventBase {
  type: "session.status_running";
}

export interface SessionTerminatedEvent extends EventBase {
  type: "session.status_terminated";
  reason?: string;
}

export interface SessionStatusEvent extends EventBase {
  type: "session.status_idle";
  stop_reason?: {
    type: "end_turn" | "requires_action";
    event_ids?: string[];
    // requires_action sub-type for SDK routing
    action_type?: "tool_confirmation" | "custom_tool_result";
  };
}

export interface AgentMcpToolUseEvent extends EventBase {
  type: "agent.mcp_tool_use";
  id: string;
  mcp_server_name: string;
  name: string;
  input: Record<string, unknown>;
  /** "ask" when the call is parked for a user.tool_confirmation (the
   *  server's mcp_toolset is always_ask). */
  evaluated_permission?: "allow" | "ask";
  /** Durable-execution metadata (see docs/durable-execution.md). Stamped
   *  by the default harness on write-ahead tool calls. `idempotency_key` =
   *  `${session_id}:${tool_use_id}` — stable across retries/recovery so
   *  tool backends can dedupe. `execution_class` drives crash recovery:
   *  `idempotent` calls may be re-executed, `side_effect` calls get an
   *  "outcome unknown" error result, `client` calls wait for the client. */
  idempotency_key?: string;
  execution_class?: ToolExecutionClass;
  /** Id of the `span.model_request_start` of the model step that produced
   *  this event. Lets the history projection keep one step's content in a
   *  single assistant message even when tool results were persisted
   *  between that step's tool calls (write-ahead execution). */
  model_request_start_id?: string;
}

export interface AgentMcpToolResultEvent extends EventBase {
  type: "agent.mcp_tool_result";
  mcp_tool_use_id: string;
  content: string;
  is_error?: boolean;
}

export interface UserDefineOutcomeEvent extends EventBase {
  type: "user.define_outcome";
  /**
   * Server-minted on ingest, prefix `outc_`. Echoed back on the persisted
   * event so downstream `span.outcome_evaluation_*` events can name which
   * outcome they pertain to. AMA-spec compatible.
   */
  outcome_id?: string;
  description: string;
  /**
   * Rubric for the LLM-judge path. AMA accepts either inline text or a
   * pointer to an uploaded file.
   *
   * Back-compat: a bare string is treated as `{ type: "text", content }` —
   * old clients that pre-date this schema bump keep working.
   *
   * Mutually exclusive with `verifier`; at least one of the two is required.
   */
  rubric?: string | RubricSpec;
  /**
   * OMA superset over AMA: a deterministic / scriptable check. When set,
   * takes precedence over `rubric`. Wire shape mirrors @oma/eval-core
   * `RewardSpec` (script / verifiable / composite / reward_model). Typed
   * structurally here so api-types stays a leaf package.
   */
  verifier?: OutcomeVerifierSpec;
  max_iterations?: number; // default 3, max 20
}

/**
 * AMA outcome rubric union. The `file` variant resolves the rubric content
 * from the OMA Files API at outcome trigger time; the resolved text is
 * cached in session state so re-iteration doesn't re-fetch.
 */
export type RubricSpec =
  | { type: "text"; content: string }
  | { type: "file"; file_id: string };

/**
 * Wire shape of @oma/eval-core RewardSpec, restated here so api-types
 * stays a leaf (eval-core depends on api-types). Validation + dispatch
 * lives in eval-core; this type just keeps `user.define_outcome` typed
 * end-to-end.
 */
export interface OutcomeVerifierSpec {
  type: "script" | "verifiable" | "composite" | "reward_model" | "llm_judge";
  [key: string]: unknown;
}

/**
 * @deprecated Legacy spelling — emit `span.outcome_evaluation_end` instead.
 * Kept as a type alias so old persisted events parse, and rl/collector
 * keeps reading historical sessions. New emit sites use
 * `SpanOutcomeEvaluationEndEvent`.
 */
export interface OutcomeEvaluationEvent extends EventBase {
  type: "outcome.evaluation_end";
  result: "satisfied" | "needs_revision" | "max_iterations_reached" | "failed";
  iteration: number;
  feedback?: string;
}

export interface SessionErrorEvent extends EventBase {
  type: "session.error";
  error: string | {
    type: string;
    message: string;
    retry_status?: "retryable" | "non_retryable";
  };
}

/**
 * Non-fatal warning surfaced to the session event stream — distinct from
 * `session.error` (which implies the harness aborted). Used for things like
 * pre-session credential refresh failures that may degrade later tool calls
 * but don't block session start.
 */
export interface SessionWarningEvent extends EventBase {
  type: "session.warning";
  /** Short category for grouping in UI / metrics (e.g. "credential_refresh"). */
  source: string;
  /** Human-readable warning text shown in the console. */
  message: string;
  /** Optional structured detail for debugging (provider, vault, http status). */
  details?: Record<string, unknown>;
}

export interface SessionThreadCreatedEvent extends EventBase {
  type: "session.thread_created";
  session_thread_id: string;
  agent_id: string;
  agent_name: string;
}

export interface AgentThreadMessageEvent extends EventBase {
  type: "agent.thread_message";
  session_thread_id: string;
  content: ContentBlock[];
}

// Agent thread events (multi-agent)
export interface AgentThreadMessageSentEvent extends EventBase {
  type: "agent.thread_message_sent";
  to_thread_id: string;
  content: ContentBlock[];
}

export interface AgentThreadMessageReceivedEvent extends EventBase {
  type: "agent.thread_message_received";
  from_thread_id: string;
  content: ContentBlock[];
}

export interface AgentThreadContextCompactedEvent extends EventBase {
  type: "agent.thread_context_compacted";
  original_message_count: number;
  compacted_message_count: number;
  /**
   * The summary that REPLACES the compacted region in model context.
   * Persisted in the event so derive() doesn't recompute (recomputation
   * would produce different bytes each turn → cache busts).
   *
   * When present, eventsToMessages() (and any custom deriveModelContext)
   * MUST: drop all model-context events before this boundary, inject the
   * summary as a synthesized user message at the boundary, then expand
   * subsequent model-context events normally.
   *
   * Optional for backward compat: an event without `summary` is a pure
   * notification (UI signal), and derive falls back to "no compaction
   * happened" — i.e. it shows the full pre-boundary history. New events
   * emitted by DefaultHarness always include `summary`.
   */
  summary?: ContentBlock[];
  /**
   * Optional: the seq range in the events table that this boundary
   * replaces. Helps with debug / replay. Not required for derive
   * (derive walks events forward from the boundary).
   */
  replaced_range?: { start_seq: number; end_seq: number };
  /** Why compaction fired. Telemetry only. */
  trigger?: "auto" | "manual";
  /** Token count before compaction (best-effort estimate). Telemetry only. */
  pre_tokens?: number;
}

// Session events
export interface SessionRescheduledEvent extends EventBase {
  type: "session.status_rescheduled";
  reason?: string;
}

export interface SessionOutcomeEvaluatedEvent extends EventBase {
  type: "session.outcome_evaluated";
  outcome_id?: string;
  result: "satisfied" | "needs_revision" | "max_iterations_reached" | "failed" | "interrupted";
  iteration: number;
  feedback?: string;
  explanation?: string;
  usage?: { input_tokens: number; output_tokens: number };
  outcome_evaluation_start_id?: string;
}

export interface SessionThreadIdleEvent extends EventBase {
  type: "session.thread_idle";
  session_thread_id: string;
}

// Span events (observability)
export interface SpanModelRequestStartEvent extends EventBase {
  type: "span.model_request_start";
  model?: string;
}

/**
 * OMA extension (not in Anthropic's wire spec). Fires at the first chunk of a
 * model response, between span.model_request_start and span.model_request_end.
 * Lets the timeline split TTFT (start → first_token) from generation
 * (first_token → end). Pair via model_request_start_id, same as
 * span.model_request_end.
 */
export interface SpanModelFirstTokenEvent extends EventBase {
  type: "span.model_first_token";
  model?: string;
  model_request_start_id?: string;
}

export interface SpanModelRequestEndEvent extends EventBase {
  type: "span.model_request_end";
  model?: string;
  /** Event id of the matching span.model_request_start. Mirrors the
   *  Anthropic Managed Agents wire field — explicit pairing instead of
   *  positional/FIFO matching. Optional for backwards compat with older
   *  events written before this field landed. */
  model_request_start_id?: string;
  /** Upstream provider's response id (Anthropic's `msg_01...`, OpenAI's
   *  `chatcmpl-...`, etc.). Useful for tracing back to provider dashboards
   *  / logs when investigating a specific call. */
  provider_response_id?: string;
  model_usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  /** Why the model stopped: "stop" | "length" | "content-filter" | "tool-calls" | "error" | "aborted" | "other".
   *  Surfaces silent terminations (e.g. provider returns finish_reason="stop"
   *  with empty text mid-task) for debugging incomplete agent runs. */
  finish_reason?: string;
  /** Length of the final assistant text (may be 0 even when finish_reason="stop").
   *  Helps spot the case where the model claims to be done but emits no text. */
  final_text_length?: number;
  /** True if the model returned an error. Mirrors Anthropic's is_error wire field. */
  is_error?: boolean;
  /** Error message when is_error=true. Truncated to 500 chars. */
  error_message?: string;
  /** R2 key under FILES_BUCKET pointing to the persisted full
   *  request/response body for this provider call. Computable from
   *  session_id + this event's `id` at read time
   *  (`t/{tenant}/sessions/{sid}/llm/{event_id}.json`); surfaced here
   *  so consumers don't have to know the layout. Absent when the
   *  per-tenant or per-env LLM logging flag (LLM_LOGS_DISABLED=1) is
   *  off. Read via GET /v1/sessions/:id/llm-calls/:event_id. */
  body_r2_key?: string;
}

export interface SpanOutcomeEvaluationStartEvent extends EventBase {
  type: "span.outcome_evaluation_start";
  /** AMA-spec: which outcome this iteration belongs to. Optional for
   *  back-compat — pre-Phase-4 events lack it. */
  outcome_id?: string;
  /** 0-indexed revision counter. AMA: `0` = first evaluation, `1` = first
   *  re-evaluation after revision, etc. Pre-Phase-4 emitters used 1-indexed;
   *  consumers should treat both as monotonic counters when comparing. */
  iteration: number;
}

// Compaction summarize call — distinct span type so dashboards can attribute
// summarize cost separately from main-loop model calls. Same shape as
// SpanModelRequest{Start,End}.
export interface SpanCompactionSummarizeStartEvent extends EventBase {
  type: "span.compaction_summarize_start";
  model?: string;
}

export interface SpanCompactionSummarizeEndEvent extends EventBase {
  type: "span.compaction_summarize_end";
  model?: string;
  model_usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  finish_reason?: string;
  final_text_length?: number;
}

export interface SpanOutcomeEvaluationOngoingEvent extends EventBase {
  type: "span.outcome_evaluation_ongoing";
  /** AMA-spec: which outcome this heartbeat belongs to. Optional for
   *  back-compat. */
  outcome_id?: string;
  /** 0-indexed iteration this heartbeat belongs to. Optional — heartbeats
   *  may fire before the start span has the iteration cemented. */
  iteration?: number;
}

export interface SpanOutcomeEvaluationEndEvent extends EventBase {
  type: "span.outcome_evaluation_end";
  /** AMA-spec: matches the parent `span.outcome_evaluation_start.id`.
   *  Optional for back-compat. */
  outcome_evaluation_start_id?: string;
  /** AMA-spec: which outcome this verdict belongs to. Optional for
   *  back-compat. */
  outcome_id?: string;
  /**
   * Verdict enum, AMA-aligned (5 values):
   *   - `satisfied` — rubric met, session transitions to idle
   *   - `needs_revision` — agent gets the explanation back, starts a new
   *     iteration cycle
   *   - `max_iterations_reached` — terminal, no further evaluation cycles
   *   - `failed` — verifier threw / returned malformed score / rubric
   *     fundamentally doesn't match the task
   *   - `interrupted` — `user.interrupt` arrived mid-evaluation; only
   *     emitted if the matching `span.outcome_evaluation_start` had already
   *     fired
   */
  result:
    | "satisfied"
    | "needs_revision"
    | "max_iterations_reached"
    | "failed"
    | "interrupted";
  /** 0-indexed iteration this verdict applies to. */
  iteration: number;
  /** Human-readable rationale for the verdict. AMA names this
   *  `explanation`; pre-Phase-4 emitters used `feedback`. Both fields are
   *  populated on emit so old consumers keep working. */
  explanation?: string;
  /** @deprecated Use `explanation`. Kept on the wire for back-compat with
   *  consumers that haven't migrated. New emitters set both. */
  feedback?: string;
  /** AMA-spec grader token usage. Populated when the verifier reports it
   *  via `Score.metadata.usage` or by accumulating in-process LLM calls. */
  usage?: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

// Aux events — platform-internal LLM calls made on behalf of a tool
// (e.g. web_fetch summarization). Distinct from `span.model_request_*`,
// which track the main agent loop's model calls. These let consumers
// (cost dashboards, trajectory viewers) attribute aux usage separately.
export interface AuxModelCallEvent extends EventBase {
  type: "aux.model_call";
  /** Resolved model identifier (the agent's `aux_model.id` handle). */
  model_id: string;
  /** What the aux model was used for. Extensible — first user is "web_summarize". */
  task: "web_summarize" | string;
  /** Tool-use event that triggered this aux call (for trajectory linking). */
  parent_tool_use_id?: string;
  duration_ms: number;
  tokens: { input: number; output: number; cache_read?: number };
  status: "ok" | "failed";
  error?: string;
}

// AMA-spec pending-queue notifications. New under the dual-table refactor:
// turn-input events (user.message / user.tool_confirmation /
// user.custom_tool_result) live in `pending_events` between POST
// /v1/sessions/:id/events and drainEventQueue picking them up. These
// `system.*` frames let live consumers render an outbox section without
// polling /v1/sessions/:id/pending.
//
// Old SDK consumers don't filter on `system.*` so the new frames are
// silently ignored. New consumers (Console) listen for them to maintain
// a Map<event_id, pending_row> client-side.
export interface SystemUserMessagePendingEvent extends EventBase {
  type: "system.user_message_pending";
  /** Mirrors data.id of the queued event. */
  event_id: string;
  /** AUTOINCREMENT order within the pending_events queue. */
  pending_seq: number;
  /** Wall-clock ms when the event hit the queue. */
  enqueued_at: number;
  session_thread_id: string;
  /** The full canonical user.* event (so consumers that key on
   *  `user.message` can render content immediately). */
  event: SessionEvent;
}

export interface SystemUserMessagePromotedEvent extends EventBase {
  type: "system.user_message_promoted";
  event_id: string;
  /** May be absent when the row was promoted via the legacy backfill
   *  path (those rows never lived in `pending_events`). */
  pending_seq?: number;
  /** AUTOINCREMENT seq the row got in `events` at INSERT time. */
  seq?: number;
  /** ISO timestamp drain stamped at INSERT. */
  processed_at: string;
  session_thread_id: string;
}

export interface SystemUserMessageCancelledEvent extends EventBase {
  type: "system.user_message_cancelled";
  event_id: string;
  pending_seq: number;
  session_thread_id: string;
  cancelled_at: number;
}

// Access-control audit frames. `system.policy_pinned` lands once at session
// init recording the exact policy the session will enforce (grant lineage +
// rules). `system.policy_decision` records a concrete enforcement decision —
// in Phase 1 that's a tool filtered out of the model's tool dict by a deny
// rule (the model never sees it); ask-gate decisions join in Phase 4. Like
// other `system.*` frames, old SDK consumers ignore them silently.
export interface SystemPolicyPinnedEvent extends EventBase {
  type: "system.policy_pinned";
  agent_id: string;
  grant_id?: string;
  grant_version?: number;
  rules: import("./policy").PermissionRule[];
}

export interface SystemPolicyDecisionEvent extends EventBase {
  type: "system.policy_decision";
  tool_name: string;
  effect: import("./policy").PermissionEffect;
  /** Selector of the rule that decided; absent = default allow. */
  selector?: string;
  reason?: string;
}

// Agent-initiated credential request. Emitted when the agent calls its
// `request_access` tool because a service it needs (Gmail, GitHub, a CRM…)
// has no connected account / vault credential. Live consumers (Console)
// render a connect card: one click opens the provider OAuth popup via the
// existing Composio link flow, and on completion the console appends a
// user.message telling the agent access is granted. The event is a request
// record, not a grant — credentials only ever move through the vault flow.
export interface SystemAccessRequestEvent extends EventBase {
  type: "system.access_request";
  /** Unique request id (also used by the UI to dedupe cards). */
  request_id: string;
  /** Toolkit/service slug, e.g. "gmail", "github", "hubspot". */
  service: string;
  /** Agent-provided one-liner shown to the user under the card title. */
  reason: string;
  /** Whether the tenant has a Composio key configured — when false the
   *  card routes the user to Apps → Connect Composio first. */
  composio_configured?: boolean;
  /** Set when the requested service matched one of the agent's own URL MCP
   *  servers by name — the card then runs the vault MCP OAuth flow against
   *  this URL instead of the Composio connected-account flow. */
  mcp_server_url?: string;
  /** For MCP OAuth servers WITHOUT Dynamic Client Registration (Slack,
   *  GitHub…): the one-time OAuth-app registration the tenant must do
   *  before the popup can work. `configured:false` → the console renders
   *  the guided setup (steps, manifest, Client ID/Secret form) instead of
   *  a Connect button that dead-ends. */
  oauth_app?: OAuthAppRequirement;
}

export interface OAuthAppRequirement {
  required: boolean;
  configured: boolean;
  source?: "tenant" | "env";
  label: string;
  issuer: string;
  callback_uri: string;
  env: { client_id: string; client_secret: string };
  docs_url?: string;
  setup_steps: string[];
  manifest?: Record<string, unknown>;
}

// Server-recorded grant for a prior system.access_request. Emitted by the
// vault MCP OAuth callback (when the connect card passed session_id +
// request_id) right after the credential is persisted — durable proof that
// the request was satisfied, independent of the browser popup → card
// handoff. Consumers render the matching request card as "Connected" and
// ignore it otherwise.
export interface SystemAccessGrantedEvent extends EventBase {
  type: "system.access_granted";
  /** request_id of the system.access_request this satisfies. */
  request_id: string;
  /** Service slug from the original request (e.g. "sentry"). */
  service: string;
  /** Vault the credential landed in. */
  vault_id?: string;
  mcp_server_url?: string;
}

// Setup found a working login for one of the agent's MCP servers in the
// workspace's vaults and attached that vault instead of posting a connect
// card. Consumers show which vault the agent got, with a way to switch
// account; a later system.access_granted with this request_id means the user
// did. Carries names only — credentials never appear in events.
export interface SystemSavedLoginAttachedEvent extends EventBase {
  type: "system.saved_login_attached";
  /** Matched by the system.access_granted a Switch account flow records. */
  request_id: string;
  service: string;
  mcp_server_url: string;
  vault_id: string;
  vault_name: string;
  /** Names the new vault a Switch account flow saves into. */
  agent_name: string;
  /** False for logins OAuth can't replace (API keys, Composio): manage those
   *  in the vault. */
  can_switch: boolean;
}

// Agent-created ambient rule. Emitted alongside the create_ambient_rule
// tool result so live consumers (Console) render the new standing rule as a
// card — cadence, wake mode, opening prompt, first wake — instead of a raw
// tool-result blob. Like other system.* frames, old consumers ignore it.
export interface SystemAmbientRuleCreatedEvent extends EventBase {
  type: "system.ambient_rule_created";
  rule_id: string;
  name: string;
  description?: string;
  cron?: string;
  timezone?: string;
  wake_mode: string;
  /** Opening user message each spawned session receives. */
  prompt?: string;
  next_wake_at?: string;
}

// Agent memory switched on from inside a session — by the setup agent's
// enable_memory tool, or automatically when an ambient rule is created on
// an agent that never had memory configured. Presentation frame like
// system.ambient_rule_created: the console renders a small card so the user
// sees memory is on and which store holds it; old consumers ignore it.
export interface SystemMemoryEnabledEvent extends EventBase {
  type: "system.memory_enabled";
  mode: AgentMemoryMode;
  store_id?: string;
  store_name?: string;
  /** What turned it on. */
  source: "setup" | "ambient_rule";
  /** False when memory was already on (idempotent re-enable). */
  newly_enabled: boolean;
}

// Agent-initiated skill acquisition. Emitted when the agent calls its
// request_skill tool ("this task needs the xlsx skill"). The console
// renders an attach card showing provenance + scan status; approval runs
// install-if-needed (quarantine-enforced) + attaches to the agent + injects
// the skill into the running session. Same proposes/ratifies split as
// access requests: the event is a request record, never an attachment.
export interface SystemSkillRequestEvent extends EventBase {
  type: "system.skill_request";
  request_id: string;
  agent_id: string;
  /** Normalized skill name the agent asked for. */
  skill_name: string;
  reason: string;
  /** Set when the name matched an installed tenant skill. */
  skill_id?: string;
  /** Set when the name matched a curated catalog entry (import source). */
  catalog_source?: string;
  /** installed | catalog | unknown — what the card should offer. */
  resolution: "installed" | "catalog" | "unknown";
  description?: string;
}

/**
 * Internal pending-queue marker: resume an agent turn that was interrupted
 * by a process crash / DO eviction, continuing from the durable event log
 * (completed tool results are NOT re-run; the user message is NOT
 * re-appended). Enqueued by the runtime's stale-turn recovery, promoted
 * into the log like any queued event for auditability. Not part of the
 * model context. See docs/durable-execution.md.
 */
export interface SystemTurnResumeEvent extends EventBase {
  type: "system.turn_resume";
  reason: string;
  /** Turn id (sessions.turn_id) of the interrupted turn, when known. */
  interrupted_turn_id?: string;
  /** 1-based count of auto-resumes since the last user.message. */
  attempt: number;
  session_thread_id?: string;
}

export type SessionEvent =
  | UserMessageEvent
  | UserInterruptEvent
  | UserToolConfirmationEvent
  | UserCustomToolResultEvent
  | UserDefineOutcomeEvent
  | AgentMessageEvent
  | AgentMessageStreamStartEvent
  | AgentMessageChunkEvent
  | AgentMessageStreamEndEvent
  | AgentThinkingStreamStartEvent
  | AgentThinkingChunkEvent
  | AgentThinkingStreamEndEvent
  | AgentToolUseInputStreamStartEvent
  | AgentToolUseInputChunkEvent
  | AgentToolUseInputStreamEndEvent
  | AgentThinkingEvent
  | AgentCustomToolUseEvent
  | AgentToolUseEvent
  | AgentToolResultEvent
  | AgentMcpToolUseEvent
  | AgentMcpToolResultEvent
  | AgentThreadMessageEvent
  | AgentThreadMessageSentEvent
  | AgentThreadMessageReceivedEvent
  | AgentThreadContextCompactedEvent
  | OutcomeEvaluationEvent
  | SessionRunningEvent
  | SessionRescheduledEvent
  | SessionTerminatedEvent
  | SessionStatusEvent
  | SessionErrorEvent
  | SessionWarningEvent
  | SessionOutcomeEvaluatedEvent
  | SessionThreadCreatedEvent
  | SessionThreadIdleEvent
  | SpanModelRequestStartEvent
  | SpanModelFirstTokenEvent
  | SpanModelRequestEndEvent
  | SpanOutcomeEvaluationStartEvent
  | SpanOutcomeEvaluationOngoingEvent
  | SpanOutcomeEvaluationEndEvent
  | SpanCompactionSummarizeStartEvent
  | SpanCompactionSummarizeEndEvent
  | AuxModelCallEvent
  | SystemUserMessagePendingEvent
  | SystemUserMessagePromotedEvent
  | SystemUserMessageCancelledEvent
  | SystemPolicyPinnedEvent
  | SystemPolicyDecisionEvent
  | SystemAccessRequestEvent
  | SystemAccessGrantedEvent
  | SystemSavedLoginAttachedEvent
  | SystemAmbientRuleCreatedEvent
  | SystemMemoryEnabledEvent
  | SystemSkillRequestEvent
  | SystemTurnResumeEvent;

/**
 * Event types defined by Anthropic's Managed Agents spec — what their
 * official SDK's closed `BetaManagedAgentsStreamSessionEvents` discriminator
 * union accepts. Anything outside this set is an OMA extension and gated
 * behind `?include=chunks` on the session SSE endpoint so wire-compat
 * consumers (the official Anthropic SDK against an OMA server) get a clean
 * stream by default.
 *
 * Source of truth: `BetaManagedAgentsStreamSessionEvents` in
 * `anthropic-sdk-python` at
 * src/anthropic/types/beta/sessions/beta_managed_agents_stream_session_events.py.
 *
 * Includes `session.deleted` for forward-compat — Anthropic emits it but we
 * don't yet; when we add it the allowlist already covers it.
 */
export const SPEC_EVENT_TYPES: ReadonlySet<string> = new Set([
  // User events
  "user.message",
  "user.interrupt",
  "user.custom_tool_result",
  "user.tool_confirmation",
  "user.define_outcome",
  // Agent events
  "agent.message",
  "agent.thinking",
  "agent.tool_use",
  "agent.tool_result",
  "agent.mcp_tool_use",
  "agent.mcp_tool_result",
  "agent.custom_tool_use",
  "agent.thread_message_received",
  "agent.thread_message_sent",
  "agent.thread_context_compacted",
  // Session events
  "session.status_running",
  "session.status_idle",
  "session.status_rescheduled",
  "session.status_terminated",
  "session.error",
  "session.thread_created",
  "session.thread_status_running",
  "session.thread_status_idle",
  "session.thread_status_terminated",
  "session.thread_status_rescheduled",
  "session.deleted",
  // Span events
  "span.model_request_start",
  "span.model_request_end",
  "span.outcome_evaluation_start",
  "span.outcome_evaluation_end",
  "span.outcome_evaluation_ongoing",
]);

/** True when `type` is in {@link SPEC_EVENT_TYPES}. Use this on the SSE
 *  broadcast path to drop OMA extension events when the consumer hasn't
 *  opted into `?include=chunks`. */
export function isSpecEvent(type: string): boolean {
  return SPEC_EVENT_TYPES.has(type);
}

/**
 * OMA agent setup-session event markers. When a newly-created agent runs its
 * first "setup" session, it refines its OWN harness; each change is broadcast
 * on `agent.message` (a spec event — passes the SSE filter, no wire-compat
 * break) tagged under `metadata`, per the {@link EventBase} metadata
 * convention, instead of a new top-level event type. Consumers key off
 * `metadata.harness === OMA_SETUP_HARNESS` plus `metadata.kind`:
 *   - harness_updated → `metadata.harness_config` (the refined harness) + `metadata.changed` (string[])
 */
export const OMA_SETUP_HARNESS = "oma_setup";
export const OMA_SETUP_KIND_HARNESS_UPDATED = "harness_updated";

// --- Vault ---

export interface VaultConfig {
  id: string;
  name: string;
  created_at: string;
  updated_at?: string;
  archived_at?: string;
}

// --- Credential ---

export interface CredentialAuth {
  type: "mcp_oauth" | "static_bearer" | "cap_cli" | "composio_mcp";
  // mcp_oauth / static_bearer / composio_mcp: match by MCP server URL
  mcp_server_url?: string;
  // mcp_oauth fields
  access_token?: string;
  refresh_token?: string;
  token_endpoint?: string;
  client_id?: string;
  client_secret?: string;
  expires_at?: string;           // ISO 8601, when access_token expires
  authorization_server?: string; // cached OAuth authorization server URL
  // static_bearer / cap_cli fields
  token?: string;
  // composio_mcp: Composio MCP uses x-api-key, while provider OAuth tokens
  // stay inside Composio. Prefer api_key_env="COMPOSIO_API_KEY"; api_key is
  // accepted for tenant-specific deployments and is stripped from API reads.
  api_key?: string;
  api_key_env?: string;
  composio_user_id?: string;
  composio_session_id?: string;
  composio_toolkits?: string[];
  /** toolkits.disable the router was created with (unlocked routers). */
  composio_disabled_toolkits?: string[];
  /** Values of composio_connected_accounts (kept for older readers). */
  composio_connected_account_ids?: string[];
  /** toolkit → connected account id the router session was created with
   *  (`connected_accounts`). Written only by provisioning code that really
   *  bound them, so its absence marks a router of unknown binding. */
  composio_connected_accounts?: Record<string, string>;
  composio_auth_config_ids?: string[];
  /** toolkit → auth config the router session was created with
   *  (`auth_configs`) — passed back on every re-provision so custom auth
   *  configs (e.g. X/twitter) survive. */
  composio_auth_configs?: Record<string, string>;
  /** Router URLs this credential replaced on re-provision (newest first,
   *  bounded) — lets the MCP proxy route a session snapshot still holding
   *  an old router URL to its successor rather than any router. */
  composio_previous_mcp_server_urls?: string[];
  // Provider tag: when set, the outbound proxy can request a token refresh
  // via the integrations gateway (which holds the secrets needed to mint a
  // fresh token — e.g. GitHub App private key). Used to support short-lived
  // upstream tokens (GitHub installation tokens, ~1hr TTL).
  provider?: "github" | "linear";
  // cap_cli: inject credential when sandbox traffic matches a registered
  // cap CLI spec (gh, aws, kubectl, …). The token is held in main worker
  // and injected by the outbound proxy at HTTPS time — never enters the
  // sandbox container's process env. Replaces the old `command_secret`
  // type which injected tokens directly into subprocess env (leaky).
  cli_id?: string;                 // matches a cap.builtinSpecs cli_id (e.g. "gh", "aws")
  extras?: Record<string, string>; // mode-specific extra fields (e.g. AWS access_key_id)
}

export interface CredentialConfig {
  id: string;
  vault_id: string;
  display_name: string;
  auth: CredentialAuth;
  created_at: string;
  updated_at?: string;
  archived_at?: string;
}

// --- Memory Store ---

export interface MemoryStoreConfig {
  id: string;
  name: string;
  description?: string;
  created_at: string;
  updated_at?: string;
  archived_at?: string;
}

export interface MemoryItem {
  id: string;
  store_id: string;
  path: string;
  content: string;
  content_sha256?: string;
  size_bytes: number;
  created_at: string;
  updated_at?: string;
}

export interface MemoryVersion {
  id: string;
  memory_id: string;
  store_id: string;
  operation: "created" | "modified" | "deleted";
  path: string;
  content?: string;
  content_sha256?: string;
  size_bytes?: number;
  actor?: { type: string; id: string };
  created_at: string;
  redacted?: boolean;
}

// --- File ---

export interface FileRecord {
  id: string;
  type?: "file";
  filename: string;
  media_type: string;
  size_bytes: number;
  scope_id?: string;
  downloadable?: boolean;
  created_at: string;
}

// --- Session Resource ---

export interface SessionResource {
  id: string;
  session_id: string;
  // `env` is the canonical name for environment-variable resources. The
  // legacy alias `env_secret` is still accepted on writes (so older API
  // clients keep working) but is normalized to `env` before persistence.
  // The rename was intentional: there is no application-level encryption
  // on these values today (only Cloudflare's at-rest layer), and the
  // "secret" suffix was overpromising — see the type=text + mask toggle
  // in the New Session UI for the matching change.
  type: "file" | "memory_store" | "github_repository" | "github_repo" | "env" | "env_secret";
  file_id?: string;
  memory_store_id?: string;
  url?: string;
  repo_url?: string;
  checkout?: { type?: string; name?: string; sha?: string };
  name?: string;
  // authorization_token and value are NEVER stored in resource metadata
  // They go to separate KV keys: secret:{sessionId}:{resourceId}
  credential_id?: string;
  mount_path?: string;
  access?: "read_write" | "read_only";
  /**
   * Per-attachment guidance the agent receives alongside the store's
   * description. Anthropic-aligned: capped at 4096 characters. Replaces
   * the legacy `prompt` field name (hard cutover, no shim).
   */
  instructions?: string;
  created_at: string;
}

// --- Stored Event ---

export interface StoredEvent {
  seq: number;
  type: string;
  data: string; // JSON-serialized SessionEvent
  ts: string;
}
