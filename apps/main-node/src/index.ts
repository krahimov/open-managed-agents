import { IMessageOnboarding, sendblueEnabled } from "./lib/imessage-onboarding.js";
import { buildTelegramConnectRoutes } from "./lib/telegram-connect-routes.js";
import { TelegramOnboarding } from "./lib/telegram-onboarding.js";
import { ChannelKeyLinks, KEY_PAGE_PATH } from "./lib/channel-key-links.js";
import { DesktopGateway } from "./lib/desktop-gateway.js";
/**
 * apps/main-node — self-host Node entry for the Open Managed Agents API.
 *
 * Wiring file. ~280 lines: build services → mount route bundles from
 * @open-managed-agents/http-routes → start server. All route bodies live
 * in packages/http-routes; storage adapters in their respective packages
 * (agents-store, vaults-store, memory-store, etc.).
 */

import { randomBytes } from "node:crypto";
import { AgentMachineManager } from "@open-managed-agents/sandbox/machines/manager";
import { bootstrapAgentComputer, resolveAgentComputerBrowser } from "@open-managed-agents/sandbox/machines/browser";
import { createSandboxBrowserHarness } from "@open-managed-agents/browser-harness/sandbox";
import { NodeAgentMachineStore } from "./lib/agent-machine-store.js";
import { agentComputerOutputsAdapter } from "./lib/agent-computer-outputs.js";
import { computerBackupExecutor } from "./lib/agent-computer-backup.js";
import { agentComputerSpec, agentComputerEnabled, agentComputerBrowserEnabled, agentComputerPromptOptions } from "./lib/agent-computer-config.js";
import { buildAgentComputerRoutes } from "./lib/agent-computer-routes.js";
import { createAgentComputerCleanup } from "./lib/agent-computer-cleanup.js";
import { resolveDeploymentIdentity } from "./lib/deployment-identity.js";
import { SandboxSweeper, sandboxSweepConfigFromEnv, sandboxSweepCronFromEnv, sandboxSweepSqlLookups } from "./lib/sandbox-sweeper.js";

import { serve } from "@hono/node-server";
import { mountConsoleUi } from "./lib/console-static";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  createNodeLogger,
} from "@open-managed-agents/observability/logger/node";
import {
  createNodeMetricsRecorder,
  type NodeMetricsHandle,
} from "@open-managed-agents/observability/metrics/node";
import {
  createNodeTracer,
  type NodeTracerHandle,
} from "@open-managed-agents/observability/tracer/node";
import {
  requestMetrics,
  tracerMiddleware,
  setRootLogger,
  type Logger,
} from "@open-managed-agents/observability";
import {
  createBetterSqlite3SqlClient,
  createPostgresSqlClient,
  type SqlClient,
} from "@open-managed-agents/sql-client";
import {
  createSqliteAgentService,
  createSqliteAmbientRuleService,
  createSqlitePermissionGrantService,
} from "@open-managed-agents/agents-store";
import {
  createSqliteMemoryStoreService,
  r2Key,
  SqlMemoryRepo,
} from "@open-managed-agents/memory-store";
import { LocalFsBlobStore as MemoryLocalFsBlobStore } from "@open-managed-agents/memory-store/adapters/local-fs-blob";
import {
  S3BlobStore as FilesS3BlobStore,
  type BlobStore,
} from "@open-managed-agents/blob-store";
import { LocalFsBlobStore as FilesLocalFsBlobStore } from "@open-managed-agents/blob-store/adapters/local-fs";
import { createSqliteVaultService } from "@open-managed-agents/vaults-store";
import { createSqliteCredentialService } from "@open-managed-agents/credentials-store";
import { createSqliteSessionService } from "@open-managed-agents/sessions-store";
import { createSqliteFileService } from "@open-managed-agents/files-store";
import { createSqliteEvalRunService } from "@open-managed-agents/evals-store";
import {
  createSqliteEnvironmentService,
  EnvironmentNotFoundError,
  toEnvironmentConfig,
} from "@open-managed-agents/environments-store";
import {
  createSqliteModelCardService,
  ModelCardDuplicateModelIdError,
  ModelCardNotFoundError,
  type ModelCardRow,
} from "@open-managed-agents/model-cards-store";
import { toFileRecord } from "@open-managed-agents/files-store";
import { SqlEventLog } from "@open-managed-agents/event-log/sql";
import { sessionErrorAlreadyEmitted } from "@open-managed-agents/session-runtime";
import type { AgentConfig, CredentialConfig, EnvironmentConfig, SessionEvent, Trajectory } from "@open-managed-agents/shared";
import { generateEventId, extractTextFromContent, extractTraceFacts, composioPlatformKeyEnvFor, isComposioMcpUrl, mcpSessionContextHeaders, normalizeMcpServerUrl, vaultMcpServersMayAdd, withVaultMcpServers } from "@open-managed-agents/shared";
import type { TraceFacts, VaultMcpCredentialGroups } from "@open-managed-agents/shared";
import { DefaultHarness } from "@open-managed-agents/agent/harness/default-loop";
import { AcpHarness, disposeAcpChildren } from "./lib/acp-harness.js";
import { CodexSdkHarness, codexSdkToolsOn } from "./lib/codex-sdk-harness.js";
import { createSdkMemoryPort } from "./lib/sdk-harness-memory.js";
import {
  autoEnableMemoryForAmbientRule,
  buildAgentMemoryRoutes,
  buildAttachAgentMemory,
  describeAmbientMemory,
  enableAgentMemory,
  type AgentMemoryDeps,
  type AgentMemoryState,
  type EnableMemoryResult,
} from "./lib/agent-memory-mode.js";
import { MemoryPromptBuilder, createSessionMemoryContext } from "./lib/memory-prompt.js";
import { ClaudeAgentSdkHarness, claudeSdkToolsOn, isolatedClaudeEnv } from "./lib/claude-agent-sdk-harness.js";
import { createPublicFetch } from "./lib/public-fetch.js";
import type { PiHarness } from "@open-managed-agents/agent/harness/pi";
import {
  buildSetupPrompt,
  buildSetupTools,
  autoRequestAccessForNewServers,
  boundVaultId,
  preferVaults,
  withVaultBinding,
  attachGrantToAgent,
  describeSetupAccessStatus,
} from "./lib/setup-harness.js";
import { refreshSessionsAfterGraft } from "./lib/session-graft-refresh.js";
import { scopeAgentComposio, reconcileComposioScope, normalizeToolkitList, type ComposioScopeDeps } from "./lib/composio-agent-scope.js";
import { ALL_TOOLS, buildTools, getEnabledTools } from "@open-managed-agents/agent/harness/tools";
import { resolveModel, type ApiCompat } from "@open-managed-agents/agent/harness/provider";
import { composeSystemPrompt } from "@open-managed-agents/agent/harness/platform-guidance";
import type { HarnessContext } from "@open-managed-agents/agent/harness/interface";
import { nodeToMarkdown } from "@open-managed-agents/markdown/adapters/node";
import { applyBetterAuthSchema } from "@open-managed-agents/schema";
import { ensureSchema as ensureEventLogSchema } from "@open-managed-agents/event-log/sql";
import {
  buildAgentRoutes,
  buildVaultRoutes,
  listComposioToolkits,
  getComposioToolkit,
  listAllComposioConnectedAccounts,
  provisionComposioToolRouter,
  composioRouterAuth,
  selectComposioAccountBindings,
  isTenantScopedComposioUserId,
  rotateRouterCredential,
  routerCarryOver,
  ComposioRouterRefresher,
  buildSessionRoutes,
  buildDeploymentRoutes,
  buildPublicGatewayRoutes,
  buildMemoryRoutes,
  buildTenantRoutes,
  buildMeRoutes,
  buildApiKeyRoutes,
  buildEvalRoutes,
  buildIntegrationsRoutes,
  buildIntegrationsGatewayRoutes,
  type RouteServices,
  type ApiKeyStorage,
  type ApiKeyMeta,
  type ApiKeyRecord,
  type InstallProxyForwarder,
  mintApiKeyOnStorage,
  sha256Hex,
  handleFileUpload,
  resolveUploadMaxBytes,
  contentDispositionAttachment,
} from "@open-managed-agents/http-routes";
import {
  buildNodeRepos,
  SqlSlackInstallationRepo,
  SqlSlackPublicationRepo,
  SqlSlackAppRepo,
  WebCryptoAesGcm,
  CryptoIdGenerator,
  type NodeReposEnv,
} from "@open-managed-agents/integrations-adapters-node";
import {
  NodeInstallBridge,
  buildNodeProvidersForRequest,
} from "./lib/node-install-bridge.js";
import { OmaVaultResolver } from "@open-managed-agents/oma-cap-adapter";
import { NodeSessionRouter } from "./lib/node-session-router.js";
import { buildEvalSandboxFetcher } from "./lib/eval-sandbox-fetcher.js";
import {
  buildApprovalHistory,
  computeCapabilityStatement,
  EVIDENCE_ACTIVITY_ROW_CAP,
  formatActivityCsv,
  queryEvidenceActivity,
} from "./lib/evidence.js";
import {
  nodeOutputsAdapter,
  nodeS3OutputsAdapter,
} from "./lib/node-outputs-adapter.js";
import { nodeSessionLifecycle } from "./lib/node-session-lifecycle.js";
import { NodeWorkspaceBackupService } from "./lib/node-workspace-backup.js";
import { DefaultSandboxOrchestrator } from "@open-managed-agents/sandbox/orchestrator";
import { createAuthMiddleware as buildAuthMw } from "@open-managed-agents/auth";
import {
  buildBetterAuth,
  ensureTenantSqlite,
} from "@open-managed-agents/auth-config";
import { senderFromEnv } from "@open-managed-agents/email/adapters/nodemailer";
import { SqlKvStore } from "@open-managed-agents/kv-store/adapters/sql";
import {
  selectBrowserHarness,
  buildSelectedBrowserHarness,
} from "@open-managed-agents/browser-harness/select";
import type { BrowserHarness } from "@open-managed-agents/browser-harness";
import { startMemoryBlobWatcher } from "./lib/memory-blob-watcher.js";
import { buildNodeScheduler } from "./lib/node-scheduler-jobs.js";
import { startNodeMemoryQueue } from "./lib/node-memory-queue.js";
import { buildSandboxEnvForEnvironment } from "./lib/environment-runtime-config.js";
import {
  assertBootSandboxIsolation,
  defaultSandboxProvider,
  engineListenHost,
  isolatedSandboxRefusal,
  planSessionSandbox,
  sandboxIsolationRequired,
} from "./lib/sandbox-isolation.js";
import {
  buildNodeOAuthRoutes,
  describeOAuthAppRequirement,
  type GrantNotification,
} from "./lib/node-oauth-routes.js";
import { matchMcpServerUrl, resolveAccessRoute, unsupportedAccessNote } from "./lib/access-request-route.js";
import {
  credentialMatchesMcpServerUrl,
  orderMatchingCredentials,
  pickComposioCandidate,
  forwardNodeMcpRequestWithRefresh,
  verifyMcpCredential,
  type NodeMcpProxyRefresh,
} from "./lib/node-mcp-proxy.js";
import { NodeSessionWorkQueue } from "./lib/node-session-work-queue.js";
import { createNodeOutcomeRunner } from "./lib/node-outcome.js";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nanoid } from "nanoid";
import {
  InProcessEventStreamHub,
  type EventStreamHub,
} from "./lib/event-stream-hub";
import { PgEventStreamHub } from "./lib/pg-event-stream-hub";
import { NodeHarnessRuntime } from "./lib/node-harness-runtime";
import { NodeSessionWakeups } from "./lib/node-session-wakeups";
import { NodeUsageTracker } from "./lib/node-usage-tracker";
import { NodeSessionEventIdempotency } from "./lib/session-event-idempotency";
import { buildWorkspaceAccessRoutes } from "./lib/workspace-access-routes";
import { engineCapabilities, serverFeaturesBody } from "./lib/server-features";
import {
  claudeSdkModels,
  cliClaudeAuthProbe,
  createEngineStatus,
  engineOwnedModel,
  NoJudgeCredentialsError,
  runsWithoutApiKey,
  withOutcomeJudgeFallback,
} from "./lib/engine-status";
import { checkSessionEngineOverride } from "./lib/session-model-override";
import { deferredApprovalsEnabled } from "./lib/deferred-approvals";
import { claudeSdkApprovals } from "./lib/engine-allowlist";
import {
  autoRefreshKeys,
  isOmaRefreshKey,
  refreshOpenSessionSnapshots,
  SESSION_REFRESH_FIELDS,
  systemByVersion,
  type SessionRefreshField,
} from "./lib/session-refresh";
import {
  resolveClerkConfig,
  ClerkTokenVerifier,
  ClerkStore,
  buildClerkPreCreateGate,
  clerkSessionTokenFrom,
  handleClerkWebhook,
} from "./lib/clerk";
import { resolveMaxAgentsPerTenant, buildAgentPreCreateGate } from "./lib/agent-limits";
import { NodeAmbientDispatcher } from "./lib/node-ambient-dispatch";
import { NodeSlackReplyBridge } from "./lib/node-slack-reply-bridge";
import { parseVerifyExec, wrapVerifyCommand } from "./lib/verify-exec";
import { Cron } from "croner";
import { SessionRegistry } from "./registry.js";

loadDotenvDefaults();

const toMarkdownProvider = nodeToMarkdown();
// The fetch behind the web_fetch tool (see lib/public-fetch.ts).
const publicFetch = createPublicFetch({ allowPrivate: process.env.WEBHOOKS_ALLOW_PRIVATE === "1" });
const MODEL_CARD_PROVIDERS = ["ant", "ant-compatible", "oai", "oai-compatible"] as const;
const DEFAULT_OPENAI_MODEL = "gpt-5.5";
const LEGACY_OPENAI_MODEL = "gpt-4o";
const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-4-6";
const ANTHROPIC_OPUS_MODEL = "claude-opus-4-8";
const LEGACY_ANTHROPIC_OPUS_MODEL = "claude-opus-4-7";
const LEGACY_ANTHROPIC_OPUS_46_MODEL = "claude-opus-4-6";

// ─── Observability bootstrap ─────────────────────────────────────────────
//
// Logger is constructed first so every later step can use it instead of
// raw console.*. Metrics + tracer follow; both are no-ops by default and
// only spin up real backends when the env opts in.
//   - Prometheus metrics: always-on in-process registry; /metrics text
//     endpoint mounted below.
//   - OTel tracing: starts only when OTEL_EXPORTER_OTLP_ENDPOINT is set.
const logger: Logger = await createNodeLogger({
  bindings: { service: "main-node", pid: process.pid },
});
setRootLogger(logger);

const metrics: NodeMetricsHandle = await createNodeMetricsRecorder();
const tracer: NodeTracerHandle = await createNodeTracer({
  serviceName: "oma-main-node",
});

// ─── Bootstrap ───────────────────────────────────────────────────────────

const dbUrl = process.env.DATABASE_URL ?? "";
const usePostgres = dbUrl.startsWith("postgres://") || dbUrl.startsWith("postgresql://");
const dialect = usePostgres ? "postgres" : "sqlite";

let sql: SqlClient;
let backendDescription: string;
// drizzleDb is the dependency-inversion seam new-style adapters take.
// Constructed once at the composition root from the right concrete driver.
// Existing SqlClient is still built alongside for the legacy applySchema /
// integrations adapters until those finish migrating.
import type { OmaDb } from "@open-managed-agents/db-schema";
let drizzleDb: OmaDb<Record<string, unknown>>;
if (usePostgres) {
  sql = await createPostgresSqlClient(dbUrl);
  const { drizzle: drizzlePostgresJs } = await import("drizzle-orm/postgres-js");
  const postgresMod = (await import("postgres" as string)) as {
    default: (dsn: string, opts?: unknown) => unknown;
  };
  // Coerce int8/BIGINT (OID 20) to JS number — postgres.js returns bigint as
  // a string by default, and drizzle's `mode:"number"` does not re-coerce it,
  // so msToIso(created_at) saw "1781293530632" and threw "Invalid time value"
  // on the first Postgres boot. Mirrors the same parser in
  // packages/sql-client/src/adapters/postgres.ts. Safe: every bigint column in
  // the node-pg schema (ms timestamps, versions, flags) is within 2^53.
  const pgClient = postgresMod.default(dbUrl, {
    types: {
      bigint: {
        to: 20,
        from: [20],
        serialize: (v: number) => v.toString(),
        parse: (v: string) => Number(v),
      },
    },
  });
  drizzleDb = drizzlePostgresJs(pgClient as never) as unknown as OmaDb<Record<string, unknown>>;
  const u = new URL(dbUrl);
  backendDescription = `postgres ${u.hostname}:${u.port || 5432}${u.pathname}`;
} else {
  const dbPath = process.env.DATABASE_PATH ?? "./data/oma.db";
  mkdirSync(dirname(dbPath), { recursive: true });
  sql = await createBetterSqlite3SqlClient(dbPath);
  const { drizzle: drizzleBetterSqlite3 } = await import("drizzle-orm/better-sqlite3");
  const BetterSqlite3 = (await import("better-sqlite3")).default;
  const sqliteRaw = new BetterSqlite3(dbPath);
  // Match D1's runtime default — FK enforcement off. See packages/sql-client
  // for the rationale (publication-first install + a few other paths).
  sqliteRaw.exec("PRAGMA foreign_keys = OFF");
  drizzleDb = drizzleBetterSqlite3(sqliteRaw) as unknown as OmaDb<Record<string, unknown>>;
  backendDescription = `sqlite ${dbPath}`;
}

// Apply the consolidated baseline (Drizzle migrate runner — one folder per
// dialect, generated by `pnpm db:generate:node-{pg,sqlite}`). Replaces the
// pre-Drizzle applySchema / applyTenantSchema / applyIntegrationsSchema /
// applyMemoryPollerSchema chain — those creator functions hand-wrote
// CREATE TABLE IF NOT EXISTS and ad-hoc ALTER backfills, which had been
// drifting from the canonical CF migration files.
//
// session_events (event-log) is still its own concern: its idempotent
// ensureSchema lives in @open-managed-agents/event-log/sql and runs after
// the baseline migration applies the rest.
const migrationsFolder = usePostgres
  ? new URL("../migrations", import.meta.url).pathname
  : new URL("../migrations-sqlite", import.meta.url).pathname;
if (usePostgres) {
  const { migrate } = await import("drizzle-orm/postgres-js/migrator");
  await migrate(drizzleDb as never, { migrationsFolder });
} else {
  const { migrate } = await import("drizzle-orm/better-sqlite3/migrator");
  migrate(drizzleDb as never, { migrationsFolder });
}
await ensureEventLogSchema(sql, dialect);

// Integrations subsystem boot is gated on PLATFORM_ROOT_SECRET (used to
// encrypt OAuth tokens etc.). Tables are part of the consolidated baseline
// above so they're always created — the gate now only controls subsystem
// wiring, not schema bootstrap.
const platformRootSecret = process.env.PLATFORM_ROOT_SECRET;

// ─── Auth ───────────────────────────────────────────────────────────────

const authDisabled = process.env.AUTH_DISABLED === "1";
const authDbPath = process.env.AUTH_DATABASE_PATH ?? "./data/auth.db";
const sender = senderFromEnv(process.env);

// AUTH_MODE=clerk → Clerk is the ONLY auth: better-auth is not mounted at
// all (no /auth/* endpoints, no cookie sessions); every request must carry
// a Clerk session JWT (or an x-api-key). Pair with a console built with
// VITE_CLERK_PUBLISHABLE_KEY. AUTH_DISABLED=1 still wins for bare dev.
const clerkOnly = (process.env.AUTH_MODE ?? "").trim().toLowerCase() === "clerk";
if (clerkOnly && !resolveClerkConfig()) {
  throw new Error(
    "AUTH_MODE=clerk requires CLERK_ISSUER or CLERK_PUBLISHABLE_KEY to be set",
  );
}

let telegram: TelegramOnboarding | null = null;
async function provisionSignupUser(u: { id: string; name?: string | null; email?: string | null }) {
  const tenant = await ensureTenantSqlite(sql, u.id, u.name, u.email);
  if (telegram) await telegram.ensure(tenant, u.id);
  return tenant;
}
let auth: ReturnType<typeof buildBetterAuth> | null = null;
let authShutdown: (() => Promise<void>) | null = null;

if (!authDisabled && !clerkOnly) {
  if (usePostgres) {
    const { Pool } = (await import("pg")) as typeof import("pg");
    const pgPool = new Pool({ connectionString: dbUrl });
    await applyBetterAuthSchema({ sql, dialect: "postgres" });
    auth = buildBetterAuth({
      database: pgPool,
      sender,
      secret: process.env.BETTER_AUTH_SECRET ?? randomFallback(),
      baseURL: process.env.PUBLIC_BASE_URL,
      googleClientId: process.env.GOOGLE_CLIENT_ID,
      googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
      githubClientId: process.env.GITHUB_AUTH_CLIENT_ID,
      githubClientSecret: process.env.GITHUB_AUTH_CLIENT_SECRET,
      betterAuthInfraApiKey: process.env.BETTER_AUTH_API_KEY,
      betterAuthInfraApiUrl: process.env.BETTER_AUTH_API_URL,
      betterAuthInfraKvUrl: process.env.BETTER_AUTH_KV_URL,
      requireEmailVerify: process.env.AUTH_REQUIRE_EMAIL_VERIFY === "1",
      cookieDomain: process.env.AUTH_COOKIE_DOMAIN,
      ensureTenant: provisionSignupUser,
    });
    authShutdown = async () => {
      await pgPool.end();
    };
  } else {
    mkdirSync(dirname(authDbPath), { recursive: true });
    const BetterSqlite3 = (await import("better-sqlite3")).default;
    const authDb = new BetterSqlite3(authDbPath);
    // Run the better-auth schema on the auth db via a thin SqlClient shim —
    // applyBetterAuthSchema only uses sql.exec which maps cleanly.
    await applyBetterAuthSchema({
      sql: betterSqliteAsSqlClient(authDb),
      dialect: "sqlite",
    });
    auth = buildBetterAuth({
      database: authDb,
      sender,
      secret: process.env.BETTER_AUTH_SECRET ?? randomFallback(),
      baseURL: process.env.PUBLIC_BASE_URL,
      googleClientId: process.env.GOOGLE_CLIENT_ID,
      googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
      githubClientId: process.env.GITHUB_AUTH_CLIENT_ID,
      githubClientSecret: process.env.GITHUB_AUTH_CLIENT_SECRET,
      betterAuthInfraApiKey: process.env.BETTER_AUTH_API_KEY,
      betterAuthInfraApiUrl: process.env.BETTER_AUTH_API_URL,
      betterAuthInfraKvUrl: process.env.BETTER_AUTH_KV_URL,
      requireEmailVerify: process.env.AUTH_REQUIRE_EMAIL_VERIFY === "1",
      cookieDomain: process.env.AUTH_COOKIE_DOMAIN,
      ensureTenant: provisionSignupUser,
    });
    authShutdown = async () => {
      authDb.close();
    };
  }
}

// ─── Clerk (optional managed-auth overlay) ──────────────────────────────
// Active when CLERK_ISSUER or CLERK_PUBLISHABLE_KEY is set. Coexists with
// better-auth: cookie sessions resolve first, then `Authorization:
// Bearer <clerk session JWT>`. Users sync into clerk_users (+ tenant +
// membership via the same ensureTenant path) through /clerk/webhook.

const clerkConfig = resolveClerkConfig();
const clerkVerifier = clerkConfig ? new ClerkTokenVerifier(clerkConfig) : null;
const clerkStore = clerkConfig
  ? new ClerkStore({
      sql,
      dialect,
      ensureTenant: (userId, name, email) => ensureTenantSqlite(sql, userId, name, email),
      // Org tenancy — same tenant/membership SQL shapes ensureTenantSqlite
      // uses (better-auth camelCase tenant columns, snake_case membership).
      orgTenancy: {
        createTenant: async (name) => {
          const tenantId = `tn_${randomBytes(16).toString("hex")}`;
          const now = Date.now();
          await sql
            .prepare(`INSERT INTO "tenant" (id, name, "createdAt", "updatedAt") VALUES (?, ?, ?, ?)`)
            .bind(tenantId, name, now, now)
            .run();
          return tenantId;
        },
        addMembership: async (userId, tenantId, role) => {
          await sql
            .prepare(
              `INSERT INTO "membership" (user_id, tenant_id, role, created_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT (user_id, tenant_id) DO NOTHING`,
            )
            .bind(userId, tenantId, role, Date.now())
            .run();
        },
        removeMembership: async (userId, tenantId) => {
          await sql
            .prepare(`DELETE FROM "membership" WHERE user_id = ? AND tenant_id = ?`)
            .bind(userId, tenantId)
            .run();
        },
      },
    })
  : null;
if (clerkStore) {
  await clerkStore.ensureSchema();
  logger.info(
    { op: "main-node.clerk.enabled", issuer: clerkConfig!.issuer, billing_enforce: clerkConfig!.billingEnforce },
    "clerk auth enabled",
  );
}

// ─── Stores ─────────────────────────────────────────────────────────────

const agentsService = createSqliteAgentService({ db: drizzleDb, dialect });
const ambientRulesService = createSqliteAmbientRuleService({ db: drizzleDb });
const permissionGrantService = createSqlitePermissionGrantService({ db: drizzleDb });
const vaultService = createSqliteVaultService({ db: drizzleDb });
const credentialService = createSqliteCredentialService({ db: drizzleDb });
const sessionsService = createSqliteSessionService({ db: drizzleDb });
const filesService = createSqliteFileService({ db: drizzleDb });
const evalsService = createSqliteEvalRunService({ db: drizzleDb });
const environmentsService = createSqliteEnvironmentService({ db: drizzleDb });
const modelCardService = createSqliteModelCardService(
  { db: drizzleDb },
  {
    crypto: platformRootSecret
      ? new WebCryptoAesGcm(platformRootSecret, "model.cards.keys")
      : undefined,
  },
);
await seedEnvModelCard();

// ─── Outbound webhooks (requires PLATFORM_ROOT_SECRET for secret storage) ──
const { WebhookStore, startWebhookDeliveryPoller, WEBHOOK_EVENT_TYPES } = await import(
  "./lib/webhooks.js"
);
const webhookStore = platformRootSecret
  ? new WebhookStore(sql, dialect, new WebCryptoAesGcm(platformRootSecret, "webhooks.signing_secrets"))
  : null;
if (webhookStore) await webhookStore.ensureSchema();
if (webhookStore) startWebhookDeliveryPoller({ store: webhookStore });

// ─── Skills (SKILL.md storage + GitHub import) ─────────────────────────────
const { SkillStore, parseFrontmatter: parseSkillFrontmatter, skillContentIntact } =
  await import("./lib/skills.js");
const { CURATED_SKILL_CATALOG } = await import("./lib/skill-catalog.js");
const { probeModelCard } = await import("./lib/model-card-probe.js");
const { scanSkillContent, extractUrlFromCurl } = await import("./lib/skill-scan.js");
const { judgeSkillContent, applyJudgeVerdict } = await import("./lib/skill-judge.js");
const skillStore = new SkillStore(sql);
await skillStore.ensureSchema();

/**
 * Quarantine tier 2: run the LLM judge over a static scan report and merge
 * with the restrict-only ratchet (judge can escalate, never lower). Skips —
 * returning the report with judge:"skipped" — when the static verdict is
 * already blocked (terminal), when the tenant has no usable default model
 * card, or on any judge failure/timeout. Never throws.
 */
async function judgeAndMergeSkillReport(
  tenantId: string,
  content: string,
  staticReport: import("./lib/skill-scan.js").SkillScanReport,
): Promise<import("./lib/skill-scan.js").SkillScanReport> {
  if (staticReport.verdict === "blocked") {
    return applyJudgeVerdict(staticReport, "skipped");
  }
  let model: import("ai").LanguageModel | null = null;
  try {
    const card = await modelCardService.getDefault({ tenantId });
    if (card) {
      const apiKey = await modelCardService.getApiKey({ tenantId, cardId: card.id });
      if (apiKey) {
        model = resolveModel(
          card.model,
          apiKey,
          card.base_url || undefined,
          providerToCompat(card.provider),
          card.custom_headers ?? undefined,
        );
      }
    }
  } catch {
    model = null; // no card / decrypt failure ⇒ judge skips, static verdict stands
  }
  const judge = await judgeSkillContent({ model }, { content, staticReport });
  return applyJudgeVerdict(staticReport, judge);
}

let memoryBlobs: import("@open-managed-agents/memory-store").BlobStore;
let memoryBlobDescription: string;
let memoryBlobLocalDir: string | null = null;
let s3MemoryConfig: {
  endpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  region: string;
} | null = null;

if (
  process.env.MEMORY_S3_ENDPOINT &&
  process.env.MEMORY_S3_BUCKET &&
  process.env.MEMORY_S3_ACCESS_KEY &&
  process.env.MEMORY_S3_SECRET_KEY
) {
  const { S3BlobStore } = await import(
    "@open-managed-agents/memory-store/adapters/s3-blob"
  );
  s3MemoryConfig = {
    endpoint: process.env.MEMORY_S3_ENDPOINT,
    bucket: process.env.MEMORY_S3_BUCKET,
    accessKey: process.env.MEMORY_S3_ACCESS_KEY,
    secretKey: process.env.MEMORY_S3_SECRET_KEY,
    region: process.env.MEMORY_S3_REGION ?? "us-east-1",
  };
  memoryBlobs = new S3BlobStore({
    endpoint: s3MemoryConfig.endpoint,
    bucket: s3MemoryConfig.bucket,
    accessKeyId: s3MemoryConfig.accessKey,
    secretAccessKey: s3MemoryConfig.secretKey,
    region: s3MemoryConfig.region,
  });
  memoryBlobDescription = `s3 ${s3MemoryConfig.endpoint}/${s3MemoryConfig.bucket}`;
} else {
  memoryBlobLocalDir = process.env.MEMORY_BLOB_DIR ?? "./data/memory-blobs";
  memoryBlobs = new MemoryLocalFsBlobStore({ baseDir: memoryBlobLocalDir });
  memoryBlobDescription = `localfs ${memoryBlobLocalDir}`;
}

const memoryService = createSqliteMemoryStoreService({
  db: drizzleDb,
  blobs: memoryBlobs,
});
const memoryRepo = new SqlMemoryRepo(drizzleDb);

// Agent-level memory (`_oma.memory.mode`) — which store an agent owns and
// attaching it to that agent's sessions. See lib/agent-memory-mode.ts.
const agentMemoryDeps: AgentMemoryDeps = {
  memoryService,
  agents: agentsService,
  // A session resource of type memory_store — the same binding a caller
  // gets by passing `resources: [{type: "memory_store"}]` at create.
  attach: async ({ tenantId, sessionId, storeId, access }) => {
    const existing = await sessionsService.listResourcesBySession({ sessionId }).catch(() => []);
    const already = existing.some(
      (r) =>
        r.type === "memory_store" &&
        (r.resource as { memory_store_id?: string }).memory_store_id === storeId,
    );
    if (already) return;
    await sessionsService.addResource({
      tenantId,
      sessionId,
      resource: { type: "memory_store", memory_store_id: storeId, access } as never,
    });
  },
  log: (msg, ctx) => logger.info({ op: "memory.mode", ...ctx }, msg),
};
const attachAgentMemory = buildAttachAgentMemory(agentMemoryDeps);
/** Best-effort variant for the non-REST session creators: a memory failure
 *  must never stop a scheduled run or an inbound message from starting. */
const attachAgentMemoryQuietly: typeof attachAgentMemory = (input) =>
  attachAgentMemory(input).catch((err) => {
    logger.warn(
      { err, op: "memory.mode.attach_failed", session_id: input.sessionId, agent_id: input.agentId },
      "agent memory attach failed; session continues without it",
    );
  });
// What working sessions are told about their stores (listing + newest notes).
const memoryPrompt = new MemoryPromptBuilder({
  list: async (storeId) => {
    const rows = await memoryRepo.list(storeId, {});
    return rows.map((r) => ({ path: r.path, sizeBytes: r.size_bytes, updatedAt: r.updated_at }));
  },
  read: async (storeId, memPath) => (await memoryBlobs.getText(r2Key(storeId, memPath)))?.text ?? null,
});
// Which stores a session has, and the reminders describing them.
const sessionMemory = createSessionMemoryContext({
  sessions: sessionsService,
  memoryService,
  legacyBindings: async (sessionId) =>
    (
      await sql
        .prepare(`SELECT store_id, access FROM session_memory_stores WHERE session_id = ?`)
        .bind(sessionId)
        .all<{ store_id: string; access: string }>()
    ).results ?? [],
  prompt: memoryPrompt,
});
// Memory blob watcher — wires chokidar fs events through
// packages/queue's processMemoryEvent so CF + Node share one upsert
// code path. PG mode uses the multi-replica-safe PG queue table; SQLite
// single-instance uses an in-memory queue. Set MEMORY_QUEUE=disabled to
// skip wiring and fall back to the legacy direct-call watcher.
const useQueue = (process.env.MEMORY_QUEUE ?? "auto") !== "disabled";
const memoryWatcher = memoryBlobLocalDir && useQueue
  ? await startNodeMemoryQueue({
      mode: usePostgres ? "pg" : "in-memory",
      sql: usePostgres ? sql : undefined,
      memoryRepo,
      memoryBlobs,
      memoryRoot: memoryBlobLocalDir,
    })
  : memoryBlobLocalDir
    ? startMemoryBlobWatcher({ memoryRoot: memoryBlobLocalDir, memoryRepo })
    : { stop: async () => {} };

let s3Poller: { stop: () => Promise<void> } | null = null;
if (s3MemoryConfig) {
  // memory_blob_poller_lease lives in the consolidated baseline already; no
  // separate schema bootstrap needed here.
  const replicaId = `replica_${process.pid}_${Math.floor(Math.random() * 1e9).toString(36)}`;
  const intervalSec = Number(process.env.MEMORY_S3_POLL_INTERVAL_SEC ?? 30);
  const { startS3MemoryPoller } = await import("./lib/s3-memory-poller.js");
  s3Poller = await startS3MemoryPoller({
    sql,
    sqlDialect: dialect,
    memoryRepo,
    replicaId,
    intervalMs: Math.max(5_000, intervalSec * 1000),
    s3: s3MemoryConfig,
  });
}

const outputsRoot = process.env.SESSION_OUTPUTS_DIR ?? "./data/session-outputs";
mkdirSync(outputsRoot, { recursive: true });
const sessionOutputsBackend = (() => {
  const provider = (process.env.SANDBOX_PROVIDER ?? "subprocess").toLowerCase();
  if ((provider === "daytona" || provider === "e2b") && s3MemoryConfig) {
    return {
      adapter: nodeS3OutputsAdapter({
        endpoint: s3MemoryConfig.endpoint,
        bucket: s3MemoryConfig.bucket,
        accessKeyId: s3MemoryConfig.accessKey,
        secretAccessKey: s3MemoryConfig.secretKey,
        region: s3MemoryConfig.region,
      }),
      kind: "s3",
      description: `s3 ${s3MemoryConfig.endpoint}/${s3MemoryConfig.bucket}/session-outputs`,
    };
  }
  return {
    adapter: nodeOutputsAdapter(outputsRoot),
    kind: "localfs",
    description: `localfs ${outputsRoot}`,
  };
})();

// ─── Files-store blob backend ────────────────────────────────────────
//
// Keyed off FILES_S3_* env vars; falls back to a local-FS adapter under
// FILES_BLOB_DIR (default ./data/files-blobs). The blob store backs both
// the files-store table content AND workspace_backups tar archives —
// same single store, two key prefixes.

let filesBlob: BlobStore;
let filesBlobDescription: string;
if (
  process.env.FILES_S3_ENDPOINT &&
  process.env.FILES_S3_BUCKET &&
  process.env.FILES_S3_ACCESS_KEY &&
  process.env.FILES_S3_SECRET_KEY
) {
  filesBlob = new FilesS3BlobStore({
    endpoint: process.env.FILES_S3_ENDPOINT,
    bucket: process.env.FILES_S3_BUCKET,
    accessKeyId: process.env.FILES_S3_ACCESS_KEY,
    secretAccessKey: process.env.FILES_S3_SECRET_KEY,
    region: process.env.FILES_S3_REGION ?? "us-east-1",
  });
  filesBlobDescription = `s3 ${process.env.FILES_S3_ENDPOINT}/${process.env.FILES_S3_BUCKET}`;
} else {
  const filesBlobDir = process.env.FILES_BLOB_DIR ?? "./data/files-blobs";
  mkdirSync(filesBlobDir, { recursive: true });
  filesBlob = new FilesLocalFsBlobStore({ baseDir: filesBlobDir });
  filesBlobDescription = `localfs ${filesBlobDir}`;
}

const workspaceBackups = new NodeWorkspaceBackupService({
  sql,
  blobs: filesBlob,
  maxBytes: parsePositiveIntEnv(process.env.WORKSPACE_BACKUP_MAX_BYTES),
});

const machineStore = new NodeAgentMachineStore({ sql, dialect });
await machineStore.ensureSchema();
// Stamped on every sandbox this install creates; cleanup only ever deletes
// boxes it can attribute to this deployment (lib/deployment-identity.ts).
const deploymentIdentity = await resolveDeploymentIdentity({ sql, dialect });
const sandboxSweepLookups = sandboxSweepSqlLookups(sql);
const agentMachines = new AgentMachineManager({
  store: machineStore,
  tickIntervalMs: 0,
  deploymentId: deploymentIdentity.id,
  agentExists: sandboxSweepLookups.agentExists,
  apiKey: process.env.DAYTONA_API_KEY,
  apiUrl: process.env.DAYTONA_API_URL,
  bootstrap: bootstrapAgentComputer,
  browserEndpoint: resolveAgentComputerBrowser,
  snapshot: async (row, sb) => {
    const backup = await workspaceBackups.snapshotMachine({
      tenantId: row.tenantId, machineId: row.id, sandbox: computerBackupExecutor(sb),
    });
    if (backup) await machineStore.update(row.id, { lastBackupAt: Date.now() }, Date.now());
  },
  restore: async (row, sb) => {
    const handle = await workspaceBackups.latestForMachine({ tenantId: row.tenantId, machineId: row.id });
    if (handle) {
      const result = await workspaceBackups.restoreMachine({
        tenantId: row.tenantId, machineId: row.id, sandbox: computerBackupExecutor(sb), handle,
      });
      if (!result.ok) throw new Error(result.error ?? "Computer workspace restore failed");
    }
  },
});
// Full desktop connections stay inside the owning agent's machine.
async function withDesktop<T>(tenantId: string, agentId: string, run: (desktop: NonNullable<NonNullable<Awaited<ReturnType<typeof agentMachines.getBox>>>["sb"]["computerUse"]>) => Promise<T>): Promise<T> {
  const row = await agentMachines.get(tenantId, agentId);
  if (!row?.config.desktop) throw new Error("Desktop is not enabled on this computer");
  return agentMachines.withLock(row.id, async () => {
    const box = await agentMachines.getBox(tenantId, agentId);
    if (!box?.sb.computerUse) throw new Error("Desktop is not running");
    await machineStore.update(row.id, { lastActiveAt: Date.now() }, Date.now());
    return run(box.sb.computerUse);
  });
}
const desktopGateway = new DesktopGateway(async (tenantId, agentId) => {
  const row = await agentMachines.get(tenantId, agentId);
  if (!row?.config.desktop) throw new Error("Desktop is not enabled");
  return agentMachines.withLock(row.id, async () => {
    const box = await agentMachines.getBox(tenantId, agentId);
    if (!box) throw new Error("Desktop is not running");
    const preview = await box.sb.getPreviewLink(6080);
    const url = new URL('/websockify', preview.url);
    if (url.protocol !== 'https:' || !preview.token || box.sb.public) throw new Error("Desktop requires a private HTTPS preview");
    url.protocol = 'wss:';
    const sessionId = `desktop_${crypto.randomUUID().replaceAll('-', '')}`;
    await machineStore.upsertAttachment({ sessionId, machineId: row.id, tenantId, workerId: 'desktop-viewer', generation: row.generation, turnActive: false, bgProcesses: 0, viewers: 1, now: Date.now() });
    const heartbeat = setInterval(() => { void machineStore.heartbeat(sessionId, Date.now()).catch(() => {}); }, 20_000);
    heartbeat.unref();
    return { url: url.href, headers: { 'x-daytona-preview-token': preview.token, 'X-Daytona-Skip-Preview-Warning': 'true' }, release: async () => { clearInterval(heartbeat); await machineStore.detach(sessionId); } };
  });
}, new URL(process.env.PUBLIC_BASE_URL ?? 'http://localhost:8787').origin);

const machineTick = setInterval(() => {
  void agentMachines.tick().catch(err => logger.warn({ err, op: "agent_computer.tick_failed" }, "computer reconciliation failed"));
}, 30_000);
machineTick.unref();

const sandboxOrchestrator = new DefaultSandboxOrchestrator({
  backups: workspaceBackups,
});

function parsePositiveIntEnv(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

// ─── Hub + event log ────────────────────────────────────────────────────

function newEventLog(sessionId: string): SqlEventLog {
  return new SqlEventLog(sql, sessionId, (e) => {
    const ev = e as SessionEvent & { id?: string; processed_at?: string };
    if (!ev.id) ev.id = `sevt_${generateEventId()}`;
    if (!ev.processed_at) ev.processed_at = new Date().toISOString();
  });
}

let hub: EventStreamHub;
if (usePostgres) {
  hub = await PgEventStreamHub.create({
    dsn: dbUrl,
    fetchEventsAfter: (sid, afterSeq) => newEventLog(sid).getEventsAsync(afterSeq),
  });
} else {
  hub = new InProcessEventStreamHub();
}

// ─── Sandbox factory ────────────────────────────────────────────────────

// The subprocess provider has zero isolation (host user, host filesystem,
// direct network that can bypass oma-vault + egress policy). It stays the
// default so the docker-compose quickstart (NODE_ENV=production in the image)
// keeps working, but production boots warn loudly, and operators can make it
// a hard error with OMA_REQUIRE_ISOLATED_SANDBOX=1. See docs/self-host.md.
// The checks themselves live in lib/sandbox-isolation.ts (unit-tested).
const requireIsolatedSandbox = sandboxIsolationRequired(process.env);
const allowUnsafeSubprocess = parseBooleanEnv(process.env.OMA_ALLOW_UNSAFE_SUBPROCESS, false);
{
  assertBootSandboxIsolation(process.env);
  const defaultProvider = defaultSandboxProvider(process.env);
  if (requireIsolatedSandbox) {
    logger.info(
      { op: "sandbox.isolation_required", provider: defaultProvider },
      `OMA_REQUIRE_ISOLATED_SANDBOX=1: every session sandbox must be isolated (default provider ${defaultProvider}); subprocess environments are refused`,
    );
  }
  if (defaultProvider === "subprocess" && process.env.NODE_ENV === "production" && !allowUnsafeSubprocess) {
    logger.warn(
      { op: "sandbox.unsafe_subprocess_in_production" },
      "SECURITY: SANDBOX_PROVIDER=subprocess with NODE_ENV=production. Agent commands run as host " +
        "subprocesses with NO isolation: they share this process's OS user and filesystem (sqlite db, " +
        "vault CA key, /proc/<pid>/environ) and can bypass the oma-vault proxy / egress policy by unsetting " +
        "HTTP(S)_PROXY. Only run trusted agents, or switch to daytona / e2b / litebox / boxrun. " +
        "Set OMA_ALLOW_UNSAFE_SUBPROCESS=1 to acknowledge and silence this warning.",
    );
  }
}

async function buildSandbox(
  sessionId: string,
  workdir: string,
  environment?: EnvironmentConfig | null,
  owner?: { tenantId: string; agentId: string | null },
): Promise<import("@open-managed-agents/sandbox").SandboxExecutor> {
  // Throws before any adapter loads: agent scope off Daytona, a subprocess
  // sandbox under OMA_REQUIRE_ISOLATED_SANDBOX=1, an unknown provider.
  const plan = planSessionSandbox(process.env, environment);
  const sandboxEnv: Record<string, string | undefined> = {
    ...plan.sandboxEnv,
    OMA_DEPLOYMENT_ID: deploymentIdentity.id,
  };
  const mod = (await import(plan.modulePath)) as {
    sandboxFactory: import("@open-managed-agents/sandbox").SandboxFactory;
  };
  return mod.sandboxFactory(
    {
      sessionId,
      workdir,
      memoryRoot: memoryBlobLocalDir ?? "",
      outputsRoot,
      ...(owner ?? {}),
      ...(sandboxEnv.SANDBOX_SCOPE === "agent" && owner?.agentId ? {
        machines: { ...owner, agentId: owner.agentId, manager: agentMachines, spec: agentComputerSpec(sandboxEnv) },
      } : {}),
    },
    sandboxEnv,
  );
}

/**
 * Outputs dir to name in the platform guidance for this session's sandbox.
 * Session-scoped adapters either omit `sessionOutputsPath` or return the
 * legacy `/mnt/session/outputs`; agent-scoped ones return a per-session dir.
 * `undefined` keeps `composeSystemPrompt`'s default text byte-identical.
 * Normalised to a single trailing slash to match the guidance wording.
 */
function outputsPathFor(
  sb: import("@open-managed-agents/sandbox").SandboxExecutor | null | undefined,
): string | undefined {
  const path = sb?.sessionOutputsPath?.();
  return path ? path.replace(/\/?$/, "/") : undefined;
}

/** The deployment's sandbox env with the agent's default environment
 *  applied: what a new session of this agent would run on. */
async function agentDefaultSandboxEnv(tenantId: string, agent: AgentConfig): Promise<Record<string, string | undefined>> {
  const environmentId = agent.metadata?.default_environment_id;
  const environment = typeof environmentId === 'string'
    ? await environmentsService.get({ tenantId, environmentId }) : null;
  if (typeof environmentId === 'string' && !environment) throw new Error('Agent environment not found');
  return buildSandboxEnvForEnvironment(process.env, environment ? toEnvironmentConfig(environment) : null);
}

// ─── Session registry ───────────────────────────────────────────────────

const sessionBrowsers = new Map<string, ReturnType<typeof createSandboxBrowserHarness>>();

const sessionRegistry: SessionRegistry = new SessionRegistry({
  sql,
  hub,
  onSessionEvent: webhookStore
    ? (tenantId, sessionId, event) => {
        void webhookStore.enqueueFor(tenantId, sessionId, event).catch(() => {});
      }
    : undefined,
  agentsService,
  sessionsService,
  memoryService,
  filesService,
  filesBlob,
  sandboxOrchestrator,
  newEventLog,
  buildSandbox,
  sandboxWorkdirRoot: process.env.SANDBOX_WORKDIR ?? "./data/sandboxes",
  sqlDialect: dialect,
  // G3: a subscription session (claude-agent-sdk) may have no API key at
  // all; grading then skips with a session.warning instead of failing the
  // turn (withOutcomeJudgeFallback).
  runOutcome: withOutcomeJudgeFallback(createNodeOutcomeRunner({
    resolveJudgeModel: async (agent, tenantId) => {
      let creds: Awaited<ReturnType<typeof resolveNodeModelCredentials>>;
      try {
        creds = await resolveNodeModelCredentials(agent, tenantId);
      } catch (err) {
        if (runsWithoutApiKey(agent)) throw new NoJudgeCredentialsError(err);
        throw err;
      }
      return {
        model: resolveModel(creds.model, creds.apiKey, creds.baseURL, creds.apiCompat, creds.customHeaders),
        modelId: creds.model,
      };
    },
    loadRubricFile: async (tenantId, fileId) => {
      const file = await filesService.get({ tenantId, fileId });
      const object = file ? await filesBlob.get(file.r2_key) : null;
      return object ? new TextDecoder().decode(await object.bytes()) : null;
    },
    runExec: async (tenantId, sessionId, cmd, timeoutMs): Promise<{ exit_code: number; output: string }> => {
      const entry: { sandbox: { exec(cmd: string, timeoutMs?: number): Promise<string> } } =
        await sessionRegistry.getOrCreate(sessionId, tenantId);
      return parseVerifyExec(await entry.sandbox.exec(wrapVerifyCommand(cmd), timeoutMs));
    },
  })),
  isKnownModel: async (tenantId, modelId) =>
    (await modelCardService.findByModelId({ tenantId, modelId })) !== null,
  // composioScopeDeps is declared further down; only read at turn time.
  reconcileSessionScope: async (tenantId, sessionId, agentId) => {
    await reconcileComposioScope(composioScopeDeps, { tenantId, agentId, sessionId });
  },
  buildModel: async (agent, tenantId) => {
    // G3: the subscription engine drives its own model and bills the plan;
    // resolving API credentials here would fail (or bill) for nothing.
    if (runsWithoutApiKey(agent)) return engineOwnedModel(agent.harness ?? process.env.OMA_DEFAULT_HARNESS ?? "claude-agent-sdk");
    const creds = await resolveNodeModelCredentials(agent, tenantId);
    return resolveModel(
      creds.model,
      creds.apiKey,
      creds.baseURL,
      creds.apiCompat,
      creds.customHeaders,
      agent.reasoning_level,
    );
  },
  buildTools: async (agent, sandbox, context) => {
    // Setup sessions (console post-create "refine your harness" flow,
    // metadata.oma_setup) get the setup toolset — update_harness,
    // request_access, plus read-only web_search/web_fetch for finding MCP
    // endpoints; no file/shell access by design. Same contract as the SDK
    // harness's in-process oma_setup MCP server; without this, setup on the
    // DefaultHarness (hosted/prod, where the SDK harness is gated off)
    // could chat but never apply config changes.
    const sessRow = await sessionsService.get({
      tenantId: context.tenantId,
      sessionId: context.sessionId,
    });
    if (sessRow?.metadata?.oma_setup === true) {
      return buildSetupTools(agent, context.sessionId, {
        updateAgent: (patch) =>
          agentsService.update({
            tenantId: context.tenantId,
            agentId: agent.id,
            input: patch,
          }),
        appendEvent: (event): Promise<unknown> =>
          sessionRouter.appendEvent(context.sessionId, event),
        requestAccess: (a) =>
          postAccessRequest(context.tenantId, context.sessionId, {
            ...a,
            mcp_server_url: a.mcp_server_url ?? matchAgentMcpServer(agent, a.service),
          }),
        findCredentialVault: (url) => findCredentialVaultForUrl(context.tenantId, url, agent.id),
        attachVault: (vaultId, url) => attachVaultToAgent(context.tenantId, agent.id, vaultId, url),
        reportSavedLogin: (login) => postSavedLoginLine(context.tenantId, context.sessionId, agent.id, login),
        createAmbientRule: (a) =>
          createAmbientRuleFromSession(context.tenantId, agent.id, context.sessionId, a),
        enableMemory: () =>
          enableAgentMemoryFromSession(context.tenantId, agent.id, context.sessionId),
        env: { TAVILY_API_KEY: process.env.TAVILY_API_KEY },
      });
    }
    // G3: no API key on a subscription session. Tools that need one
    // (call_agent_*) are left out; web_fetch summarizes only with an
    // auxModel, which this path never passes.
    const creds = runsWithoutApiKey(agent)
      ? null
      : await resolveNodeModelCredentials(agent, context.tenantId);
    // An agent computer with its browser on: browser tools are part of the
    // agent's default toolset (unless it switched them off), since the
    // computer exists for visible work. computer_* ride along on a desktop.
    const capabilities = sandbox.sandboxCapabilities?.();
    const browser = capabilities?.scope === "agent" && capabilities.browser
      ? createSandboxBrowserHarness(sandbox) : undefined;
    if (browser) sessionBrowsers.set(context.sessionId, browser);
    return buildTools(agent, sandbox, {
      ANTHROPIC_API_KEY: creds?.apiCompat.startsWith("ant") ? creds.apiKey : undefined,
      ANTHROPIC_BASE_URL: creds?.apiCompat.startsWith("ant") ? creds.baseURL : undefined,
      // When set, the default web_search tool rides Tavily instead of the
      // rate-limit-prone DuckDuckGo scrape (see tools.ts web search block).
      TAVILY_API_KEY: process.env.TAVILY_API_KEY,
      toMarkdown: toMarkdownProvider,
      // web_fetch downloads in THIS process: never to a private address.
      webFetch: publicFetch,
      browser,
      browserByDefault: !!browser,
      computer: browser && buildSandboxEnvForEnvironment(process.env, context.environment).MACHINE_DESKTOP === 'true' ? {
        screenshot: () => withDesktop(context.tenantId, agent.id, async desktop => {
          const shot = await desktop.screenshot.takeFullScreen();
          if (!shot.screenshot) throw new Error('Daytona returned an empty desktop screenshot');
          return shot.screenshot.replace(/^data:image\/png;base64,/, '');
        }),
        click: (x, y, button, double) => withDesktop(context.tenantId, agent.id, d => d.mouse.click(x, y, button, double)),
        type: text => withDesktop(context.tenantId, agent.id, d => d.keyboard.type(text)),
        press: (key, modifiers) => withDesktop(context.tenantId, agent.id, d => d.keyboard.press(key, modifiers)),
        scroll: (x, y, direction, amount) => withDesktop(context.tenantId, agent.id, d => d.mouse.scroll(x, y, direction, amount)),
      } : undefined,
      environmentConfig: context.environment?.config as never,
      mcpBinding: nodeMcpBinding,
      tenantId: context.tenantId,
      sessionId: context.sessionId,
      // Durable wakeups (session_wakeups table + scheduler pump) — wiring
      // these unlocks the schedule/cancel_schedule/list_schedules tools,
      // which tools.ts only registers when the runtime provides the hooks.
      // Parity with SessionDO's DO-alarm implementation on CF.
      scheduleWakeup: (a) =>
        sessionWakeups.schedule({
          tenantId: context.tenantId,
          sessionId: context.sessionId,
          agentId: agent.id,
          ...a,
        }),
      cancelWakeup: (id) => sessionWakeups.cancel(context.sessionId, id),
      listWakeups: () => sessionWakeups.list(context.sessionId),
      // Ambient rules from inside the session — "set up a daily deep-research
      // run" said in chat becomes a standing agent-level rule the ambient
      // dispatcher fires as fresh sessions. next_wake_at is armed here from
      // the cron so the rule is live the moment the tool returns.
      createAmbientRule: (a) =>
        createAmbientRuleFromSession(context.tenantId, agent.id, context.sessionId, a),
      listAmbientRules: async () => {
        const rows = await ambientRulesService.listByAgent({
          tenantId: context.tenantId,
          agentId: agent.id,
        });
        return rows.map((r) => ({
          id: r.id,
          name: r.name,
          enabled: r.enabled,
          cron: typeof r.trigger.config?.cron === "string" ? r.trigger.config.cron : undefined,
          next_wake_at: r.next_wake_at,
          wake_mode: r.wake_mode,
        }));
      },
      deleteAmbientRule: async (id) => {
        await ambientRulesService.delete({
          tenantId: context.tenantId,
          agentId: agent.id,
          ruleId: id,
        });
        return { deleted: true };
      },
      // Agent-initiated credential requests — "I need Gmail for this" from
      // inside the session becomes a connect card in the console; the user
      // one-clicks through the provider OAuth popup and the agent gets a
      // message when the account lands. No secrets ever transit the chat.
      requestServiceAccess: (a) =>
        postAccessRequest(context.tenantId, context.sessionId, {
          ...a,
          mcp_server_url: matchAgentMcpServer(agent, a.service),
        }),
      // Agent-initiated skill acquisition — discovery over the tenant store
      // + curated catalog, and an attach-request card the human ratifies.
      findSkills: (query) => findSkillsForTenant(context.tenantId, query),
      requestSkill: (a) =>
        postSkillRequest(context.tenantId, agent.id, context.sessionId, a),
    });
  },
  buildHarness: () => {
    const def = new DefaultHarness();
    // Every binding the DefaultHarness would mount: environment defaults,
    // session resources (incl. the agent's own store from its memory mode)
    // and the legacy session_memory_stores rows.
    const sdkMemoryPort = createSdkMemoryPort({
      attachments: async (tenantId, sessionId) => [
        ...(await sessionMemory.attachments(tenantId, sessionId)).values(),
      ],
      memoryService,
    });
    const sdk = new ClaudeAgentSdkHarness({
      resolveMcpTarget: resolveNodeMcpProxyTarget,
      resolveSkills: (tenantId, refs) => skillStore.resolveRefs(tenantId, refs),
      // Setup-session support: the in-process oma_setup MCP server stages the
      // agent's refined harness in session metadata and, on finish, applies it
      // to the agent it belongs to.
      readSessionMetadata: async (tenantId, sessionId) =>
        (await sessionsService.get({ tenantId, sessionId }))?.metadata ?? null,
      patchSessionMetadata: async (tenantId, sessionId, patch) => {
        await sessionsService.update({ tenantId, sessionId, metadata: patch });
      },
      updateAgent: async (tenantId, agentId, patch) => {
        return await agentsService.update({ tenantId, agentId, input: patch });
      },
      // request_access + create_ambient_rule on the SDK harness — same event
      // pipeline as the DefaultHarness buildTools hooks.
      requestServiceAccess: (tenantId, sessionId, a) =>
        postAccessRequest(tenantId, sessionId, a),
      findCredentialVault: findCredentialVaultForUrl,
      attachVaultToAgent,
      reportSavedLogin: postSavedLoginLine,
      setupAccessStatus: ensureSetupAccessReconciled,
      createAmbientRule: (tenantId, sessionId, agentId, a) =>
        createAmbientRuleFromSession(tenantId, agentId, sessionId, a),
      enableMemory: (tenantId, sessionId, agentId) =>
        enableAgentMemoryFromSession(tenantId, agentId, sessionId),
      memory: sdkMemoryPort,
      findSkills: (tenantId, query) => findSkillsForTenant(tenantId, query),
      requestSkill: (tenantId, agentId, sessionId, a) =>
        postSkillRequest(tenantId, agentId, sessionId, a),
      // Self-wakeups on the in-process oma_platform server — same durable
      // session_wakeups store as the DefaultHarness and codex-sdk paths.
      scheduleWakeup: (tenantId, sessionId, agentId, a) =>
        sessionWakeups.schedule({ tenantId, sessionId, agentId, ...a }),
      cancelWakeup: (sessionId, id) => sessionWakeups.cancel(sessionId, id),
      listWakeups: (sessionId) => sessionWakeups.list(sessionId),
      recordUsage: (tenantId, sessionId, agentId, u) =>
        usageTracker
          .record({ tenantId, sessionId, agentId, harness: "claude-agent-sdk", ...u })
          .catch((err) => logger.warn({ err, op: "usage.record_failed" }, "usage record failed")),
    });
    const codexSdk = new CodexSdkHarness({
      resolveMcpTarget: resolveNodeMcpProxyTarget,
      resolveSkills: (tenantId, refs) => skillStore.resolveRefs(tenantId, refs),
      memory: sdkMemoryPort,
      readSessionMetadata: async (tenantId, sessionId) =>
        (await sessionsService.get({ tenantId, sessionId }))?.metadata ?? null,
      // G9: the Codex thread id survives an engine restart (per-key merge).
      patchSessionMetadata: async (tenantId, sessionId, patch) => {
        await sessionsService.update({ tenantId, sessionId, metadata: patch });
      },
      updateAgent: async (tenantId, agentId, patch) => {
        return await agentsService.update({ tenantId, agentId, input: patch });
      },
      requestServiceAccess: (tenantId, sessionId, a) =>
        postAccessRequest(tenantId, sessionId, a),
      createAmbientRule: (tenantId, sessionId, agentId, a) =>
        createAmbientRuleFromSession(tenantId, agentId, sessionId, a),
      enableMemory: (tenantId, sessionId, agentId) =>
        enableAgentMemoryFromSession(tenantId, agentId, sessionId),
      findSkills: (tenantId, query) => findSkillsForTenant(tenantId, query),
      requestSkill: (tenantId, agentId, sessionId, a) =>
        postSkillRequest(tenantId, agentId, sessionId, a),
      scheduleWakeup: (tenantId, sessionId, agentId, a) =>
        sessionWakeups.schedule({ tenantId, sessionId, agentId, ...a }),
      cancelWakeup: (sessionId, id) => sessionWakeups.cancel(sessionId, id),
      listWakeups: (sessionId) => sessionWakeups.list(sessionId),
      recordUsage: (tenantId, sessionId, agentId, u) =>
        usageTracker
          .record({ tenantId, sessionId, agentId, harness: "codex-sdk", ...u })
          .catch((err) => logger.warn({ err, op: "usage.record_failed" }, "usage record failed")),
    });
    // G14: Gemini CLI over ACP. The harness itself refuses every turn unless
    // OMA_ENABLE_ACP=1 and OMA_ACP_ALLOWED_AGENTS allow it (session.error).
    const acp = new AcpHarness({
      // A Gemini model card (OpenAI-compatible at generativelanguage.googleapis.com);
      // else OMA_ACP_GEMINI_API_KEY.
      resolveCredential: async (tenantId, agent) => {
        const card = await modelCardService.findByModelId({ tenantId, modelId: modelHandle(agent.model as never) });
        if (!card || !/generativelanguage\.googleapis\.com/.test(card.base_url ?? "")) return null;
        const apiKey = await modelCardService.getApiKey({ tenantId, cardId: card.id });
        return apiKey ? { apiKey, model: card.model } : null;
      },
      resolveSkills: (tenantId, refs) => skillStore.resolveRefs(tenantId, refs),
      readSessionMetadata: async (tenantId, sessionId) =>
        (await sessionsService.get({ tenantId, sessionId }))?.metadata ?? null,
      patchSessionMetadata: async (tenantId, sessionId, patch) => {
        await sessionsService.update({ tenantId, sessionId, metadata: patch });
      },
      recordUsage: (tenantId, sessionId, agentId, u) =>
        usageTracker
          .record({ tenantId, sessionId, agentId, harness: "acp", ...u })
          .catch((err) => logger.warn({ err, op: "usage.record_failed" }, "usage record failed")),
    });
    // Loaded lazily on first use: importing Pi's provider SDKs (openai,
    // @anthropic-ai/sdk, @google/genai, bedrock) at boot is dead weight for
    // deployments that never use it, and on Node 24 it intermittently
    // aborted startup (better-sqlite3 native cleanup-hook assertion).
    let pi: Promise<PiHarness> | null = null;
    const loadPi = () =>
      (pi ??= import("@open-managed-agents/agent/harness/pi").then(
        ({ PiHarness }) => new PiHarness({ resolveCredentials: resolveNodeModelCredentials }),
      ));
    return {
      run: (ctx: unknown) => {
        const c = ctx as HarnessContext;
        // Per-agent harness wins; OMA_DEFAULT_HARNESS covers agents that
        // never set one (e.g. console quick-create flows).
        const harness = c.agent?.harness ?? process.env.OMA_DEFAULT_HARNESS;
        if (harness === "claude-agent-sdk") {
          // Hard gate: by default this harness spawns Claude Code ON THE
          // HOST with tool permissions bypassed — single-operator/self-host
          // only, so it's opt-in via env rather than reachable by agent
          // config. A hosted multi-tenant deploy that opts in also sets
          // OMA_CLAUDE_ALLOWED_AGENTS, which restricts who may use it and
          // moves every tool onto the session's sandbox (see the harness).
          if (process.env.OMA_ENABLE_CLAUDE_AGENT_SDK !== "1") {
            const msg =
              "This server has the Claude Agent SDK engine switched off. Choose another " +
              "engine in the agent's settings. (It runs Claude Code on the API host, for " +
              "single-operator self-hosting: an operator enables it with OMA_ENABLE_CLAUDE_AGENT_SDK=1.)";
            c.runtime.broadcast({ type: "session.error", error: msg } as SessionEvent);
            return Promise.reject(new Error(msg));
          }
          return sdk.run(c);
        }
        if (harness === "pi") {
          // Pi agent runtime over OMA's platform tools — same tool/sandbox/
          // vault surface as the default harness, so no host gate needed.
          return loadPi().then((h) => h.run(c));
        }
        if (harness === "codex-sdk") {
          // Same hard gate as claude-agent-sdk: runs the Codex CLI ON THE
          // HOST with approvals disabled — single-operator/self-host only.
          if (process.env.OMA_ENABLE_CODEX_SDK !== "1") {
            const msg =
              "This server has the Codex SDK engine switched off. Choose another " +
              "engine in the agent's settings. (It runs the OpenAI Codex CLI on the API host, for " +
              "single-operator self-hosting: an operator enables it with OMA_ENABLE_CODEX_SDK=1.)";
            c.runtime.broadcast({ type: "session.error", error: msg } as SessionEvent);
            return Promise.reject(new Error(msg));
          }
          return codexSdk.run(c);
        }
        if (harness === "acp") return acp.run(c);
        return def.run(c);
      },
    };
  },
  buildHarnessContext: async (input) => {
    const harness = input.agent.harness ?? process.env.OMA_DEFAULT_HARNESS;
    // G3: see buildModel — nothing on a subscription session uses these.
    const creds = runsWithoutApiKey(input.agent)
      ? null
      : await resolveNodeModelCredentials(input.agent, input.tenantId);
    const runtime = new NodeHarnessRuntime({
      sessionId: input.sessionId,
      log: input.eventLog,
      hub,
      sandbox: input.sandbox,
      abortSignal: input.abortSignal,
      // DefaultHarness / Pi usage tap: span.model_request_end (and
      // compaction) events carry each model call's token buckets. The SDK
      // harnesses record through their own recordUsage dep instead.
      // model_usage.input_tokens is the TOTAL input (AI SDK semantics, which
      // Pi mirrors); the tracker stores the uncached part separately.
      // The spans name the agent's model handle (a model card's model_id,
      // which can be any name); record the model string the card actually
      // sends instead, so the call is priced and matches the card's model.
      onModelUsage: ({ model, usage }) => {
        const agentModel =
          typeof input.agent.model === "string" ? input.agent.model : input.agent.model?.id;
        const sentModel = !model || model === agentModel ? creds?.model || agentModel : model;
        const cacheRead = usage.cache_read_input_tokens ?? 0;
        const cacheWrite = usage.cache_creation_input_tokens ?? 0;
        void usageTracker
          .record({
            tenantId: input.tenantId,
            sessionId: input.sessionId,
            agentId: input.agent.id,
            harness: harness ?? "default",
            model: sentModel || "unknown",
            usage: {
              input_tokens: Math.max(0, (usage.input_tokens ?? 0) - cacheRead - cacheWrite),
              cached_input_tokens: cacheRead,
              cache_write_input_tokens: cacheWrite,
              output_tokens: usage.output_tokens ?? 0,
            },
          })
          .catch((err) => logger.warn({ err, op: "usage.record_failed" }, "usage record failed"));
      },
    });
    await runtime.refreshHistory();
    // Setup sessions replace the agent's own system prompt with the setup
    // preamble (config-designer mode) — mirrors the SDK harness. Tools are
    // swapped by the buildTools hook above; both key off metadata.oma_setup.
    const setupRow = await sessionsService.get({
      tenantId: input.tenantId,
      sessionId: input.sessionId,
    });
    const isSetup = setupRow?.metadata?.oma_setup === true;
    // Template-created agents arrive in setup with their MCP servers ALREADY
    // on the harness, so update_harness never "adds" them and no card would
    // be posted (seen live 2026-09-02: Incident commander template, four
    // servers, zero cards). Reconcile every server once per setup session:
    // verified/refreshed credential → vault attached; otherwise a connect
    // card right now. The outcome rides in the preamble so the agent tells
    // the user what's pending instead of inventing status.
    const accessStatus = isSetup
      ? await ensureSetupAccessReconciled(input.tenantId, input.sessionId, input.agent)
      : undefined;
    const rawSystemPrompt = isSetup
      ? buildSetupPrompt(input.agent, { accessStatus })
      : input.agent.system ?? "";
    // Host-workdir SDK harnesses see stores at ./memory/<name>/ (materialized
    // by sdk-harness-memory.ts, which also adds the usage guidance); every
    // sandboxed path — an agent computer included — mounts /mnt/memory.
    const hostWorkdirMemory =
      (harness === "claude-agent-sdk" && claudeSdkToolsOn(input.sandbox) === "host") ||
      (harness === "codex-sdk" && codexSdkToolsOn(input.sandbox) === "host");
    // Setup sessions get no memory reminders (and no store attached), so
    // skip the listing work for them entirely.
    const memoryContext = isSetup
      ? { storeIds: [], reminders: [] }
      : await sessionMemory.promptContext(input.tenantId, input.sessionId, {
          mountRoot: hostWorkdirMemory ? "./memory" : "/mnt/memory",
          includeGuidance: !hostWorkdirMemory,
        });
    return {
      agent: input.agent,
      userMessage: input.userMessage,
      session_id: input.sessionId,
      tenant_id: input.tenantId,
      tools: input.tools as HarnessContext["tools"],
      model: input.model,
      // Setup mode: the preamble IS the whole prompt — no platform guidance
      // (written for the working toolset) and no memory reminders.
      systemPrompt: isSetup
        ? rawSystemPrompt
        : composeSystemPrompt(rawSystemPrompt, memoryContext.reminders, {
            outputsPath: outputsPathFor(input.sandbox),
            // Python/pip are bootstrapped into Daytona boxes (the only
            // executor reporting sandboxCapabilities). Host-workdir SDK
            // harnesses and the subprocess provider run commands in the
            // main-node container, which has no python.
            pythonTooling: !hostWorkdirMemory && typeof input.sandbox?.sandboxCapabilities === "function",
            // Read off the registered tools, so the steering names only
            // what this session can actually call.
            agentComputer: agentComputerPromptOptions(input.sandbox, input.tools),
          }),
      rawSystemPrompt,
      platformReminders: isSetup ? [] : memoryContext.reminders,
      // Resolve `source: {type:"file", file_id}` image/document blocks to
      // bytes (CF SessionDO parity). Without it the console's attached
      // images reached the model as "[image file_…]" placeholder text.
      fileFetcher: async (fileId) => {
        const file = await filesService.get({ tenantId: input.tenantId, fileId });
        const object = file ? await filesBlob.get(file.r2_key) : null;
        if (!file || !object) return null;
        return { bytes: await object.bytes(), mediaType: file.media_type, filename: file.filename };
      },
      env: {
        // "" = none: a subscription engine never reads it (G3).
        ANTHROPIC_API_KEY: creds?.apiKey ?? "",
        ANTHROPIC_BASE_URL: creds?.apiCompat.startsWith("ant") ? creds.baseURL : undefined,
        memoryStoreIds: memoryContext.storeIds,
      },
      runtime,
    } satisfies HarnessContext;
  },
});

// Guaranteed Slack delivery: if a Slack-originated turn ends without the
// agent posting through the Slack MCP tools, mirror its final message to
// the originating channel/thread with the installation's bot token.
// Same token cipher domain the integrations repos use.
const slackReplyBridge = platformRootSecret
  ? new NodeSlackReplyBridge({
      sql,
      decryptToken: (cipher) =>
        new WebCryptoAesGcm(platformRootSecret, "integrations.tokens").decrypt(cipher),
    })
  : null;

/** Persist, then publish exactly the stored row (persist-before-broadcast). */
async function appendAndPublish(sessionId: string, event: SessionEvent): Promise<SessionEvent> {
  const stored = await newEventLog(sessionId).appendAsync(event);
  hub.publish(sessionId, stored);
  return stored;
}

/** A queue input that failed before its turn promoted it would vanish from
 *  the transcript (it only lives in session_work_items) — record it. */
async function ensurePromoted(item: { sessionId: string; eventId: string; event: SessionEvent }): Promise<void> {
  if (await newEventLog(item.sessionId).hasEventAsync(item.eventId)) return;
  await appendAndPublish(item.sessionId, {
    ...item.event,
    id: item.eventId,
    processed_at: new Date().toISOString(),
  } as SessionEvent);
}

// Turn queue + pending queue + leases. See node-session-work-queue.ts for
// the recovery policy (stale lease → resume with orphan reconciliation,
// capped at OMA_TURN_MAX_ATTEMPTS, then dead-letter + session.error).
const sessionWorkQueue = new NodeSessionWorkQueue({
  sql,
  dialect,
  staleAfterMs: parsePositiveIntEnv(process.env.OMA_TURN_LEASE_MS),
  maxAttempts: parsePositiveIntEnv(process.env.OMA_TURN_MAX_ATTEMPTS),
  run: async (item, ctx) => {
    const entry = await sessionRegistry.getOrCreate(item.sessionId, item.tenantId);
    await entry.sandbox.setTurnActive?.(true);
    let turnSettled = false;
    try {
      // On a reclaimed item whose turn already ended (crash after the
      // final session.status_idle, before markDone) the machine returns
      // alreadyCompleted without calling the model; the queue then just
      // acknowledges the item.
      await entry.machine.runTurn(item.agentId, item.event, {
        signal: ctx.signal,
        // Every event this turn writes is fenced on the lease epoch: once
        // another worker reclaims the item, our writes are rejected.
        eventLog: entry.eventLog.withGuard(ctx.guard),
        pendingSeq: item.pendingSeq,
        // The queue guarantees exclusive ownership of the session, so a
        // leftover running turn marker is an orphan of a dead attempt.
        recoverOrphans: true,
      });
      turnSettled = true;
    } finally {
      // Post-turn cleanup. Once the turn has durably ended, a cleanup
      // failure must not fail the item (that would append a misleading
      // session.error after the turn's idle); log it and acknowledge.
      const browser = sessionBrowsers.get(item.sessionId);
      sessionBrowsers.delete(item.sessionId);
      try {
        try {
          await browser?.dispose();
        } finally {
          await entry.sandbox.setTurnActive?.(false);
        }
      } catch (cleanupErr) {
        // Never mask the turn's own error, and never fail a finished turn.
        logger.warn(
          {
            err: cleanupErr,
            op: "work_queue.post_turn_cleanup_failed",
            session_id: item.sessionId,
            turn: turnSettled ? "completed" : "failed",
          },
          "post-turn cleanup failed",
        );
      }
    }
    // Best-effort, never throws — a Slack hiccup must not fail the turn.
    if (item.event.type === "user.message") {
      await slackReplyBridge?.mirrorTurnReply({
        tenantId: item.tenantId,
        sessionId: item.sessionId,
        triggerEvent: item.event,
      });
    }
  },
  onError: async (item, err) => {
    // The machine already recorded session.error for harness failures;
    // only failures before/around the machine (session build, agent
    // lookup, ...) need one here.
    if (sessionErrorAlreadyEmitted(err)) return;
    await ensurePromoted(item);
    await appendAndPublish(item.sessionId, {
      type: "session.error",
      error: "harness_turn_failed",
      message: err instanceof Error ? err.message : String(err),
      work_item_id: item.id,
    } as unknown as SessionEvent);
  },
  onAbandoned: async (item, reason) => {
    await ensurePromoted(item);
    await appendAndPublish(item.sessionId, {
      type: "session.error",
      error: reason === "dead" ? "turn_abandoned" : "turn_interrupted",
      message:
        reason === "dead"
          ? `turn abandoned after ${item.attempts} attempt(s): the worker running it kept dying before it could finish`
          : "the worker running this turn died after it was interrupted",
      work_item_id: item.id,
    } as unknown as SessionEvent);
    // Reconcile the dead attempt's turn marker + cut-off tool calls so the
    // session reads idle and the next message sees a valid history.
    const entry = await sessionRegistry.getOrCreate(item.sessionId, item.tenantId);
    await entry.machine.onWake();
    await appendAndPublish(item.sessionId, { type: "session.status_idle" } as SessionEvent);
  },
});
await sessionWorkQueue.ensureSchema();

// Durable session wakeups — fired by the scheduler's session-wakeups job;
// synthetic user.message events flow through the same work queue as real
// ones so turn ordering and crash recovery hold.
const sessionWakeups = new NodeSessionWakeups({
  sql,
  dialect,
  enqueue: async (item) => {
    await sessionWorkQueue.enqueue(item);
    void sessionWorkQueue.wake(item.sessionId);
  },
  persistEvent: async (sessionId, event) => {
    // The wakeup's synthetic user.message is a queue input: the machine
    // promotes it into the log when its turn starts. Appending it at fire
    // time would interleave it into a turn that's still running.
    if (event.type === "user.message") return;
    await appendAndPublish(sessionId, event);
  },
  hasEvent: async (sessionId, eventId) =>
    (await newEventLog(sessionId).hasEventAsync(eventId)) ||
    (await sessionWorkQueue.hasEvent(sessionId, eventId)),
});
await sessionWakeups.ensureSchema();

// Token/cost usage analytics (console Usage page, Home tiles, Models spend).
// Rows are written by every harness path; the report is GET /v1/usage. The
// table's DDL is owned by ensureSchema (no drizzle migration). History
// starts on the day this ships.
const usageTracker = new NodeUsageTracker({ sql, dialect });
await usageTracker.ensureSchema();

// Optional `Idempotency-Key` on POST /v1/sessions/:id/events: a repeat key
// for the same session within 24 h replays the first response and appends
// nothing. Unused (no rows) unless a client sends the header. DDL owned by
// ensureSchema, like the session tables above.
const sessionEventIdempotency = new NodeSessionEventIdempotency({ sql, dialect });
await sessionEventIdempotency.ensureSchema();

await sessionRegistry.bootstrap();
void sessionWorkQueue.sweep().catch((err) => {
  logger.error({ err, op: "session_work_queue.bootstrap_failed" }, "session work queue bootstrap failed");
});
// Periodic reclaim pump: stale leases (crashed replica, deploy overlap)
// are resumed without waiting for a restart or a new event.
sessionWorkQueue.start();

// ─── Services bundle ────────────────────────────────────────────────────

const kv = new SqlKvStore({ db: drizzleDb, tenantId: "default" });

const services: RouteServices = {
  sql,
  agents: agentsService,
  ambientRules: ambientRulesService,
  permissionGrants: permissionGrantService,
  vaults: vaultService,
  credentials: credentialService,
  memory: memoryService,
  sessions: sessionsService,
  // Lets POST /v1/sessions/:id/resources 404 an unknown (or another
  // tenant's) file_id before it persists an attachment row.
  files: filesService,
  kv,
  newEventLog,
  hub: {
    publish: (sid, ev) => hub.publish(sid, ev as SessionEvent),
    attach: (sid, writer) => hub.attach(sid, writer),
  },
  sessionRegistry: {
    enqueueUserMessage: (sid, tenantId, agentId, ev) => {
      // Auto-title on first message — "Untitled" rows are unscannable in
      // session lists. Best-effort; never blocks the turn.
      void (async () => {
        const s = await sessionsService.get({ tenantId, sessionId: sid }).catch(() => null);
        if (!s || s.title) return;
        const text = ((ev as { content?: Array<{ type?: string; text?: string }> }).content ?? [])
          .map((b) => (b?.type === "text" ? (b.text ?? "") : ""))
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        if (!text) return;
        const title = text.length > 48 ? `${text.slice(0, 48).trimEnd()}…` : text;
        await sessionsService.update({ tenantId, sessionId: sid, title }).catch(() => {});
      })();
      void sessionWorkQueue
        .enqueue({
          tenantId,
          sessionId: sid,
          agentId,
          event: ev as import("@open-managed-agents/shared").UserMessageEvent,
        })
        .then(() => sessionWorkQueue.wake(sid))
        .catch((err) => {
          logger.error(
            { err, op: "session.work_queue.failed", session_id: sid, agent_id: agentId },
            "session work queue failed",
          );
          void newEventLog(sid).appendAsync({
            type: "session.error",
            error: "harness_turn_failed",
            message: err instanceof Error ? err.message : String(err),
          } as unknown as SessionEvent);
        });
    },
    interrupt: (sid) => {
      sessionRegistry.interrupt?.(sid);
    },
  },
  background: {
    run: (p) => {
      void p.catch((err) =>
        logger.error({ err, op: "main-node.background.failed" }, "background task failed"),
      );
    },
  },
  outputsRoot,
  logger,
  metrics,
  tracer,
};

// ─── API key storage (SQL) ──────────────────────────────────────────────

const apiKeyStorage: ApiKeyStorage = {
  async insert({ id, hash, prefix, record }) {
    await sql
      .prepare(
        `INSERT INTO api_keys (id, tenant_id, user_id, name, prefix, hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        record.tenant_id,
        record.user_id ?? null,
        record.name,
        prefix,
        hash,
        Date.parse(record.created_at),
      )
      .run();
  },
  async listByTenant(tenantId) {
    const r = await sql
      .prepare(
        `SELECT id, name, prefix, created_at FROM api_keys
          WHERE tenant_id = ? AND revoked_at IS NULL
          ORDER BY created_at DESC`,
      )
      .bind(tenantId)
      .all<{ id: string; name: string; prefix: string; created_at: number }>();
    return (r.results ?? []).map<ApiKeyMeta>((row) => ({
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      created_at: new Date(row.created_at).toISOString(),
    }));
  },
  async findByHash(hash) {
    const row = await sql
      .prepare(
        `SELECT id, tenant_id, user_id, name, created_at FROM api_keys
          WHERE hash = ? AND revoked_at IS NULL`,
      )
      .bind(hash)
      .first<{
        id: string;
        tenant_id: string;
        user_id: string | null;
        name: string;
        created_at: number;
      }>();
    if (!row) return null;
    const rec: ApiKeyRecord = {
      id: row.id,
      tenant_id: row.tenant_id,
      ...(row.user_id ? { user_id: row.user_id } : {}),
      name: row.name,
      created_at: new Date(row.created_at).toISOString(),
    };
    return rec;
  },
  async deleteById(tenantId, id) {
    const r = await sql
      .prepare(
        `UPDATE api_keys SET revoked_at = ? WHERE tenant_id = ? AND id = ? AND revoked_at IS NULL`,
      )
      .bind(Date.now(), tenantId, id)
      .run();
    return (r.meta?.changes ?? 0) > 0;
  },
};

// ─── HTTP ───────────────────────────────────────────────────────────────

const app = new Hono<{
  Variables: { tenant_id: string; user_id?: string };
}>();

// Observability middleware first so it captures auth failures, rate-limit
// rejects, and unhandled exceptions. Mirrors apps/main's CF wiring.
app.use("*", requestMetrics({ recorder: metrics }));
app.use("*", tracerMiddleware({ tracer }));

// Prometheus scrape endpoint. When METRICS_BIND_TOKEN is set, callers must
// pass it in `x-metrics-token`; absent, the endpoint is open on the same
// port (acceptable for self-host single-operator deploys, documented in
// .env.example). For prod, ops should either set the token or front the
// app with a reverse proxy that filters /metrics.
const metricsToken = process.env.METRICS_BIND_TOKEN;
app.get("/metrics", async (c) => {
  if (metricsToken && c.req.header("x-metrics-token") !== metricsToken) {
    return c.text("forbidden", 403);
  }
  const text = await metrics.getPromText();
  return new Response(text, {
    headers: { "Content-Type": metrics.promContentType() },
  });
});

app.get("/health", (c) =>
  c.json({
    status: "ok",
    runtime: "node",
    pid: process.pid,
    uptime_s: Math.round(process.uptime()),
    auth: authDisabled
      ? "disabled"
      : usePostgres
        ? "better-auth-pg"
        : "better-auth-sqlite",
    backends: {
      agents: dialect,
      events: dialect,
      hub: usePostgres ? "pg-notify" : "in-process",
      memory_blobs: memoryBlobDescription,
      db: backendDescription,
    },
  }),
);

app.get("/auth-info", (c) =>
  c.json({
    auth_disabled: authDisabled,
    providers: authDisabled
      ? []
      : clerkOnly
        ? ["clerk"]
        : [
            "email",
            ...(process.env.AUTH_REQUIRE_EMAIL_VERIFY === "1" ? ["email-otp"] : []),
            ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
              ? ["google"]
              : []),
            ...(process.env.GITHUB_AUTH_CLIENT_ID && process.env.GITHUB_AUTH_CLIENT_SECRET
              ? ["github"]
              : []),
            ...(clerkConfig ? ["clerk"] : []),
          ],
    turnstile_site_key: null,
  }),
);

if (authDisabled) {
  app.on(["GET", "POST"], "/auth/get-session", (c) => c.json(null));
}

if (auth) {
  app.on(["GET", "POST"], "/auth/*", (c) => auth!.handler(c.req.raw));
}

// Clerk webhooks (user sync + billing) — public route on the root app
// (svix signature IS the auth; the v1 auth middleware never sees this).
if (clerkConfig && clerkStore) {
  app.post("/clerk/webhook", async (c) => {
    const rawBody = await c.req.text();
    const result = await handleClerkWebhook({
      config: clerkConfig,
      store: clerkStore,
      rawBody,
      headers: {
        svixId: c.req.header("svix-id"),
        svixTimestamp: c.req.header("svix-timestamp"),
        svixSignature: c.req.header("svix-signature"),
      },
    });
    return c.json(result.body, result.status as 200);
  });
}

// Auth middleware via packages/auth — same five-priority resolution as
// apps/main on CF.
const authMw = buildAuthMw({
  disabled: authDisabled,
  bypassPath: (path) => path === "/health" || path.startsWith("/auth/"),
  resolveSession: async (headers, request) => {
    if (auth) {
      const session = (await auth.api.getSession({ headers })) as
        | { user?: { id: string; email?: string | null; name?: string | null } }
        | null;
      if (session?.user) {
        return {
          userId: session.user.id,
          email: session.user.email ?? null,
          name: session.user.name ?? null,
        };
      }
    }
    // Clerk session JWT — `Authorization: Bearer <token>` (API keys use
    // the x-api-key header, so there's no collision on Bearer), or Clerk's
    // __session cookie on the MCP OAuth popup's navigations only.
    if (clerkVerifier && clerkStore) {
      const token = clerkSessionTokenFrom(headers, request);
      if (token) {
        try {
          const verified = await clerkVerifier.verify(token);
          let row = await clerkStore.getByClerkId(verified.userId);
          if (!row) {
            // JIT provision when the user.created webhook hasn't landed
            // yet (or isn't configured): tenant + membership + clerk_users
            // row keyed by the Clerk user id. The webhook enriches later.
            row = await clerkStore.upsertUser({ id: verified.userId });
          }
          // Claims are authoritative only when the token actually carries
          // billing claims — absent pla/fea must not clobber webhook state.
          if (
            row &&
            verified.hasBillingClaims &&
            row.plan !== verified.entitlements.plan
          ) {
            await clerkStore.syncEntitlementsFromClaims(verified.userId, verified.entitlements);
          }
          // Active organization → route to the org's tenant (validated
          // against membership by the middleware before it takes effect).
          let tenantHint: string | null = null;
          if (verified.orgId) {
            const org = await clerkStore.getOrg(verified.orgId);
            if (org?.tenant_id && !org.deleted_at) tenantHint = org.tenant_id;
          }
          return {
            userId: verified.userId,
            email: row?.email ?? null,
            name: row?.name ?? null,
            tenantHint,
          };
        } catch (err) {
          logger.debug?.({ err, op: "main-node.clerk.verify_failed" }, "clerk token rejected");
          return null;
        }
      }
    }
    return null;
  },
  resolveApiKey: async (apiKey) => {
    const hash = await sha256Hex(apiKey);
    const rec = await apiKeyStorage.findByHash(hash);
    if (!rec) return null;
    return { tenantId: rec.tenant_id, userId: rec.user_id };
  },
  defaultTenantForUser: async (userId) => {
    const row = await sql
      .prepare(
        `SELECT tenant_id FROM membership WHERE user_id = ? ORDER BY created_at ASC, tenant_id ASC LIMIT 1`,
      )
      .bind(userId)
      .first<{ tenant_id: string }>();
    return row?.tenant_id ?? null;
  },
  hasMembership: async (userId, tenantId) => {
    const row = await sql
      .prepare(
        `SELECT 1 AS one FROM membership WHERE user_id = ? AND tenant_id = ? LIMIT 1`,
      )
      .bind(userId, tenantId)
      .first<{ one: number }>();
    return row !== null;
  },
  ensureTenantForUser: (s) => ensureTenantSqlite(sql, s.userId, s.name, s.email),
});

const v1 = new Hono<{
  Variables: { tenant_id: string; user_id?: string };
}>();
v1.use("*", authMw);
v1.use("*", async (c, next) => {
  await ensureTenantDefaults(c.var.tenant_id);
  await next();
});

v1.route("/agents", buildAgentComputerRoutes({
  machines: agentMachines,
  // Per agent: a computer environment works before its first session too.
  supported: async (tenantId, agentId) => {
    const agent = await agentsService.get({ tenantId, agentId });
    if (!agent) return false;
    return agentComputerEnabled(await agentDefaultSandboxEnv(tenantId, agent).catch(() => ({})));
  },
  spec: async (tenantId, agentId) => {
    const agent = await agentsService.get({ tenantId, agentId });
    if (!agent) throw new Error('Agent not found');
    return agentComputerSpec(await agentDefaultSandboxEnv(tenantId, agent));
  },
  agentExists: async (tenantId, agentId) => !!await agentsService.get({ tenantId, agentId }).catch(() => null),
  desktopTicket: (tenantId, agentId) => desktopGateway.issue(tenantId, agentId),
  screenshot: async (tenantId, agentId, row) => {
    if (row.config.desktop) {
      // A picture only reads the screen: it takes no lifecycle lock, so the
      // agent's own computer_* calls never queue behind a viewer's poll, and
      // a session attaching to this running computer (which holds the lease)
      // doesn't blank it. It does not count as activity that keeps the
      // computer awake.
      const box = await agentMachines.getBox(tenantId, agentId);
      if (!box?.sb.computerUse) return null;
      try {
        const shot = await box.sb.computerUse.screenshot.takeFullScreen();
        if (!shot.screenshot) throw new Error('Daytona returned an empty desktop screenshot');
        return Buffer.from(shot.screenshot.replace(/^data:image\/png;base64,/, ''), 'base64');
      } catch (err) {
        // Mid-start the desktop may not answer yet: not running, not a failure.
        if (row.state !== 'running') return null;
        throw err;
      }
    }
    // Chromium's start script must not run while a start restores its profile.
    if (row.state !== 'running') return null;
    return agentMachines.withLock(row.id, async () => {
    const box = await agentMachines.getBox(tenantId, agentId);
    if (!box) return null;
    await machineStore.update(row.id, { lastActiveAt: Date.now() }, Date.now());
    const browser = createSandboxBrowserHarness({
      getBrowserEndpoint: () => resolveAgentComputerBrowser(box.sb, box.generation),
    });
    const session = await browser.launch();
    try {
      const image = await (await session.page()).screenshot({ type: "png" });
      return image instanceof Uint8Array ? image : Buffer.from(image.toString("base64"), "base64");
    } finally {
      await session.close();
    }
    });
  },
  logError: err => logger.warn({ err, op: "agent_computer.request_failed" }, "computer request failed"),
}));

// ── Evidence export — read-only audit projections (authority record) ──
// Capability statement, approval history, activity log. Registered before
// the /agents route mount so the literal /evidence/* segments can never be
// swallowed by a param sub-route (same ordering gotcha as /skills/catalog
// vs /skills/:id). All queries are tenant-scoped; nothing here writes.

// GET /v1/agents/:id/evidence/capability — the agent's tool surface
// evaluated through its active baseline grant.
v1.get("/agents/:id/evidence/capability", async (c) => {
  const tenantId = c.var.tenant_id;
  const agentId = c.req.param("id");
  const agent = await agentsService.get({ tenantId, agentId });
  if (!agent) return c.json({ error: "Agent not found" }, 404);
  const policy = await permissionGrantService.resolveEffectivePolicy({
    tenantId,
    agentId,
  });
  const { entries, notes } = computeCapabilityStatement({
    // Same enablement logic buildTools() runs, so the statement reflects the
    // agent's ACTUAL registered surface: toolset config can disable defaults
    // and opt into browser. Intersect with ALL_TOOLS — unknown names in a
    // config never register, so they must not appear as capabilities.
    builtinTools: [...getEnabledTools(agent.tools, {
      // An agent computer's browser is on unless the agent turned it off.
      browserByDefault: agentComputerBrowserEnabled(
        await agentDefaultSandboxEnv(tenantId, agent).catch(() => ({})),
      ),
    })].filter((n) => ALL_TOOLS.includes(n)),
    agent,
    policy,
  });
  return c.json({
    agent_id: agentId,
    grant_id: policy?.grant_id ?? null,
    grant_version: policy?.grant_version ?? null,
    generated_at: new Date().toISOString(),
    entries,
    notes,
  });
});

// POST /v1/sessions/:id/composio/graft { toolkit, vault_id } — after a
// Composio access grant, attach the connection to the session's AGENT.
// The connect card only puts the account in a vault; an agent created with
// no Composio wiring (no tool-router mcp_server, no default_vault_ids)
// otherwise never sees the toolkit's tools — observed live: LinkedIn OAuth
// succeeded but every session, including scheduled ones, had zero LinkedIn
// actions. Ensures a tool-router credential covering the toolkit exists in
// the vault, adds the composio mcp_server to the agent, and links the vault.
const composioGraftRoutes = new Hono<{ Variables: { tenant_id: string; user_id?: string } }>();
composioGraftRoutes.post("/:id/composio/graft", async (c) => {
  const tenantId = c.var.tenant_id;
  const sessionId = c.req.param("id");
  type GraftBody = { toolkit?: string; vault_id?: string; router_vault_id?: string; toolkits?: unknown };
  const body = await c.req.json<GraftBody>().catch(() => ({}) as GraftBody);
  // Composio slugs are bare alphanumerics ("google-drive" → googledrive).
  const toolkit = (body.toolkit ?? "").trim().toLowerCase().replace(/[-_.\s]+/g, "");
  const vaultId = (body.vault_id ?? "").trim();
  if (!toolkit || !vaultId) {
    return c.json({ error: "toolkit and vault_id are required" }, 400);
  }
  const session = await sessionsService.get({ tenantId, sessionId });
  if (!session?.agent_id) return c.json({ error: "Session has no agent" }, 404);
  const agent = await agentsService.get({ tenantId, agentId: session.agent_id });
  if (!agent) return c.json({ error: "Agent not found" }, 404);

  // Scoped mode (router_vault_id): the agent gets its OWN router for exactly
  // `toolkits` (+ the granted one) instead of the shared vault's router.
  const routerVaultId = typeof body.router_vault_id === "string" ? body.router_vault_id.trim() : "";
  if (routerVaultId) {
    const priorMeta = (agent.metadata as Record<string, unknown> | null) ?? {};
    const current = priorMeta.composio_router_vault_id === routerVaultId ? priorMeta.composio_toolkits : [];
    const scoped = await scopeAgentComposio(composioScopeDeps, {
      tenantId,
      agentId: agent.id,
      sessionId,
      sourceVaultId: vaultId,
      routerVaultId,
      toolkits: Array.isArray(body.toolkits) ? normalizeToolkitList(body.toolkits) : normalizeToolkitList(current),
      grantedToolkit: toolkit,
    });
    if (!scoped.ok) return c.json({ error: scoped.error }, scoped.status);
    return c.json(scoped);
  }

  const metadata = { ...((agent.metadata as Record<string, unknown> | null) ?? {}) };
  const priorToolkits = Array.isArray(metadata.composio_toolkits)
    ? metadata.composio_toolkits.filter((t): t is string => typeof t === "string")
    : [];
  const toolkits = [...new Set([...priorToolkits, toolkit])];

  // Vault: (re)provision the tool-router credential, binding the toolkits'
  // ACTIVE connected accounts. Always re-provision after a grant: a session
  // created before the OAuth completed (the link route re-provisions at
  // LINK time, minutes before the popup finishes) treats the toolkit as
  // unconnected forever — observed live: linkedin account ACTIVE, yet the
  // router session reported "no active LinkedIn authentication".
  const key = await composioKeyForTenant(tenantId).catch(() => null);
  if (!key) {
    return c.json({ error: "No Composio API key configured for this workspace" }, 503);
  }
  type RouterAuth = {
    type?: string;
    mcp_server_url?: string;
    api_key?: string;
    api_key_env?: string;
    composio_user_id?: string;
    composio_session_id?: string;
    composio_toolkits?: string[];
    composio_connected_accounts?: Record<string, string>;
    composio_connected_account_ids?: string[];
    composio_auth_configs?: Record<string, string>;
    composio_auth_config_ids?: string[];
    composio_previous_mcp_server_urls?: string[];
  };
  const authOf = (cr: unknown) => (cr as { auth?: RouterAuth }).auth;
  // Every router rotation in a vault runs under the refresher's vault lock
  // (session-start repair, refresh endpoint, toolkit add): read and rotate
  // inside it, so a repair racing this graft can't leave two active
  // routers claiming the same lineage.
  type GraftOutcome =
    | { ok: true; allToolkits: string[]; connectedAccounts: Record<string, string> }
    | { ok: false; status: 403 | 409 | 502; error: string };
  const outcome = await composioRouterRefresher.withVaultLock(tenantId, vaultId, async (): Promise<GraftOutcome> => {
    const creds = await credentialService.list({ tenantId, vaultId });
    // The vault's tool-router credential — never the bare API-key credential
    // (composio_mcp + generic URL, no session) the console's Apps page
    // stores: re-provisioning "from" that one used to archive the tenant's
    // pasted key.
    const active = creds.find(
      (cr) => !cr.archived_at && authOf(cr)?.type === "composio_mcp" && !!authOf(cr)?.composio_session_id,
    );
    const activeAuth = active ? authOf(active)! : null;
    const composioUserId = activeAuth?.composio_user_id || `oma:${tenantId}:${vaultId}`;
    if (key.source === "platform" && !isTenantScopedComposioUserId(composioUserId, tenantId)) {
      return { ok: false, status: 403, error: "This vault's Composio user belongs to another workspace" };
    }
    const allToolkits = [
      ...new Set([
        ...(activeAuth?.composio_toolkits ?? []).map((t) => t.toLowerCase()),
        ...toolkits,
      ]),
    ];
    const accounts = await listAllComposioConnectedAccounts({ apiKey: key.apiKey }, composioUserId)
      .catch(() => null);
    if (!accounts) {
      return { ok: false, status: 502, error: "Could not list Composio connected accounts — retry in a moment." };
    }
    // Keep the router's other bindings while they are bindable; the
    // just-granted toolkit takes its NEWEST ACTIVE account (the one this
    // grant's OAuth produced), not an older one the router held.
    const carry = activeAuth ? routerCarryOver(activeAuth) : {};
    const keep: Record<string, string | string[]> = { ...(carry.preferredAccounts ?? {}) };
    for (const id of carry.preferredAccountIds ?? []) {
      const acct = accounts.find((a) => a.id === id);
      const slug = (acct?.toolkit?.slug ?? "").toLowerCase();
      if (slug && !keep[slug]) keep[slug] = id;
    }
    delete keep[toolkit];
    const connectedAccounts = selectComposioAccountBindings({
      accounts,
      userId: composioUserId,
      enabled: allToolkits,
      preferred: keep,
    });
    if (!connectedAccounts[toolkit]) {
      return {
        ok: false,
        status: 409,
        error: `No active ${toolkit} account was found in this vault. Complete provider authorization and retry.`,
      };
    }
    const router = await provisionComposioToolRouter(
      { apiKey: key.apiKey },
      {
        userId: composioUserId,
        enabled: allToolkits,
        accounts,
        preferredAccounts: connectedAccounts,
        authConfigs: carry.authConfigs,
        authConfigIds: carry.authConfigIds,
      },
    );
    // Same shape the composio_tool_router_session route stores: env
    // pointer for the platform key, raw key for a tenant-level one.
    const rotated = await rotateRouterCredential(credentialService as never, {
      tenantId,
      vaultId,
      replaced: active ?? null,
      displayName: active?.display_name ?? `Composio Tool Router (${agent.name})`,
      auth: composioRouterAuth({
        key: key.source === "platform" ? { api_key_env: "COMPOSIO_API_KEY" } : { api_key: key.apiKey },
        userId: composioUserId,
        router,
        enabled: allToolkits,
        authConfigIds: activeAuth?.composio_auth_config_ids,
        replacedUrls: activeAuth
          ? [activeAuth.mcp_server_url, ...(activeAuth.composio_previous_mcp_server_urls ?? [])]
          : [],
      }),
    });
    if (active) composioRouterRefresher.markReplaced(tenantId, active.id);
    if (rotated.conflict) {
      return { ok: false, status: 409, error: "The vault's Composio router changed meanwhile — retry." };
    }
    return { ok: true, allToolkits, connectedAccounts: router.connectedAccounts };
  });
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  const { allToolkits, connectedAccounts } = outcome;
  const credentialCreated = true;

  // Agent: tool-router mcp_server + vault link + toolkit list.
  const servers = [...(agent.mcp_servers ?? [])];
  const hasComposio = servers.some(
    (s) => typeof s?.url === "string" && s.url.includes("composio.dev/tool_router"),
  );
  if (!hasComposio) {
    servers.push({ name: "composio", type: "url", url: COMPOSIO_TOOL_ROUTER_URL });
  }
  const vaultIds = Array.isArray(metadata.default_vault_ids)
    ? metadata.default_vault_ids.filter((v): v is string => typeof v === "string")
    : [];
  metadata.default_vault_ids = [...new Set([...vaultIds, vaultId])];
  metadata.composio_toolkits = allToolkits;
  await agentsService.update({
    tenantId,
    agentId: agent.id,
    input: { mcp_servers: servers, metadata },
  });
  // Sessions freeze the agent at creation: without this the chat that asked
  // for access kept running with no Composio tools while new sessions had
  // them. Merge the same wiring into this session and the agent's other open
  // ones so their next turn sees the toolkit.
  const refreshedSessions = await refreshSessionsAfterGraft(
    sessionsService,
    {
      tenantId,
      agentId: agent.id,
      sessionId,
      server: { name: "composio", type: "url", url: COMPOSIO_TOOL_ROUTER_URL },
      isComposioServer: (s) => typeof s?.url === "string" && s.url.includes("composio.dev/tool_router"),
      vaultId,
      toolkits: allToolkits,
    },
    (sid, err) =>
      logger.warn({ err, op: "composio.graft_session_refresh_failed", session_id: sid }, "graft: session snapshot refresh failed"),
  );
  return c.json({
    ok: true,
    attached_server: !hasComposio,
    credential_created: credentialCreated,
    toolkits: allToolkits,
    connected_accounts: connectedAccounts,
    refreshed_sessions: refreshedSessions,
  });
});

// POST /v1/sessions/:id/access/attach { service, vault_id, mcp_server_url }
// — the connect card's API-key path saved a static_bearer credential into
// a vault; attach that vault to the session's agent and declare the server
// (the OAuth callback does the same via recordAccessGrant). Vault
// credentials only authenticate declared servers, so without this a key
// saved for a server the agent doesn't list would never be used.
composioGraftRoutes.post("/:id/access/attach", async (c) => {
  const tenantId = c.var.tenant_id;
  const body = await c.req
    .json<{ service?: string; vault_id?: string; mcp_server_url?: string }>()
    .catch(() => ({}) as { service?: string; vault_id?: string; mcp_server_url?: string });
  const vaultId = (body.vault_id ?? "").trim();
  const mcpServerUrl = (body.mcp_server_url ?? "").trim();
  const service = (body.service ?? "").trim().toLowerCase();
  if (!vaultId || !mcpServerUrl) {
    return c.json({ error: "vault_id and mcp_server_url are required" }, 400);
  }
  const session = await sessionsService.get({ tenantId, sessionId: c.req.param("id") });
  if (!session?.agent_id) return c.json({ error: "Session has no agent" }, 404);
  // Only a vault of this tenant that really holds a live credential for
  // the server — this route must not become a way to graft arbitrary URLs.
  const creds = await credentialService.list({ tenantId, vaultId }).catch(() => []);
  const holds = creds.some((cred) => {
    if ((cred as { archived_at?: string | null }).archived_at) return false;
    const auth = (cred as unknown as { auth?: { type?: string; mcp_server_url?: string } }).auth;
    return !!auth && credentialMatchesMcpServerUrl(auth, mcpServerUrl);
  });
  if (!holds) return c.json({ error: "No credential for this server in that vault" }, 404);
  await attachGrantToAgent(agentsService, tenantId, session.agent_id, { vaultId, mcpServerUrl, service });
  return c.json({ ok: true });
});

v1.route("/sessions", composioGraftRoutes);

// Per-agent Composio scope (see lib/composio-agent-scope.ts).
const composioScopeDeps: ComposioScopeDeps = {
  agents: agentsService as never,
  sessions: sessionsService as never,
  credentials: credentialService as never,
  withVaultLock: (tenantId, vaultId, fn) => composioRouterRefresher.withVaultLock(tenantId, vaultId, fn),
  markReplaced: (tenantId, credentialId) => composioRouterRefresher.markReplaced(tenantId, credentialId),
  composioKey: (tenantId) => composioKeyForTenant(tenantId),
  // A getter: COMPOSIO_TOOL_ROUTER_URL is declared further down (TDZ at load).
  get routerServer() {
    return { name: "composio", type: "url" as const, url: COMPOSIO_TOOL_ROUTER_URL };
  },
  isComposioServer: (s) => typeof s?.url === "string" && s.url.includes("composio.dev/tool_router"),
  onSessionError: (sid, err) =>
    logger.warn({ err, op: "composio.scope_session_refresh_failed", session_id: sid }, "scope: session snapshot refresh failed"),
};

// POST /v1/agents/:id/composio/scope { vault_id, router_vault_id, toolkits }
// — set EXACTLY which Composio toolkits the agent can use, through its own
// router in `router_vault_id` (one of its vaults); accounts come from
// `vault_id`'s Composio user, and that shared vault is unlinked from the
// agent and its open sessions. `toolkits: []` removes Composio. No grant
// check (no new OAuth): used to migrate agents grafted onto a shared router
// and to remove apps.
v1.post("/agents/:id/composio/scope", async (c) => {
  const tenantId = c.var.tenant_id;
  type ScopeBody = { vault_id?: unknown; router_vault_id?: unknown; toolkits?: unknown };
  const body = await c.req.json<ScopeBody>().catch(() => ({}) as ScopeBody);
  if (!Array.isArray(body.toolkits)) return c.json({ error: "toolkits (array) is required" }, 400);
  const result = await scopeAgentComposio(composioScopeDeps, {
    tenantId,
    agentId: c.req.param("id"),
    sourceVaultId: typeof body.vault_id === "string" ? body.vault_id.trim() : "",
    routerVaultId: typeof body.router_vault_id === "string" ? body.router_vault_id.trim() : "",
    toolkits: normalizeToolkitList(body.toolkits),
  });
  if (!result.ok) return c.json({ error: result.error }, result.status);
  return c.json(result);
});

// GET /v1/agents/:id/evidence/approvals — grant version lineage with
// per-version rule diffs (who approved which change, when).
v1.get("/agents/:id/evidence/approvals", async (c) => {
  const tenantId = c.var.tenant_id;
  const agentId = c.req.param("id");
  const agent = await agentsService.get({ tenantId, agentId });
  if (!agent) return c.json({ error: "Agent not found" }, 404);
  const versions = await permissionGrantService.listBaselineVersions({
    tenantId,
    agentId,
  });
  return c.json({ agent_id: agentId, versions: buildApprovalHistory(versions) });
});

// GET /v1/agents/:id/evidence/activity?from=&to=&format= — audit frames +
// per-session tool-use counts from the event log. format=csv streams a
// text/csv attachment; default is JSON. Capped at 5000 rows.
v1.get("/agents/:id/evidence/activity", async (c) => {
  const tenantId = c.var.tenant_id;
  const agentId = c.req.param("id");
  const agent = await agentsService.get({ tenantId, agentId });
  if (!agent) return c.json({ error: "Agent not found" }, 404);
  const parseTs = (raw: string | undefined, fallback: number): number | null => {
    if (raw === undefined || raw === "") return fallback;
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? null : ms;
  };
  const now = Date.now();
  const fromMs = parseTs(c.req.query("from"), now - 7 * 24 * 60 * 60 * 1000);
  const toMs = parseTs(c.req.query("to"), now);
  if (fromMs === null || toMs === null) {
    return c.json({ error: "from/to must be ISO-8601 timestamps" }, 400);
  }
  const { events, tool_use, truncated } = await queryEvidenceActivity({
    sql,
    tenantId,
    agentId,
    fromMs,
    toMs,
  });
  if (c.req.query("format") === "csv") {
    return new Response(formatActivityCsv(events), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="evidence-activity-${agentId}.csv"`,
      },
    });
  }
  return c.json({
    agent_id: agentId,
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    events,
    tool_use,
    truncated,
    row_cap: EVIDENCE_ACTIVITY_ROW_CAP,
  });
});

// Mount route bundles. Same paths CF uses; behavior preserved.
// Flat per-tenant agent cap (MAX_AGENTS_PER_TENANT) — interim production
// guard for every tenant until billing entitlements own limits.
const maxAgentsPerTenant = resolveMaxAgentsPerTenant();
const agentComputerCleanup = createAgentComputerCleanup({ machines: agentMachines });
v1.route("/agents", buildAgentRoutes({
  services,
  // G22: an update's engine keys (sdk_tools, allowed_harnesses; harness on
  // bridged agents) reach the agent's open sessions on their next turn.
  onAgentUpdated: async ({ tenantId, before, after }) => {
    const omaKeys = autoRefreshKeys(before, after);
    if (omaKeys.length === 0) return;
    const report = await refreshOpenSessionSnapshots(
      sessionsService,
      { tenantId, agentId: after.id, live: after, fields: ["oma"], omaKeys },
      (sid, err) =>
        logger.warn({ err, op: "agents.session_refresh_failed", session_id: sid }, "agent update: session snapshot refresh failed"),
    );
    if (report.refreshed.length > 0) {
      logger.info(
        { op: "agents.sessions_refreshed", agent_id: after.id, keys: omaKeys, sessions: report.refreshed.length },
        "agent update carried into open sessions",
      );
    }
  },
  refreshOpenSessions: async ({ tenantId, agent, fields, omaKeys, detachSkills }) => {
    const wanted = fields ?? [...SESSION_REFRESH_FIELDS];
    const bad = wanted.find((f) => !(SESSION_REFRESH_FIELDS as readonly string[]).includes(f));
    if (bad) return { error: `fields must be among ${SESSION_REFRESH_FIELDS.join("|")}` };
    const badKey = omaKeys?.find((k) => !isOmaRefreshKey(k));
    if (badKey) return { error: `unknown oma key "${badKey}"` };
    const history = wanted.includes("system")
      ? await agentsService.listVersions({ tenantId, agentId: agent.id })
      : [];
    const report = await refreshOpenSessionSnapshots(
      sessionsService,
      {
        tenantId,
        agentId: agent.id,
        live: agent,
        fields: wanted as SessionRefreshField[],
        ...(omaKeys ? { omaKeys: omaKeys.filter(isOmaRefreshKey) } : {}),
        ...(detachSkills ? { detachSkills } : {}),
        baseSystem: systemByVersion(agent, history),
      },
      (sid, err) =>
        logger.warn({ err, op: "agents.session_refresh_failed", session_id: sid }, "refresh-sessions: session snapshot refresh failed"),
    );
    return { ...report };
  },
  // Deleting an agent deletes its cloud computer; archiving stops and keeps it.
  onAgentDeleted: agentComputerCleanup.onAgentDeleted,
  onAgentArchived: agentComputerCleanup.onAgentArchived,
  sessionsApp: () => sessionRoutesApp,
  validateModel: validateNodeModel,
  // Auth-enabled deployments must not accept client-supplied approved_by on
  // grant writes — approvals are audit evidence and need verified identity.
  requireVerifiedApprover: !authDisabled,
  ...(maxAgentsPerTenant
    ? { preCreateGate: buildAgentPreCreateGate({ sql, maxAgents: maxAgentsPerTenant }) }
    : {}),
  // Rules created from the console's Ambient panel get the same memory
  // default as ones the agent creates with create_ambient_rule.
  onAmbientRuleCreated: async ({ tenantId, agentId }) => {
    await autoEnableMemoryForAmbientRule(agentMemoryDeps, { tenantId, agentId });
  },
  // "Run now" on a schedule rule: the same dispatcher the sweep uses
  // (declared further down; only called once requests are served).
  runScheduleRuleNow: ({ rule, runId }) => ambientDispatcher.runNow(rule, { runId }),
}));
// GET/PUT /v1/agents/:id/memory — the console's memory toggle.
v1.route("/agents", buildAgentMemoryRoutes({ memory: agentMemoryDeps }));
const sessionRouter = new NodeSessionRouter({
  sql,
  hub,
  registry: sessionRegistry,
  newEventLog,
  workQueue: sessionWorkQueue,
});

const channelMembership = async (userId: string, tenantId: string) =>
  !!await sql.prepare("SELECT 1 AS one FROM membership WHERE user_id=? AND tenant_id=?").bind(userId, tenantId).first();
// One-time API-key pages for chat channels (mcp_api_key access requests).
// Public, token-authenticated; mounted below at KEY_PAGE_PATH when a channel is enabled.
const channelKeyLinks = new ChannelKeyLinks({
  sql, router: sessionRouter, sessions: sessionsService, agents: agentsService,
  vaults: vaultService, credentials: credentialService,
  hasMembership: channelMembership,
  publicBaseUrl: process.env.PUBLIC_BASE_URL,
  log: (op, fields) => logger.info({ op, ...fields }, op),
});

function channelDependencies(label: string): import("./lib/channel-onboarding.js").ChannelDeps {
  return {
    keyLinks: channelKeyLinks,
    sql, agents: agentsService, sessions: sessionsService, router: sessionRouter,
    attachAgentMemory: attachAgentMemoryQuietly,
    prepareAgentSnapshot: prepareVaultSessionSnapshot,
    publicBaseUrl: process.env.PUBLIC_BASE_URL,
    requestAccess: async (tenantId, sessionId, service, requestId) => {
      // Point /connect at the agent's own MCP server when it has one, so the
      // card is that server's sign-in / API-key card, not a Composio guess.
      const session = await sessionsService.get({ tenantId, sessionId }).catch(() => null);
      const snapshot = session?.agent_snapshot as { mcp_servers?: Array<{ name?: string; type?: string; url?: string }> } | undefined;
      return postAccessRequest(
        tenantId,
        sessionId,
        { service, reason: `Connect ${service} to this ${label} agent.`, mcp_server_url: matchMcpServerUrl(snapshot?.mcp_servers, service) },
        requestId,
      );
    },
    hasVault: async (tenantId, vaultId) => (await vaultService.list({ tenantId, includeArchived: false })).some(v => v.id === vaultId),
    model: process.env.OMA_ONBOARDING_MODEL ?? "gpt-6-astra",
    harness: process.env.OMA_ONBOARDING_HARNESS ?? "default",
    environmentId: process.env.OMA_ONBOARDING_ENVIRONMENT_ID,
    defaultEnvironment: async tenantId => {
      const raw = process.env.OMA_ONBOARDING_ENVIRONMENT_CONFIG;
      if (!raw) return undefined;
      const config = JSON.parse(raw);
      const existing = await environmentsService.listPage({ tenantId, status: "active", limit: 100 });
      const found = existing.items.find(e => e.name === `${label} computer`);
      if (found) return found.id;
      const created = await environmentsService.create({ tenantId, name: `${label} computer`, config, status: "ready", sandboxWorkerName: config.sandbox?.provider ?? process.env.SANDBOX_PROVIDER ?? "subprocess" });
      return created.id;
    },
    environment: async (tenantId, environmentId) => { const row = await environmentsService.get({ tenantId, environmentId }); return row ? toEnvironmentConfig(row) : null; },
    hasMembership: channelMembership,
  };
}

// Telegram's public webhook has its own secret-header authentication.
// Linking and account management below remain behind normal tenant/user auth.
if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_BOT_USERNAME && process.env.TELEGRAM_WEBHOOK_SECRET) {
  telegram = new TelegramOnboarding({
    ...channelDependencies("Telegram"),
    token: process.env.TELEGRAM_BOT_TOKEN,
    username: process.env.TELEGRAM_BOT_USERNAME.replace(/^@/, ""),
    webhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET,
  });
  app.route("/integrations/telegram/webhook", telegram.webhookRoutes());
  app.route("/integrations/telegram/connect", buildTelegramConnectRoutes({
    telegram, services, router: sessionRouter, graftRoutes: composioGraftRoutes,
    baseUrl: process.env.PUBLIC_BASE_URL!,
    composio: { apiKey: process.env.COMPOSIO_API_KEY, resolveApiKey: async tenantId => (await resolveTenantComposioKey(tenantId))?.apiKey ?? null },
  }));
}
const telegramTick = telegram ? setInterval(() => {
  void telegram!.tick().catch(() => logger.warn({ op: "telegram.delivery_tick_failed" }, "Telegram delivery tick failed; will retry"));
}, 2000) : null;
telegramTick?.unref();

if (telegram) v1.route("/telegram", telegram.routes());
else v1.get("/telegram/status", c => c.json({ enabled: false, connected: false }));

const imessage = sendblueEnabled(process.env) ? new IMessageOnboarding({
  ...channelDependencies("iMessage"),
  apiKeyId: process.env.SENDBLUE_API_KEY_ID!,
  apiSecretKey: process.env.SENDBLUE_API_SECRET_KEY!,
  webhookSecret: process.env.SENDBLUE_WEBHOOK_SECRET!,
  number: process.env.SENDBLUE_NUMBER!,
  webhookSecretHeader: process.env.SENDBLUE_WEBHOOK_SECRET_HEADER,
}) : null;
if (imessage) {
  app.route("/integrations/imessage/webhook", imessage.webhookRoutes());
  v1.route("/imessage", imessage.routes());
} else v1.get("/imessage/status", c => c.json({ enabled: false, connected: false }));
const imessageTick = imessage ? setInterval(() => {
  void imessage.tick().catch(() => logger.warn({ op: "imessage.delivery_tick_failed" }, "iMessage delivery tick failed; will retry"));
}, 2000) : null;
imessageTick?.unref();
// Serves only the one-time key page: GET/POST /integrations/channel-key?t=<token>.
if (telegram || imessage) app.route(KEY_PAGE_PATH, channelKeyLinks.routes());



/**
 * Create a standing ambient rule from inside a session — the backend half of
 * the agent's `create_ambient_rule` tool on BOTH harnesses. Arms the first
 * wake from the cron and appends a system.ambient_rule_created event so the
 * console renders the new rule as a card instead of a raw tool result.
 * Function declaration (hoisted) so the buildTools/buildHarness closures
 * above can reference it.
 */
async function createAmbientRuleFromSession(
  tenantId: string,
  agentId: string,
  sessionId: string,
  a: {
    name: string;
    description?: string;
    cron: string;
    timezone?: string;
    prompt: string;
    wake_mode?: "observe" | "decide" | "act" | "escalate";
  },
): Promise<{ id: string; next_wake_at?: string; memory_note?: string }> {
  const timezone = a.timezone?.trim() || "UTC";
  const next = new Cron(a.cron, { timezone }).nextRun();
  if (!next) throw new Error(`cron "${a.cron}" has no future occurrence`);
  const row = await ambientRulesService.create({
    tenantId,
    agentId,
    input: {
      name: a.name,
      ...(a.description ? { description: a.description } : {}),
      trigger: {
        source: "schedule",
        config: { cron: a.cron, timezone, prompt: a.prompt },
      },
      wake_mode: a.wake_mode ?? "decide",
      next_wake_at: next.toISOString(),
      created_by: `session:${sessionId}`,
    },
  });
  await sessionRouter
    .appendEvent(sessionId, {
      type: "system.ambient_rule_created",
      id: generateEventId(),
      rule_id: row.id,
      name: row.name,
      ...(a.description ? { description: a.description } : {}),
      cron: a.cron,
      timezone,
      wake_mode: row.wake_mode,
      prompt: a.prompt,
      ...(row.next_wake_at ? { next_wake_at: row.next_wake_at } : {}),
    } as SessionEvent)
    .catch(() => {
      // Card is presentation only — the rule itself is already created.
    });
  // Every firing of this rule is a fresh session, so memory is the only
  // continuity it has: switch it on here, in the handler, unless the user
  // explicitly turned it off. The note rides back in the tool result so the
  // agent reports the real state.
  let memoryNote: string;
  try {
    const auto = await autoEnableMemoryForAmbientRule(agentMemoryDeps, { tenantId, agentId });
    memoryNote = describeAmbientMemory(auto);
    if (auto.action === "enabled") await postMemoryEnabledCard(sessionId, auto.state, "ambient_rule");
  } catch (err) {
    logger.warn({ err, op: "memory.mode.auto_enable_failed", agent_id: agentId }, "memory auto-enable failed");
    memoryNote =
      "Memory could NOT be switched on automatically, so each scheduled run starts with no memory of earlier runs. Tell the user; it can be turned on from the agent page.";
  }
  return { id: row.id, next_wake_at: row.next_wake_at, memory_note: memoryNote };
}

/** The setup agent's enable_memory tool on every harness: provision the
 *  agent's store, set its memory mode, and post the setup-panel card.
 *  Hoisted so the buildTools/buildHarness closures above can reference it. */
async function enableAgentMemoryFromSession(
  tenantId: string,
  agentId: string,
  sessionId: string,
): Promise<EnableMemoryResult> {
  const result = await enableAgentMemory(agentMemoryDeps, { tenantId, agentId });
  // A repeat call changes nothing, so it gets no second card.
  if (result.newly_enabled) await postMemoryEnabledCard(sessionId, result, "setup");
  return result;
}

/** Append the system.memory_enabled card. Presentation only — memory is
 *  already on by the time this runs, so a lost card changes nothing. */
async function postMemoryEnabledCard(
  sessionId: string,
  state: AgentMemoryState,
  source: "setup" | "ambient_rule",
): Promise<void> {
  await sessionRouter
    .appendEvent(sessionId, {
      type: "system.memory_enabled",
      id: generateEventId(),
      mode: state.mode,
      ...(state.store ? { store_id: state.store.id, store_name: state.store.name } : {}),
      source,
      newly_enabled: true,
    } as SessionEvent)
    .catch(() => {});
}

/**
 * Append a system.access_request event to a session — the backend half of
 * the agent's `request_access` tool (both harnesses call this). The console
 * renders the event as a one-click connect card wired to the existing
 * Composio link/callback popup flow. Function declaration (hoisted) so the
 * buildTools/buildHarness closures above can reference it.
 */

/**
 * Classify how a direct MCP server authenticates. RFC 9728: OAuth-capable
 * servers advertise protected-resource metadata (or point at it from a
 * WWW-Authenticate challenge). No metadata → the server almost certainly
 * wants a static API key (e.g. Retell's `Authorization: Bearer <key>`), so
 * the connect card should collect a key into the vault instead of opening
 * an OAuth popup that dies in discovery.
 */
async function probeMcpAuthKind(url: string): Promise<"mcp_oauth" | "mcp_api_key"> {
  try {
    const u = new URL(url);
    const meta = await fetch(`${u.origin}/.well-known/oauth-protected-resource`, {
      redirect: "follow",
      signal: AbortSignal.timeout(3500),
    }).catch(() => null);
    if (meta?.ok) {
      const data = await meta.json().catch(() => null);
      if (data && typeof data === "object") return "mcp_oauth";
    }
    const probe = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(3500),
    }).catch(() => null);
    const www = probe?.headers.get("www-authenticate") ?? "";
    if (/resource_metadata|oauth/i.test(www)) return "mcp_oauth";
  } catch {
    // unreachable host → fall through; the key card still lets the user
    // store a credential for when the server comes back
  }
  return "mcp_api_key";
}

async function postAccessRequest(
  tenantId: string,
  sessionId: string,
  args: { service: string; reason: string; mcp_server_url?: string },
  suppliedRequestId?: string,
): Promise<{ request_id: string; status: string; note?: string }> {
  const service = args.service.trim().toLowerCase();
  const mcpServerUrl = args.mcp_server_url?.trim() || undefined;
  const requestId = suppliedRequestId ?? `acreq-${generateEventId().replace(/^sevt-/, "")}`;
  const route = await resolveAccessRoute(service, mcpServerUrl, {
    probeMcpAuthKind,
    // Providers without Dynamic Client Registration (Slack, GitHub) need a
    // one-time OAuth app before the popup can work — tell the card (guided
    // setup) and the agent (so it sets the user's expectations) up front.
    describeOAuthApp: (url) =>
      Promise.race([
        describeOAuthAppRequirement({
          deps: { services, env: process.env },
          tenantId,
          mcpServerUrl: url,
          baseUrl: process.env.PUBLIC_BASE_URL ?? `http://localhost:${port}`,
        }).catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 6000)),
      ]),
    composioKey: () => composioKeyForTenant(tenantId),
    getComposioToolkit: (apiKey, slug) => getComposioToolkit({ apiKey, timeoutMs: 5000 }, slug),
  });
  if (route.kind === "unsupported") {
    // No card: one the user can only click into an error helps nobody.
    return { request_id: requestId, status: "unavailable", note: unsupportedAccessNote(service) };
  }
  const authKind = route.authKind;
  const oauthApp = route.oauthApp ?? null;
  const needsAppSetup = !!oauthApp?.required && !oauthApp.configured;
  const { no_client_registration: _serverOnly, ...oauthAppForEvent } = oauthApp ?? {};
  await sessionRouter.appendEvent(sessionId, {
    type: "system.access_request",
    id: generateEventId(),
    request_id: requestId,
    service,
    reason: args.reason,
    auth_kind: authKind,
    ...(route.mcpServerUrl ? { mcp_server_url: route.mcpServerUrl } : {}),
    ...(authKind === "composio" ? { composio_configured: !!route.composioConfigured } : {}),
    ...(oauthApp?.required ? { oauth_app: oauthAppForEvent } : {}),
  } as SessionEvent);
  const note =
    authKind === "llm_provider"
      ? `"${service}" is a model provider, not a connectable app — its key belongs in Console → Model Cards, and the user has been pointed there. Don't wait on an OAuth grant; continue other work.`
      : authKind === "mcp_api_key"
        ? `"${service}" authenticates with an API key, not OAuth. The user is being asked to paste the key into the credential vault (it never enters this conversation) — you'll receive a message when it's saved.`
        : needsAppSetup
          ? `Connect card for "${service}" posted, but ${oauthApp?.label ?? service} requires a one-time OAuth app registration first (its MCP server has no automatic client registration). The card walks the user through creating the app and pasting its Client ID/Secret — tell the user it's a one-time setup step, then wait; you'll receive a message when access is granted.`
        : authKind === "mcp_oauth" || route.composioConfigured
          ? `Connect card for "${service}" posted to the user's session view. You'll receive a message when access is granted — continue any work that doesn't need it, or end your turn and wait.`
          : `Request posted, but this workspace has no Composio account connected yet — the user is being guided to connect one (Console → Apps) before authorizing "${service}".`;
  return { request_id: requestId, status: "pending", note };
}

/** Match a requested service slug against the agent's own URL MCP servers by
 *  name — when it hits, the connect card runs vault MCP OAuth against that
 *  server instead of the Composio flow. */
function matchAgentMcpServer(
  agent: { mcp_servers?: Array<{ name?: string; type?: string; url?: string }> } | null | undefined,
  service: string,
): string | undefined {
  return matchMcpServerUrl(agent?.mcp_servers, service);
}
/** Keyword search over installed skills + curated catalog (installed wins
 *  name conflicts). The discovery half of agent skill acquisition. */
async function findSkillsForTenant(
  tenantId: string,
  query: string,
): Promise<Array<{ name: string; description: string; installed: boolean; source?: string }>> {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (name: string, desc: string) => {
    const hay = `${name} ${desc}`.toLowerCase();
    return tokens.some((t) => hay.includes(t));
  };
  const installed = await skillStore.list(tenantId);
  const out: Array<{ name: string; description: string; installed: boolean; source?: string }> = [];
  for (const s of installed) {
    if (matches(s.name, s.description)) {
      out.push({ name: s.name, description: s.description.slice(0, 160), installed: true });
    }
  }
  const have = new Set(out.map((s) => s.name));
  for (const e of CURATED_SKILL_CATALOG) {
    if (!have.has(e.name) && matches(e.name, e.description)) {
      out.push({
        name: e.name,
        description: e.description.slice(0, 160),
        installed: false,
        source: e.source,
      });
    }
  }
  return out.slice(0, 8);
}

/** Append a system.skill_request event — backend half of the agent's
 *  request_skill tool. Resolution tells the console card what one click
 *  should do: attach an installed skill, or install-from-catalog first. */
async function postSkillRequest(
  tenantId: string,
  agentId: string,
  sessionId: string,
  args: { skill_name: string; reason: string },
): Promise<{ request_id: string; status: string; note?: string }> {
  const name = args.skill_name.trim().toLowerCase();
  const installed = (await skillStore.list(tenantId)).find((s) => s.name === name);
  const catalog = installed ? undefined : CURATED_SKILL_CATALOG.find((e) => e.name === name);
  const requestId = `skreq-${generateEventId().replace(/^sevt-/, "")}`;
  await sessionRouter.appendEvent(sessionId, {
    type: "system.skill_request",
    id: generateEventId(),
    request_id: requestId,
    agent_id: agentId,
    skill_name: name,
    reason: args.reason,
    ...(installed ? { skill_id: installed.id, description: installed.description } : {}),
    ...(catalog ? { catalog_source: catalog.source, description: catalog.description } : {}),
    resolution: installed ? "installed" : catalog ? "catalog" : "unknown",
  } as SessionEvent);
  return {
    request_id: requestId,
    status: "pending",
    note: installed
      ? `Attach card for installed skill "${name}" posted — you'll get its playbook in a message once the user approves.`
      : catalog
        ? `Attach card posted — "${name}" is in the curated catalog; approval will security-scan, install, and attach it.`
        : `Request posted, but no skill named "${name}" exists in the store or catalog — the user can import one from a URL. Consider find_skill to check alternatives.`,
  };
}

// Ratification endpoint behind the skill-request card: install if needed
// (quarantine-enforced — blocked content 422s here regardless of UI),
// attach to the agent's skills refs, and inject the playbook into the
// running session so the agent can use it THIS turn (the session snapshot
// is frozen, so a config-only attach wouldn't reach it until a new session).
v1.post("/skills/acquire", async (c) => {
  const body = await c.req
    .json<{ agent_id?: string; session_id?: string; skill_id?: string; source?: string }>()
    .catch(() => null);
  if (!body?.agent_id || (!body.skill_id && !body.source)) {
    return c.json({ error: "agent_id and one of skill_id | source required" }, 400);
  }
  const tenantId = c.get("tenant_id");
  try {
    let skill = body.skill_id ? await skillStore.get(tenantId, body.skill_id) : null;
    if (!skill && body.source) {
      const candidates = await skillStore.fetchFromSource(body.source);
      const cand = candidates[0];
      if (!cand) return c.json({ error: "no SKILL.md at source" }, 404);
      const installedNames = (await skillStore.list(tenantId)).map((s) => s.name);
      // Static scan + LLM judge (restrict-only ratchet) — same gate as the
      // console install path; a judge escalation to blocked stops the
      // acquire regardless of what any UI showed.
      const report = await judgeAndMergeSkillReport(
        tenantId,
        cand.content,
        scanSkillContent(cand.content, { installedNames }),
      );
      if (report.verdict === "blocked") {
        return c.json({ error: "skill blocked by security scan", report }, 422);
      }
      const curated = body.source.startsWith("anthropics/skills/");
      skill = await skillStore.create({
        tenantId,
        content: cand.content,
        source: cand.source,
        contentHash: report.content_sha256,
        securityStatus:
          curated && report.verdict === "pass" ? "curated" : report.verdict === "pass" ? "approved" : "flagged",
        securityReport: JSON.stringify(report),
      });
    }
    if (!skill) return c.json({ error: "skill not found" }, 404);

    // Hash-pin re-verification at this materialization boundary too: the
    // playbook injected below is the stored content, so a row whose content
    // drifted from its approved hash must fail closed here (same rule as
    // SkillStore.resolveRefs).
    if (!skillContentIntact(skill)) {
      return c.json(
        {
          error: `skill "${skill.name}" failed content-hash re-verification — stored content no longer matches the hash approved at install`,
        },
        409,
      );
    }

    const agentRow = await agentsService.get({ tenantId, agentId: body.agent_id });
    if (!agentRow) return c.json({ error: "agent not found" }, 404);

    // Tenant scoping on the injection target: a caller-supplied session_id
    // must resolve within the caller's own tenant BEFORE we mutate anything
    // — otherwise this endpoint would let one tenant append a user.message
    // (with an arbitrary playbook) into another tenant's running session.
    if (body.session_id) {
      const session = await sessionsService
        .get({ tenantId, sessionId: body.session_id })
        .catch(() => null);
      if (!session) return c.json({ error: "session not found" }, 404);
    }

    const existingRefs =
      (agentRow as { skills?: Array<{ skill_id: string; type: string }> }).skills ?? [];
    if (!existingRefs.some((r) => r.skill_id === skill.id)) {
      await agentsService.update({
        tenantId,
        agentId: body.agent_id,
        input: { skills: [...existingRefs, { type: "custom", skill_id: skill.id }] } as never,
      });
    }

    // Inject into the running session (its snapshot is frozen) — the
    // user.message both wakes the turn loop and carries the playbook.
    // metadata stamps the ratifying actor + content hash so the evidence
    // trail can attribute the attachment ("who approved, exactly what ran").
    if (body.session_id) {
      const actor =
        typeof c.var.user_id === "string" && c.var.user_id
          ? c.var.user_id
          : "default";
      await sessionRouter.appendEvent(body.session_id, {
        type: "user.message",
        id: generateEventId(),
        content: [
          {
            type: "text",
            text: `[skill attached] "${skill.name}" is now attached to you. Its playbook follows — apply it and continue where you left off.\n\n---\n\n${skill.content}`,
          },
        ],
        metadata: {
          kind: "skill_attached",
          actor,
          skill_id: skill.id,
          ...(skill.content_hash ? { content_hash: skill.content_hash } : {}),
        },
      } as SessionEvent);
    }
    return c.json({ attached: true, skill_id: skill.id, name: skill.name });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "acquire failed" }, 400);
  }
});

// Composio tool-router repair (packages/http-routes/src/vaults/composio-router.ts):
// routers provisioned before account binding existed — or before a
// toolkit's OAuth finished — don't see ACTIVE accounts (prod 2026-11:
// HubSpot/Airtable "No Active connection" while ACTIVE). Before a session
// starts, a router with an enabled toolkit that has no recorded binding is
// re-checked against Composio (at most once per TTL per credential; no
// Composio call at all once every toolkit is bound) and re-provisioned
// when that toolkit now has an ACTIVE account. Shared with the vault
// routes' refresh endpoint so both dedupe in-flight re-provisions.
const composioRouterRefresher = new ComposioRouterRefresher({
  platformApiKey: () => process.env.COMPOSIO_API_KEY,
  onError: (err, ctx) =>
    logger.warn({ err, op: "composio.router_refresh_failed", ...ctx }, "composio router refresh failed"),
});
/** Session creation waits at most this long for a repair; a slower one
 *  finishes in the background (the proxy reads credentials per request and
 *  routes the pinned URL to its successor). */
const COMPOSIO_REPAIR_BUDGET_MS = 3_000;

/** For session creators outside the sessions route (Slack/Linear/GitHub
 *  install bridge, Telegram): the same pre-snapshot steps — Composio router
 *  repair, then the vault-contributed servers (withVaultMcpServers). */
async function prepareVaultSessionSnapshot<A extends Record<string, unknown>>(
  tenantId: string,
  vaultIds: string[],
  agent: A,
): Promise<A> {
  if (vaultIds.length === 0) return agent;
  await repairComposioRoutersBeforeSession(tenantId, vaultIds);
  if (!vaultMcpServersMayAdd(agent as never)) return agent;
  const grouped = await credentialService.listByVaults({ tenantId, vaultIds }).catch(() => []);
  return withVaultMcpServers(agent as never, grouped as unknown as VaultMcpCredentialGroups) as A;
}

async function repairComposioRoutersBeforeSession(tenantId: string, vaultIds: string[]): Promise<void> {
  if (vaultIds.length === 0) return;
  const run = composioRouterRefresher
    .refreshVaults({ credentials: credentialService as never, tenantId, vaultIds, mode: "lazy" })
    .then((results) => {
      for (const result of results) {
        if (result.status !== "refreshed") continue;
        logger.info(
          { op: "composio.router_refreshed", tenant_id: tenantId, ...result },
          "composio router re-provisioned with ACTIVE accounts bound",
        );
      }
    })
    .catch((err) => logger.warn({ err, op: "composio.router_repair_failed" }, "composio router repair failed"));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    run,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, COMPOSIO_REPAIR_BUDGET_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);
}

const sessionRoutesApp = buildSessionRoutes({
  services,
  router: sessionRouter,
  idempotency: sessionEventIdempotency,
  // G6: `metadata.harness` / `model` per session (lib/session-model-override.ts).
  checkSessionEngineOverride: async (input) => checkSessionEngineOverride(input),
  outputs: agentComputerOutputsAdapter({
    fallback: sessionOutputsBackend.adapter,
    resolve: async (tenantId, sessionId) => {
      const session = await sessionsService.get({ tenantId, sessionId });
      if (!session?.agent_id) return null;
      const env = buildSandboxEnvForEnvironment(process.env, session.environment_snapshot);
      if (!agentComputerEnabled(env)) return null;
      const row = await agentMachines.get(tenantId, session.agent_id);
      if (!row) return null;
      let box = await agentMachines.getBox(tenantId, session.agent_id);
      if (!box) {
        await agentMachines.start(tenantId, session.agent_id, row.config);
        box = await agentMachines.getBox(tenantId, session.agent_id);
      }
      if (!box) throw new Error("Computer files are temporarily unavailable");
      const executor = computerBackupExecutor(box.sb);
      const exec = executor.exec.bind(executor);
      executor.exec = (command, timeout) => agentMachines.withLock(row.id, async () => {
        await machineStore.update(row.id, { lastActiveAt: Date.now() }, Date.now());
        return exec(command, timeout);
      });
      return {
        sandbox: executor,
        outputsPath: `/mnt/sessions/${sessionId}/outputs`,
      };
    },
  }),
  lifecycle: {
    ...nodeSessionLifecycle({ files: filesService, filesBlob }),
    // Composio routers with an unbound toolkit that now has an ACTIVE
    // account are re-provisioned before the snapshot pins their URL.
    refreshSessionCredentials: async ({ tenantId, vaultIds }) => {
      await repairComposioRoutersBeforeSession(tenantId, vaultIds);
      return [];
    },
    // Agent memory mode: attach the agent's own store before the runtime
    // inits, so it is mounted and described on turn 1.
    attachAgentMemory,
    // Clerk Billing entitlement gate: free-plan tenants get a concurrent-
    // session cap (402), paid plans pass, non-Clerk tenants fail open.
    ...(clerkConfig && clerkStore && clerkConfig.billingEnforce
      ? {
          preCreateGate: buildClerkPreCreateGate({
            store: clerkStore,
            config: clerkConfig,
            countActiveSessions: async (tenantId) => {
              const row = await sql
                .prepare(
                  `SELECT COUNT(*) AS n FROM sessions
                   WHERE tenant_id = ? AND archived_at IS NULL AND terminated_at IS NULL`,
                )
                .bind(tenantId)
                .first<{ n: number }>();
              return Number(row?.n ?? 0);
            },
          }),
        }
      : {}),
  },
  // Node sandboxes are selected by SANDBOX_PROVIDER. Environment rows still
  // carry the package/networking config and are snapshotted onto sessions.
  localRuntimeEnvId: "env-local-runtime",
  loadEnvironment: async ({ tenantId, environmentId }) => {
    const row = await environmentsService.get({ tenantId, environmentId });
    if (row) return toEnvironmentConfig(row);
    return {
      id: environmentId,
      runtime: "local",
      sandbox_template: null,
    } as unknown as import("@open-managed-agents/shared").EnvironmentConfig;
  },
});
v1.route("/sessions", sessionRoutesApp);
v1.route("/deployments", buildDeploymentRoutes({ services }));
v1.route("/vaults", buildVaultRoutes({
  services,
  composio: {
    apiKey: process.env.COMPOSIO_API_KEY,
    // Managed-first: a tenant's pasted key (vault credential) wins over the
    // operator env fallback. Hoisted function declaration defined below.
    resolveApiKey: async (tenantId) =>
      (await resolveTenantComposioKey(tenantId))?.apiKey ?? null,
    refresher: composioRouterRefresher,
  },
}));
v1.route(
  "/oauth",
  buildNodeOAuthRoutes({ services, env: process.env, onGranted: recordAccessGrant }),
);

type SetupAccessRecord = {
  requested: Array<{ name: string; note?: string }>;
  connected: string[];
  failed: string[];
  checked_at: number;
};
const setupAccessInFlight = new Map<string, Promise<string | undefined>>();

/**
 * Once per setup session: reconcile the MCP servers already on the agent
 * (see the call site in buildHarness). Result persisted in session metadata
 * (`setup_access`) so restarts and later turns reuse it instead of
 * re-posting cards; servers added later are handled by update_harness.
 */
async function ensureSetupAccessReconciled(
  tenantId: string,
  sessionId: string,
  agent: AgentConfig,
): Promise<string | undefined> {
  const format = (r: SetupAccessRecord) => {
    const line = describeSetupAccessStatus(r);
    return line.length > 0 ? line : undefined;
  };
  const row = await sessionsService.get({ tenantId, sessionId }).catch(() => null);
  const stored = (row?.metadata as { setup_access?: SetupAccessRecord } | undefined)?.setup_access;
  if (stored && Array.isArray(stored.connected)) return format(stored);

  const inflight = setupAccessInFlight.get(sessionId);
  if (inflight) return inflight;
  const run = (async () => {
    try {
      const servers = (agent.mcp_servers ?? []).filter(
        (srv) => srv?.type !== "stdio" && typeof srv?.url === "string" && !isComposioMcpUrl(srv.url),
      );
      if (servers.length === 0) return undefined;
      const result = await autoRequestAccessForNewServers(undefined, servers, {
        requestAccess: (a) => postAccessRequest(tenantId, sessionId, a),
        findCredentialVault: (url) => findCredentialVaultForUrl(tenantId, url, agent.id),
        attachVault: (vaultId, url) => attachVaultToAgent(tenantId, agent.id, vaultId, url),
        reportSavedLogin: (login) => postSavedLoginLine(tenantId, sessionId, agent.id, login),
      });
      const record: SetupAccessRecord = { ...result, checked_at: Date.now() };
      await sessionsService
        .update({ tenantId, sessionId, metadata: { setup_access: record } })
        .catch(() => {});
      logger.info(
        { op: "setup.access_reconciled", session_id: sessionId, agent_id: agent.id, ...result },
        "setup access reconciled",
      );
      return format(record);
    } catch (err) {
      logger.warn({ err, op: "setup.access_reconcile_failed", session_id: sessionId }, "setup access reconcile failed");
      return undefined;
    } finally {
      setupAccessInFlight.delete(sessionId);
    }
  })();
  setupAccessInFlight.set(sessionId, run);
  return run;
}

function agentDefaultVaultIds(agent: { metadata?: unknown } | null | undefined): string[] {
  const current = (agent?.metadata as { default_vault_ids?: unknown } | undefined)?.default_vault_ids;
  return Array.isArray(current)
    ? current.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
}

/** Union `vaultId` into the agent's default_vault_ids (metadata merge). With
 *  `mcpServerUrl`, also make it the vault this agent uses for that server, so
 *  another attached vault holding a login for the same server can't win. */
async function attachVaultToAgent(
  tenantId: string,
  agentId: string,
  vaultId: string,
  mcpServerUrl?: string,
): Promise<void> {
  const agent = await agentsService.get({ tenantId, agentId });
  if (!agent) return;
  const ids = agentDefaultVaultIds(agent);
  const attached = ids.includes(vaultId);
  const bound = !mcpServerUrl || boundVaultId(agent.metadata, mcpServerUrl) === vaultId;
  if (attached && bound) return;
  await agentsService.update({
    tenantId,
    agentId,
    input: {
      metadata: {
        default_vault_ids: attached ? ids : [...ids, vaultId],
        ...(mcpServerUrl
          ? { mcp_vault_bindings: withVaultBinding(agent.metadata, mcpServerUrl, vaultId) }
          : {}),
      },
    },
  });
}

/**
 * Post the "using the saved login from <vault>" line for a server setup just
 * attached a vault for. Only the credential's type leaves the vault: it
 * decides whether the line can offer Switch account (OAuth) or only link to
 * the vault (API keys, Composio).
 */
async function postSavedLoginLine(
  tenantId: string,
  sessionId: string,
  agentId: string,
  login: { service: string; mcpServerUrl: string; vaultId: string },
): Promise<void> {
  const [vault, agent, grouped] = await Promise.all([
    vaultService.get({ tenantId, vaultId: login.vaultId }),
    agentsService.get({ tenantId, agentId }),
    credentialService.listByVaults({ tenantId, vaultIds: [login.vaultId] }),
  ]);
  const target = normalizeMcpUrlForMatch(login.mcpServerUrl);
  const credential = grouped
    .flatMap((g) => g.credentials)
    .find((cred) => {
      if ((cred as { archived_at?: string | null }).archived_at) return false;
      const url = (cred as unknown as { auth?: { mcp_server_url?: unknown } }).auth?.mcp_server_url;
      return typeof url === "string" && normalizeMcpUrlForMatch(url) === target;
    });
  const authType = (credential as unknown as { auth?: { type?: string } } | undefined)?.auth?.type;
  await sessionRouter.appendEvent(sessionId, {
    type: "system.saved_login_attached",
    id: generateEventId(),
    request_id: `acreq-${generateEventId().replace(/^sevt-/, "")}`,
    service: login.service,
    mcp_server_url: login.mcpServerUrl,
    vault_id: login.vaultId,
    vault_name: vault?.name ?? login.vaultId,
    agent_name: agent?.name ?? "",
    can_switch: authType === "mcp_oauth",
  } as SessionEvent);
}

/** Vault id holding a WORKING credential bound to `mcpServerUrl`, or null.
 *  Setup uses it to skip the connect card for a server the workspace already
 *  authorized (e.g. Sentry connected by an earlier agent) and just attach
 *  that vault. With `agentId`, that agent's own choice is checked first — the
 *  vault it's bound to for this server, then its other attached vaults — so
 *  a switched account stays switched; the rest of the tenant's vaults are the
 *  fallback. "Working" is verified live: the token is probed, expired OAuth
 *  tokens are refreshed (and persisted) first, and a credential the provider
 *  rejects does NOT count — the card is posted instead and the OAuth callback
 *  upserts the row. */
async function findCredentialVaultForUrl(
  tenantId: string,
  mcpServerUrl: string,
  agentId?: string,
): Promise<string | null> {
  const target = normalizeMcpUrlForMatch(mcpServerUrl);
  if (!target) return null;
  const vaults = await vaultService.list({ tenantId, includeArchived: false }).catch(() => []);
  const vaultIds = vaults.map((v) => v.id);
  if (vaultIds.length === 0) return null;
  const grouped = await credentialService.listByVaults({ tenantId, vaultIds }).catch(() => []);
  const agent = agentId ? await agentsService.get({ tenantId, agentId }).catch(() => null) : null;
  const attached = agentDefaultVaultIds(agent);
  // A binding to a vault the user has since removed from the agent no longer counts.
  const bound = boundVaultId(agent?.metadata, mcpServerUrl);
  const preferred = bound && attached.includes(bound) ? [bound, ...attached] : attached;
  for (const group of preferVaults(grouped, preferred)) {
    for (const cred of group.credentials) {
      if ((cred as { archived_at?: string | null }).archived_at) continue;
      const auth = (cred as unknown as { auth?: Record<string, unknown> }).auth ?? {};
      const url = auth.mcp_server_url;
      if (typeof url !== "string" || normalizeMcpUrlForMatch(url) !== target) continue;
      const token = [auth.bearer_token, auth.token, auth.access_token].find(
        (t): t is string => typeof t === "string" && t.length > 0,
      );
      if (!token) {
        // API-key / composio shapes: nothing to probe with a bearer — trust the row.
        return group.vault_id;
      }
      const credentialId = (cred as { id: string }).id;
      const vaultId = group.vault_id;
      const refresh: NodeMcpProxyRefresh | undefined =
        auth.type === "mcp_oauth" &&
        typeof auth.refresh_token === "string" &&
        typeof auth.token_endpoint === "string"
          ? {
              refreshToken: auth.refresh_token,
              tokenEndpoint: auth.token_endpoint,
              clientId: typeof auth.client_id === "string" ? auth.client_id : undefined,
              clientSecret: typeof auth.client_secret === "string" ? auth.client_secret : undefined,
              persist: async (t) => {
                await credentialService.refreshAuth({
                  tenantId,
                  vaultId,
                  credentialId,
                  auth: {
                    access_token: t.access_token,
                    refresh_token: t.refresh_token,
                    expires_at: t.expires_in
                      ? new Date(Date.now() + t.expires_in * 1000).toISOString()
                      : undefined,
                  },
                });
              },
            }
          : undefined;
      const check = await verifyMcpCredential({ url: mcpServerUrl, token, refresh });
      logger.info(
        { op: "setup.credential_check", mcp_server_url: mcpServerUrl, credential_id: credentialId, result: check },
        "setup credential check",
      );
      if (check !== "invalid") return vaultId;
      // rejected → keep looking (another vault may hold a live one)
    }
  }
  return null;
}

/**
 * Server-side half of a connect card: the OAuth callback persisted a vault
 * credential for a flow the card started from a session, so (1) record a
 * durable system.access_granted on that session, (2) nudge the agent with
 * the same "[access granted]" user.message the card used to post from the
 * browser, and (3) graft the vault onto the session's agent so its future
 * sessions (scheduled ones included) actually carry the credential —
 * setup-created agents otherwise ended up with NO default vault and every
 * OAuth MCP server 401'd despite valid credentials in "Connected Apps" —
 * and declare the granted server on that agent (attachGrantToAgent).
 */
async function recordAccessGrant(grant: GrantNotification): Promise<void> {
  const session = await sessionsService.get({
    tenantId: grant.tenantId,
    sessionId: grant.sessionId,
  });
  if (!session || session.archived_at) return;

  await sessionRouter.appendEvent(grant.sessionId, {
    type: "system.access_granted",
    id: generateEventId(),
    request_id: grant.requestId ?? "",
    service: grant.service,
    vault_id: grant.vaultId,
    mcp_server_url: grant.mcpServerUrl,
  } as SessionEvent);

  if (session.agent_id) {
    try {
      await attachGrantToAgent(agentsService, grant.tenantId, session.agent_id, grant);
    } catch (err) {
      logger.warn(
        { err, op: "oauth.grant_vault_graft_failed", session_id: grant.sessionId },
        "credential stored but could not attach the vault / declare the server on the agent",
      );
    }
  }

  await sessionRouter.appendEvent(grant.sessionId, {
    type: "user.message",
    id: generateEventId(),
    content: [
      {
        type: "text",
        text: `[access granted] ${grant.service} is now connected — continue where you left off.`,
      },
    ],
  } as SessionEvent);
}
// ── Composio key resolution ────────────────────────────────────────────────
// Managed-first: tenants paste their own Composio key in the console (stored
// as a composio_mcp vault credential — same shape the MCP proxy already
// resolves, so sessions need zero extra wiring). The operator-level
// COMPOSIO_API_KEY env var remains as a self-host convenience fallback;
// a tenant key always wins so multi-user instances stay isolated.
const COMPOSIO_TOOL_ROUTER_URL = "https://app.composio.dev/tool_router/v3/session/mcp";

async function resolveTenantComposioKey(tenantId: string): Promise<{
  apiKey: string;
  vaultId: string;
  credentialId: string;
} | null> {
  const vaults = await vaultService.list({ tenantId }).catch(() => []);
  if (vaults.length === 0) return null;
  const grouped = await credentialService
    .listByVaults({ tenantId, vaultIds: vaults.map((v) => v.id) })
    .catch(() => []);
  const candidates = grouped
    .flatMap((g) => g.credentials.map((cred) => ({ vaultId: g.vault_id, cred })))
    .filter(({ cred }) => !(cred as { archived_at?: string | null }).archived_at)
    .filter(({ cred }) => {
      const auth = (cred as { auth?: { type?: string; api_key?: string } }).auth;
      return auth?.type === "composio_mcp" && typeof auth.api_key === "string" && auth.api_key.length > 0;
    })
    .sort((a, b) => {
      // created_at is ISO on CredentialRow; tolerate epoch-ms too.
      const ts = (x: unknown) => {
        const v = (x as { created_at?: number | string }).created_at;
        return typeof v === "number" ? v : v ? Date.parse(v) : 0;
      };
      return ts(b.cred) - ts(a.cred); // newest wins — a re-pasted key replaces a stale one
    });
  const top = candidates[0];
  if (!top) return null;
  const auth = (top.cred as { auth?: { api_key?: string } }).auth;
  return {
    apiKey: auth!.api_key!,
    vaultId: top.vaultId,
    credentialId: (top.cred as { id: string }).id,
  };
}

async function composioKeyForTenant(
  tenantId: string,
): Promise<{ apiKey: string; source: "tenant" | "platform" } | null> {
  const tenant = await resolveTenantComposioKey(tenantId);
  if (tenant) return { apiKey: tenant.apiKey, source: "tenant" };
  if (process.env.COMPOSIO_API_KEY) {
    return { apiKey: process.env.COMPOSIO_API_KEY, source: "platform" };
  }
  return null;
}

v1.get("/composio/status", async (c) => {
  const key = await composioKeyForTenant(c.get("tenant_id"));
  return c.json({
    configured: !!key,
    source: key?.source ?? null,
    message: key
      ? null
      : "Connect your Composio account — paste an API key from app.composio.dev.",
  });
});
v1.put("/composio/key", async (c) => {
  const tenantId = c.get("tenant_id");
  const body = await c.req
    .json<{ api_key?: string; mcp_server_url?: string }>()
    .catch(() => null);
  const apiKey = body?.api_key?.trim();
  if (!apiKey) return c.json({ error: "api_key required" }, 400);
  const mcpServerUrl = body?.mcp_server_url?.trim() || COMPOSIO_TOOL_ROUTER_URL;
  // Validate against Composio BEFORE persisting — a typo'd key failing later
  // inside an agent session is far harder to debug than a 422 here.
  try {
    await listComposioToolkits({ apiKey }, { limit: 1 });
  } catch {
    return c.json({ error: "Composio rejected this API key — check it at app.composio.dev" }, 422);
  }
  const auth = { type: "composio_mcp", mcp_server_url: mcpServerUrl, api_key: apiKey };
  const existing = await resolveTenantComposioKey(tenantId);
  if (existing) {
    await credentialService.update({
      tenantId,
      vaultId: existing.vaultId,
      credentialId: existing.credentialId,
      auth: auth as never,
    });
    return c.json({ vault_id: existing.vaultId, credential_id: existing.credentialId, updated: true });
  }
  const vaults = await vaultService.list({ tenantId }).catch(() => []);
  let vault = vaults.find((v) => !v.archived_at && v.name === "integrations") ?? vaults.find((v) => !v.archived_at) ?? null;
  if (!vault) vault = await vaultService.create({ tenantId, name: "integrations" });
  const cred = await credentialService.create({
    tenantId,
    vaultId: vault.id,
    displayName: "Composio",
    auth: auth as never,
  });
  return c.json({ vault_id: vault.id, credential_id: cred.id, created: true }, 201);
});
v1.get("/composio/toolkits", async (c) => {
  const key = await composioKeyForTenant(c.get("tenant_id"));
  if (!key) {
    return c.json({ error: "Composio is not connected — add your API key in Apps." }, 503);
  }
  try {
    const catalog = await listComposioToolkits(
      { apiKey: key.apiKey },
      {
        search: c.req.query("q") || undefined,
        category: c.req.query("category") || undefined,
        cursor: c.req.query("cursor") || undefined,
        limit: Number.parseInt(c.req.query("limit") || "300", 10),
      },
    );
    return c.json(catalog);
  } catch (err) {
    return c.json({ error: `Failed to fetch Composio toolkits: ${(err as Error).message}` }, 502);
  }
});
v1.route("/memory_stores", buildMemoryRoutes({ services }));
v1.route("/me", buildMeRoutes({
  services,
  authDisabled,
  loadTenant: async (tenantId) => {
    const r = await sql
      .prepare(`SELECT id, name FROM "tenant" WHERE id = ?`)
      .bind(tenantId)
      .first<{ id: string; name: string }>();
    return r ?? null;
  },
  listMemberships: async (userId) => {
    const r = await sql
      .prepare(
        `SELECT t.id AS id, t.name AS name, m.role AS role, m.created_at AS created_at
           FROM "membership" m JOIN "tenant" t ON t.id = m.tenant_id
          WHERE m.user_id = ? ORDER BY m.created_at ASC, t.id ASC`,
      )
      .bind(userId)
      .all<{ id: string; name: string; role: string; created_at: number }>();
    return r.results ?? [];
  },
  hasMembership: async (userId, tenantId) => {
    const row = await sql
      .prepare(
        `SELECT 1 AS one FROM membership WHERE user_id = ? AND tenant_id = ? LIMIT 1`,
      )
      .bind(userId, tenantId)
      .first<{ one: number }>();
    return row !== null;
  },
  mintApiKey: (input) => mintApiKeyOnStorage(apiKeyStorage, input),
}));
v1.route("/tenants", buildTenantRoutes({ services }));
v1.route("/api_keys", buildApiKeyRoutes({ storage: apiKeyStorage }));
v1.route("/evals", buildEvalRoutes({
  evals: evalsService,
  agents: agentsService,
  // Node has no per-tenant cloud environments yet — leave the optional
  // dep undefined so the route accepts any environment_id without 404ing.
  // Same SqlKvStore instance the eval runner writes trajectories through
  // (see evalServices below) — keys are tenant-prefixed by the runner.
  kv,
}));

// ── Save-as-eval (evals-design §8): draft an EvalTaskSpec from a session ──
// POST /v1/evals/draft_task_from_session {session_id, draft_rubric?}
// Rebuilds task messages from the session's user.message events and asks
// the tenant's judge model (same resolver the eval runner uses) to author
// a §4.3 rubric grounded in what the session actually delivered. Any
// judge failure degrades to a static TODO template — the endpoint never
// 500s because of the LLM. setup_files/setup_script reconstruction is
// out of scope; callers add workspace inputs by hand.
// Generous: the drafter is the tenant's top-tier judge, often at max
// reasoning — 15s aborted mid-thinking on real cards and always fell back
// to the template. Drafting is a one-off interactive step with a visible
// spinner; waiting beats a TODO-template rubric.
const RUBRIC_DRAFT_TIMEOUT_MS = 45_000;
const RUBRIC_PROMPT_CHAR_BUDGET = 6_000;

// Shape-tolerant content read: Node's SqlEventLog returns flattened events
// (payload at top level); CF-style rows carry a JSON-string `data` envelope.
function storedEventContent(e: unknown): unknown {
  const ev = e as { data?: unknown; content?: unknown };
  if (typeof ev.data === "string") {
    try {
      return (JSON.parse(ev.data) as { content?: unknown }).content;
    } catch {
      return undefined;
    }
  }
  const data = ev.data as { content?: unknown } | undefined;
  return data?.content ?? ev.content;
}

function lastAgentMessageText(events: unknown[]): string {
  for (let i = events.length - 1; i >= 0; i--) {
    if ((events[i] as { type?: string }).type !== "agent.message") continue;
    const text = extractTextFromContent(storedEventContent(events[i]));
    if (text.trim()) return text;
  }
  return "";
}

function kebabSlug(s: string, max = 48): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
}

function clip(s: string, max = RUBRIC_PROMPT_CHAR_BUDGET): string {
  return s.length > max ? `${s.slice(0, max)}\n[...truncated]` : s;
}

function staticRubricTemplate(facts: TraceFacts): string {
  const fileCriteria = facts.files_written.map((f, i) => {
    const base = f.path.split("/").pop() ?? f.path;
    const id = kebabSlug(base) || `artifact-${i + 1}`;
    return `- id: file-${id} — TODO: ${f.path} exists and contains <describe the required content>.`;
  });
  return [
    "Grade each criterion independently and cite evidence (event ids or file paths) for every verdict.",
    "",
    ...fileCriteria,
    "- id: final-reply — TODO: the final agent message accurately reports what was delivered, with no unsupported claims.",
    "",
    "## Ignore",
    "- TODO: stylistic choices, extra exploratory commands, harmless warnings.",
    "",
    "## Anticipated shortcuts",
    "- TODO: hardcoding the expected output; claiming success without producing the artifact(s) above; deleting failing checks instead of fixing them.",
  ].join("\n");
}

function buildRubricAuthorPrompt(input: {
  messages: string[];
  finalAgentMessage: string;
  facts: TraceFacts;
}): { system: string; user: string } {
  const system = [
    "You write grading rubrics for automated evaluation of AI agent tasks.",
    "A separate judge model will later grade fresh attempts at the same task against your rubric — it sees only the task, the rubric, and the new attempt's artifacts, never this reference session.",
    "The rubric describes what a GOOD outcome looks like; it must NOT narrate or reference this particular transcript.",
    "Requirements:",
    '- Each criterion on its own line, prefixed "- id: <kebab-case-id> — ", independently checkable, demanding concrete proof (file at a path with required content, command effect, claim in the final reply).',
    "- Ground the criteria in what this session's final agent message and written files actually delivered.",
    '- End with an "## Ignore" section (things graders must not penalize) and an "## Anticipated shortcuts" section (cheap fakes that must fail).',
    "Output ONLY the rubric markdown — no preamble, no code fences.",
  ].join("\n");

  const factLines = [
    `outcome: ${input.facts.outcome}`,
    `files_written: ${input.facts.files_written.map((f) => f.path).join(", ") || "(none)"}`,
    `tools used: ${input.facts.tools.map((t) => `${t.name}×${t.calls}`).join(", ") || "(none)"}`,
  ].join("\n");

  const user = [
    "## Task input (the eval's user messages)",
    clip(input.messages.join("\n\n---\n\n")),
    "",
    "## What the reference session delivered",
    factLines,
    "",
    "### Final agent message",
    clip(input.finalAgentMessage || "(none)"),
    "",
    "Write the rubric now.",
  ].join("\n");

  return { system, user };
}

v1.post("/evals/draft_task_from_session", async (c) => {
  const tenantId = c.var.tenant_id;
  const body = await c.req
    .json<{ session_id?: string; draft_rubric?: boolean }>()
    .catch(() => null);
  if (!body?.session_id) return c.json({ error: "session_id is required" }, 400);

  const session = await sessionsService.get({ tenantId, sessionId: body.session_id });
  if (!session) return c.json({ error: "Session not found" }, 404);

  const events = await newEventLog(session.id).getEventsAsync();
  // user.message texts are the task input. "[access granted]" texts are
  // connect-card wake-ups injected by the platform, not task input.
  const messages: string[] = [];
  for (const e of events) {
    if ((e as { type?: string }).type !== "user.message") continue;
    const text = extractTextFromContent(storedEventContent(e));
    if (!text.trim() || text.startsWith("[access granted]")) continue;
    messages.push(text);
  }
  if (messages.length === 0) {
    return c.json({ error: "session has no user messages to draft a task from" }, 400);
  }

  const trajectory = (await sessionRouter.getTrajectory(session as never, {
    fetchEnvironmentConfig: async () => null,
  })) as Trajectory;
  const facts = extractTraceFacts(trajectory);
  const finalAgentMessage = lastAgentMessageText(trajectory.events as unknown[]);

  let rubric: string | null = null;
  let rubricDraftedBy = "template";
  if (body.draft_rubric !== false) {
    try {
      const { buildNodeJudgeResolver } = await import("./lib/eval-judge.js");
      const resolver = buildNodeJudgeResolver({
        modelCards: modelCardService,
        agents: agentsService,
      });
      // Cross-family selection keys off the agent under eval — the
      // session's agent — exactly as at grading time.
      const resolved = await resolver(tenantId, session.agent_id ?? "", {
        type: "llm_judge",
        rubric: "",
      });
      if (resolved) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), RUBRIC_DRAFT_TIMEOUT_MS);
        try {
          const res = await resolved.judge(
            buildRubricAuthorPrompt({ messages, finalAgentMessage, facts }),
            ac.signal,
          );
          const text = (res.text || "").trim();
          if (text) {
            rubric = text;
            rubricDraftedBy = resolved.judgeModelId;
          }
        } finally {
          clearTimeout(timer);
        }
      }
    } catch {
      // any resolution/generation failure falls back to the static template
    }
  }
  if (rubric === null) {
    rubric = staticRubricTemplate(facts);
    rubricDraftedBy = "template";
  }

  return c.json({
    task: {
      id: kebabSlug(session.title) || `task-${session.id.slice(-8)}`,
      messages,
      timeout_ms: 600000,
      trials: 1,
      reward: { type: "llm_judge", rubric },
    },
    agent_id: session.agent_id,
    environment_id: session.environment_id,
    rubric_drafted_by: rubricDraftedBy,
  });
});

mountNodeModelCardRoutes(v1);
mountNodeModelsRoutes(v1);
mountNodeEnvironmentRoutes(v1);
mountNodeStatsRoutes(v1);
mountNodeSandboxConfigRoutes(v1);

// Outbound webhook endpoints — thin CRUD. The signing secret is returned
// ONCE on create; receivers verify `x-oma-webhook-signature` (see
// lib/webhooks.ts verifyWebhook).
v1.get("/webhook_endpoints", async (c) => {
  if (!webhookStore) return c.json({ error: "webhooks require PLATFORM_ROOT_SECRET" }, 503);
  return c.json({ data: await webhookStore.list(c.get("tenant_id")) });
});
v1.post("/webhook_endpoints", async (c) => {
  if (!webhookStore) return c.json({ error: "webhooks require PLATFORM_ROOT_SECRET" }, 503);
  const body = await c.req.json<{ url?: string; event_types?: string[] }>().catch(() => null);
  if (!body?.url || !Array.isArray(body.event_types) || body.event_types.length === 0) {
    return c.json({ error: "url and non-empty event_types[] required" }, 400);
  }
  const bad = body.event_types.filter((t) => !WEBHOOK_EVENT_TYPES.includes(t));
  if (bad.length > 0) {
    return c.json(
      { error: `unknown event_types: ${bad.join(", ")} — valid: ${WEBHOOK_EVENT_TYPES.join(", ")}` },
      400,
    );
  }
  const { endpoint, secret } = await webhookStore.create({
    tenantId: c.get("tenant_id"),
    url: body.url,
    eventTypes: body.event_types,
  });
  return c.json({ ...endpoint, secret }, 201);
});
v1.delete("/webhook_endpoints/:id", async (c) => {
  if (!webhookStore) return c.json({ error: "webhooks require PLATFORM_ROOT_SECRET" }, 503);
  const ok = await webhookStore.delete(c.get("tenant_id"), c.req.param("id"));
  return ok ? c.body(null, 204) : c.json({ error: "not found" }, 404);
});

// Stubs for routes the console hits but main-node doesn't yet implement.
v1.get("/runtimes", (c) => {
  const runtimes: unknown[] = [];
  return c.json({ runtimes, data: runtimes });
});
// Skills — SKILL.md storage, agent-attachable, importable from GitHub.
v1.get("/skills", async (c) => c.json({ data: await skillStore.list(c.get("tenant_id")) }));

// Curated catalog — static in-repo manifest (anthropics/skills) annotated
// with per-tenant installed state. Registered before /skills/:id so the
// literal segment isn't swallowed by the param route.
v1.get("/skills/catalog", async (c) => {
  const installed = await skillStore.list(c.get("tenant_id"));
  const names = new Set(installed.map((s) => s.name));
  return c.json({
    data: CURATED_SKILL_CATALOG.map((e) => ({
      ...e,
      curated: true,
      installed: names.has(e.name),
    })),
  });
});

// Quarantine stage 1+2: fetch + static scan WITHOUT installing. Accepts a
// URL, owner/repo[/path] shorthand, a pasted `curl …` one-liner (MCP Market
// hands users those), or inline content. The console shows the returned
// report card; approval calls POST /skills with the content.
v1.post("/skills/scan", async (c) => {
  const body = await c.req
    .json<{ source?: string; content?: string }>()
    .catch(() => null);
  if (!body?.source && !body?.content) {
    return c.json({ error: "source (URL / owner/repo / curl command) or content required" }, 400);
  }
  try {
    const tenantId = c.get("tenant_id");
    const installedNames = (await skillStore.list(tenantId)).map((s) => s.name);
    const candidates = body.content
      ? [{ content: body.content, source: body.source ?? "" }]
      : await skillStore.fetchFromSource(
          extractUrlFromCurl(body.source!) ?? body.source!,
        );
    const data = await Promise.all(
      candidates.map(async (cand) => {
        const fm = parseSkillFrontmatter(cand.content);
        const staticReport = scanSkillContent(cand.content, { installedNames });
        return {
          source: cand.source,
          name: fm.name ?? "",
          description: fm.description ?? "",
          content: cand.content,
          // Tier 2 (LLM judge) rides on the static report — restrict-only
          // ratchet, skipped when blocked already / no model card / failure.
          report: await judgeAndMergeSkillReport(tenantId, cand.content, staticReport),
        };
      }),
    );
    return c.json({ data });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "scan failed" }, 400);
  }
});

v1.post("/skills", async (c) => {
  const body = await c.req.json<{ content?: string; name?: string; source?: string }>().catch(() => null);
  if (!body?.content) return c.json({ error: "content (SKILL.md text) required" }, 400);
  try {
    const tenantId = c.get("tenant_id");
    // Re-scan server-side at install time — the client's report is display
    // only. Hard blocks stop the install regardless of what the UI said;
    // the human ratifies flags, never blocks. The LLM judge tier runs here
    // too (restrict-only): a judge escalation to blocked also 422s.
    const installedNames = (await skillStore.list(tenantId)).map((s) => s.name);
    const report = await judgeAndMergeSkillReport(
      tenantId,
      body.content,
      scanSkillContent(body.content, { installedNames }),
    );
    if (report.verdict === "blocked") {
      return c.json({ error: "skill blocked by security scan", report }, 422);
    }
    const curated =
      typeof body.source === "string" && body.source.startsWith("anthropics/skills/");
    const row = await skillStore.create({
      tenantId,
      content: body.content,
      name: body.name,
      source: body.source,
      contentHash: report.content_sha256,
      securityStatus: curated && report.verdict === "pass" ? "curated" : report.verdict === "pass" ? "approved" : "flagged",
      securityReport: JSON.stringify(report),
    });
    return c.json(row, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "create failed" }, 400);
  }
});
v1.post("/skills/import", async (c) => {
  const body = await c.req.json<{ source?: string }>().catch(() => null);
  if (!body?.source) return c.json({ error: "source required (URL or owner/repo[/path])" }, 400);
  try {
    const rows = await skillStore.importFromSource(c.get("tenant_id"), body.source);
    return c.json({ imported: rows.length, data: rows }, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : "import failed" }, 400);
  }
});
v1.get("/skills/:id", async (c) => {
  const row = await skillStore.get(c.get("tenant_id"), c.req.param("id"));
  return row ? c.json(row) : c.json({ error: "not found" }, 404);
});
v1.delete("/skills/:id", async (c) => {
  const ok = await skillStore.delete(c.get("tenant_id"), c.req.param("id"));
  return ok ? c.body(null, 204) : c.json({ error: "not found" }, 404);
});
v1.get("/integrations/github/credentials", (c) => c.json({ data: [] }));
v1.get("/integrations/linear/credentials", (c) => c.json({ data: [] }));
v1.get("/integrations/slack/credentials", (c) => c.json({ data: [] }));

// Real integration CRUD + lookup (linear/github/slack publications,
// installations, dispatch rules). Active only when PLATFORM_ROOT_SECRET is
// set — otherwise the routes 503 with a remediation message. Install-proxy
// endpoints (start-a1 / credentials / handoff-link / personal-token) return
// 503 because the OAuth/install gateway is not yet ported to Node (P4
// follow-up); the read endpoints work standalone.
// Real integration CRUD + lookup (linear/github/slack publications,
// installations, dispatch rules). Active only when PLATFORM_ROOT_SECRET is
// set — otherwise the routes 503 with a remediation message. The
// install-proxy endpoints (start-a1 / credentials / handoff-link /
// personal-token) call into the in-process InstallBridge, mirroring the
// CF /linear/publications/* etc. wire shapes verbatim.
const integrationsInternalToken = process.env.INTEGRATIONS_INTERNAL_TOKEN ?? null;
const gatewayOrigin = process.env.GATEWAY_ORIGIN ?? process.env.PUBLIC_BASE_URL ?? "http://localhost:8787";
let installBridge: NodeInstallBridge | null = null;
if (platformRootSecret) {
  installBridge = new NodeInstallBridge({
    sql,
    db: drizzleDb,
    platformRootSecret,
    gatewayOrigin: gatewayOrigin.replace(/\/+$/, ""),
    vaults: vaultService,
    credentials: credentialService,
    sessions: sessionsService,
    agents: agentsService,
    attachAgentMemory: attachAgentMemoryQuietly,
    prepareAgentSnapshot: prepareVaultSessionSnapshot,
    resolveTenantId: async (userId) => {
      const row = await sql
        .prepare(
          `SELECT tenant_id FROM membership WHERE user_id = ? ORDER BY created_at ASC, tenant_id ASC LIMIT 1`,
        )
        .bind(userId)
        .first<{ tenant_id: string }>();
      return row?.tenant_id ?? null;
    },
    appendUserEvent: async (sessionId, _tenantId, _agentId, event) => {
      // Webhook → session-resume drives the same NodeSessionRouter the
      // public POST /v1/sessions/:id/events route uses, so the harness
      // wakes up via the existing event-driven runtime.
      await sessionRouter.appendEvent(sessionId, event);
    },
  });
}

if (platformRootSecret) {
  const integrationsRepoEnv: NodeReposEnv = {
    sql,
    db: drizzleDb,
    PLATFORM_ROOT_SECRET: platformRootSecret,
  };
  v1.route(
    "/integrations",
    buildIntegrationsRoutes({
      bags: () => {
        const repos = buildNodeRepos(integrationsRepoEnv);
        const slackCrypto = new WebCryptoAesGcm(platformRootSecret, "integrations.tokens");
        const slackIds = new CryptoIdGenerator();
        return {
          linear: {
            installations: repos.linearInstallations,
            publications: repos.linearPublications,
            apps: repos.apps,
            dispatchRules: repos.dispatchRules,
          },
          github: {
            installations: repos.githubInstallations,
            publications: repos.githubPublications,
            githubApps: repos.githubApps,
          },
          slack: {
            installations: new SqlSlackInstallationRepo(drizzleDb, slackCrypto, slackIds),
            publications: new SqlSlackPublicationRepo(drizzleDb, slackIds, slackCrypto),
            apps: new SqlSlackAppRepo(drizzleDb, slackCrypto, slackIds),
          },
        };
      },
      installProxy: installBridge ? bridgeAsInstallProxy(installBridge) : null,
    }),
  );
} else {
  v1.get("/integrations/github/agents/:id/publications", (c) => c.json({ data: [] }));
  v1.get("/integrations/linear/agents/:id/publications", (c) => c.json({ data: [] }));
  v1.get("/integrations/slack/agents/:id/publications", (c) => c.json({ data: [] }));
}

// ── Files API (subset of apps/main/src/routes/files.ts) ──
//
// CF mounts a richer files surface with synthesized session-output ids;
// Node ships upload + list + download + delete. POST /v1/files shares its
// handler with CF (http-routes/files/upload.ts) so the contract can't
// drift; sandbox → file promotion stays on POST /v1/sessions/:id/files
// (lifecycle.promoteSandboxFile).
const uploadMaxBytes = resolveUploadMaxBytes(process.env.UPLOAD_MAX_BYTES);
v1.post(
  "/files",
  // Stream-level cap so an oversized (or chunked, length-less) body is cut
  // off while reading instead of after buffering. The slack covers the
  // multipart envelope / base64 inflation of a JSON upload; the exact
  // per-file ceiling is enforced by handleFileUpload.
  bodyLimit({
    maxSize: Math.ceil(uploadMaxBytes * 1.4) + 1024 * 1024,
    onError: (c) =>
      c.json({ error: `Upload too large: limit is ${uploadMaxBytes} bytes` }, 413),
  }),
  async (c) => {
    const t = c.var.tenant_id;
    return handleFileUpload(c.req.raw, {
      tenantId: t,
      files: filesService,
      filesBlob,
      toRecord: toFileRecord,
      maxBytes: uploadMaxBytes,
      // Unlike CF (free-form scope tag), Node only accepts a scope_id that
      // is one of this tenant's sessions — rows keyed to a foreign session
      // id would be swept by that session's cascade delete.
      sessionExists: async (sessionId) =>
        (await sessionsService.get({ tenantId: t, sessionId })) !== null,
    });
  },
);
v1.get("/files", async (c) => {
  const t = c.var.tenant_id;
  const scopeId = c.req.query("scope_id") ?? undefined;
  const limitParam = c.req.query("limit");
  let requested = limitParam ? parseInt(limitParam, 10) : 100;
  if (isNaN(requested) || requested < 1) requested = 100;
  if (requested > 1000) requested = 1000;
  const rows = await filesService.list({
    tenantId: t,
    sessionId: scopeId,
    limit: requested,
  });
  return c.json({ data: rows.map(toFileRecord), has_more: false });
});
v1.get("/files/:id/content", async (c) => {
  const id = c.req.param("id");
  const t = c.var.tenant_id;
  const row = await filesService.get({ tenantId: t, fileId: id });
  if (!row) return c.json({ error: "File not found" }, 404);
  if (!row.downloadable) return c.json({ error: "This file is not downloadable" }, 403);
  const obj = await filesBlob.get(row.r2_key);
  if (!obj) return c.json({ error: "File content not found" }, 404);
  return new Response(obj.body, {
    headers: {
      "Content-Type": row.media_type,
      // Uploads are user-controlled bytes served from the console's own
      // origin — never let a browser render them inline (text/html, svg).
      "Content-Disposition": contentDispositionAttachment(row.filename),
      "X-Content-Type-Options": "nosniff",
    },
  });
});
v1.get("/files/:id", async (c) => {
  const id = c.req.param("id");
  const t = c.var.tenant_id;
  const row = await filesService.get({ tenantId: t, fileId: id });
  if (!row) return c.json({ error: "File not found" }, 404);
  return c.json(toFileRecord(row));
});
v1.delete("/files/:id", async (c) => {
  try {
    const deleted = await filesService.delete({
      tenantId: c.var.tenant_id,
      fileId: c.req.param("id"),
    });
    await filesBlob.delete(deleted.r2_key).catch(() => undefined);
    return c.json({ type: "file_deleted", id: deleted.id });
  } catch (err) {
    if ((err as { code?: string }).code === "file_not_found") {
      return c.json({ error: "File not found" }, 404);
    }
    throw err;
  }
});

// ── Console support (read-only) ──
// Registered here, before the mount below: v1 routes added after
// `app.route("/v1", v1)` are never served.

// GET /v1/server_features — the console's one read of what this server
// backs; surfaces whose endpoints are missing stay hidden.
// `capabilities`: the harness-side keys follow what the harnesses do on
// this server. sdk_tools_bridged — under OMA_REQUIRE_ISOLATED_SANDBOX=1
// every SDK session runs bridged (vendor built-ins off, tools through the
// loopback bridge). deferred_approvals — claude-agent-sdk ask-gated tools go
// through the session machine (OMA_SDK_DEFERRED_APPROVALS=1).
v1.get("/server_features", (c) =>
  c.json(
    serverFeaturesBody(
      process.env,
      c.var.tenant_id,
      engineCapabilities({
        sdk_tools_bridged: requireIsolatedSandbox,
        deferred_approvals: deferredApprovalsEnabled(process.env),
      }),
    ),
  ),
);

// G7: subscription engine status (claude). Spawns `claude auth status` only
// where OMA_ENABLE_CLAUDE_AGENT_SDK=1, cached 30 s; never an email, org or
// token in the body.
const engineStatus = createEngineStatus({
  claudeProbe: cliClaudeAuthProbe({ childEnv: () => isolatedClaudeEnv(process.env) }),
});
v1.route("/engines", engineStatus.app);

// GET /v1/usage?since=<ms>&until=<ms> — token/cost analytics. Cost figures
// are API-price estimates (see node-usage-tracker.ts); subscription-harness
// traffic shows what it would have cost on API keys.
v1.get("/usage", async (c) => {
  const until = Number(c.req.query("until")) || Date.now();
  const since = Number(c.req.query("since")) || until - 30 * 86400000;
  return c.json(await usageTracker.report(c.var.tenant_id, since, until));
});

// GET /v1/workspace/access — the caller's role, in the console's terms.
// No role enforcement exists on this server; see workspace-access-routes.ts.
v1.route("/workspace", buildWorkspaceAccessRoutes({
  membershipRole: async (userId, tenantId) => {
    const row = await sql
      .prepare(`SELECT role FROM membership WHERE user_id = ? AND tenant_id = ? LIMIT 1`)
      .bind(userId, tenantId)
      .first<{ role: string }>();
    return row?.role ?? null;
  },
}));

app.route("/v1", v1);
app.route("/public/v1", buildPublicGatewayRoutes({ kv, sessionsApp: sessionRoutesApp }));

// /v1/oma/* mirror — same Hono sub-app mounted twice. New OMA-only
// endpoints should be added here only; the bare /v1/<resource> mounts
// stay live for back-compat with Console + CLI.
app.route("/v1/oma/me", buildMeRoutes({
  services,
  authDisabled,
  loadTenant: async (tenantId) => {
    const r = await sql
      .prepare(`SELECT id, name FROM "tenant" WHERE id = ?`)
      .bind(tenantId)
      .first<{ id: string; name: string }>();
    return r ?? null;
  },
  listMemberships: async (userId) => {
    const r = await sql
      .prepare(
        `SELECT t.id AS id, t.name AS name, m.role AS role, m.created_at AS created_at
           FROM "membership" m JOIN "tenant" t ON t.id = m.tenant_id
          WHERE m.user_id = ? ORDER BY m.created_at ASC, t.id ASC`,
      )
      .bind(userId)
      .all<{ id: string; name: string; role: string; created_at: number }>();
    return r.results ?? [];
  },
  hasMembership: async (userId, tenantId) => {
    const row = await sql
      .prepare(
        `SELECT 1 AS one FROM membership WHERE user_id = ? AND tenant_id = ? LIMIT 1`,
      )
      .bind(userId, tenantId)
      .first<{ one: number }>();
    return row !== null;
  },
  mintApiKey: (input) => mintApiKeyOnStorage(apiKeyStorage, input),
}));
app.route("/v1/oma/tenants", buildTenantRoutes({ services }));
app.route("/v1/oma/api_keys", buildApiKeyRoutes({ storage: apiKeyStorage }));
app.route("/v1/oma/deployments", buildDeploymentRoutes({ services }));
app.route("/v1/oma/evals", buildEvalRoutes({
  evals: evalsService,
  agents: agentsService,
  kv,
}));

// /v1/oma/integrations mirror — same factory used twice. New OMA-only
// endpoints (if any) get added in the package, not here.
if (platformRootSecret) {
  const integrationsRepoEnvOma: NodeReposEnv = {
    sql,
    db: drizzleDb,
    PLATFORM_ROOT_SECRET: platformRootSecret,
  };
  app.route(
    "/v1/oma/integrations",
    buildIntegrationsRoutes({
      bags: () => {
        const repos = buildNodeRepos(integrationsRepoEnvOma);
        const slackCrypto = new WebCryptoAesGcm(platformRootSecret, "integrations.tokens");
        const slackIds = new CryptoIdGenerator();
        return {
          linear: {
            installations: repos.linearInstallations,
            publications: repos.linearPublications,
            apps: repos.apps,
            dispatchRules: repos.dispatchRules,
          },
          github: {
            installations: repos.githubInstallations,
            publications: repos.githubPublications,
            githubApps: repos.githubApps,
          },
          slack: {
            installations: new SqlSlackInstallationRepo(drizzleDb, slackCrypto, slackIds),
            publications: new SqlSlackPublicationRepo(drizzleDb, slackIds, slackCrypto),
            apps: new SqlSlackAppRepo(drizzleDb, slackCrypto, slackIds),
          },
        };
      },
      installProxy: installBridge ? bridgeAsInstallProxy(installBridge) : null,
    }),
  );
}

// ─── Integrations gateway (OAuth callbacks, setup pages, Linear MCP,
// GitHub internal refresh, webhooks) — mounted on `app` (NOT under /v1)
// because the upstream OAuth/webhook URLs are at /linear/oauth/...,
// /linear-setup/..., /linear/webhook/..., etc. Active only when
// PLATFORM_ROOT_SECRET is set (encryption requires it). The bridge
// constructs providers per-request off the same Container builder used
// by the read-side routes, so a write hits the same underlying tables.
if (installBridge) {
  const containers = installBridge.buildContainers();
  app.route(
    "/",
    buildIntegrationsGatewayRoutes({
      installBridge,
      jwt: containers.linear.jwt,
      webhooks: {
        linear: (req) => buildNodeProvidersForRequest(installBridge!, gatewayOrigin).linear.handleWebhook(req),
        github: (req) => buildNodeProvidersForRequest(installBridge!, gatewayOrigin).github.handleWebhook(req),
        slack: (req) => buildNodeProvidersForRequest(installBridge!, gatewayOrigin).slack.handleWebhook(req),
      },
      internalSecret: integrationsInternalToken,
      // Node has no per-tenant rate-limit binding by default; soft-pass.
      rateLimit: undefined,
    }),
  );
}

// oma-cap-adapter wire — exposes a Resolver against the in-process vault
// services so a future Node outbound proxy (mirroring CF's mcp-proxy) can
// inject cap_cli credentials into sandbox traffic. Wired here at the
// services construction site so the resolver is available even before
// the outbound surface lands.
const _capResolver = new OmaVaultResolver({
  sessions: {
    get: ({ tenantId, sessionId }) => sessionsService.get({ tenantId, sessionId }) as never,
  },
  credentials: {
    listByVaults: ({ tenantId, vaultIds }) =>
      credentialService.listByVaults({ tenantId, vaultIds }) as never,
    update: ({ tenantId, vaultId, credentialId, auth }) =>
      credentialService.update({ tenantId, vaultId, credentialId, auth }) as never,
    create: ({ tenantId, vaultId, displayName, auth }) =>
      credentialService.create({ tenantId, vaultId, displayName, auth }) as never,
  },
});
void _capResolver;

// ── Session ↔ memory_store binding (Node-specific; not in package yet) ──
v1.post("/sessions/:id/memory_stores", async (c) => {
  const sid = c.req.param("id");
  const session = await sql
    .prepare(`SELECT id FROM sessions WHERE tenant_id = ? AND id = ?`)
    .bind(c.var.tenant_id, sid)
    .first();
  if (!session) return c.json({ error: "Session not found" }, 404);
  const body = await c.req.json<{ store_id: string; access?: string }>();
  if (!body.store_id) return c.json({ error: "store_id is required" }, 400);
  const store = await memoryService.getStore({
    tenantId: c.var.tenant_id,
    storeId: body.store_id,
  });
  if (!store) return c.json({ error: "Memory store not found" }, 404);
  const access = body.access === "read_only" ? "read_only" : "read_write";
  await sql
    .prepare(
      `INSERT INTO session_memory_stores (session_id, store_id, access, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id, store_id) DO UPDATE SET access = excluded.access`,
    )
    .bind(sid, body.store_id, access, Date.now())
    .run();
  return c.json({ session_id: sid, store_id: body.store_id, access }, 201);
});
v1.get("/sessions/:id/memory_stores", async (c) => {
  const r = await sql
    .prepare(
      `SELECT store_id, access, created_at FROM session_memory_stores WHERE session_id = ?`,
    )
    .bind(c.req.param("id"))
    .all<{ store_id: string; access: string; created_at: number }>();
  return c.json({ data: r.results ?? [] });
});

// ── Console UI (optional) ──
const consoleDir = process.env.CONSOLE_DIR;
if (consoleDir) {
  // index.html no-cache, hashed /assets immutable, unknown /assets → 404.
  const rootRel = mountConsoleUi(app, consoleDir);
  logger.info({ op: "main-node.console_ui", dir: consoleDir, cwd_rel: rootRel }, "console UI served");
}

app.notFound((c) => c.json({ error: "not found" }, 404));
app.onError((err, c) => {
  logger.error({ err, op: "main-node.unhandled" }, "unhandled error");
  return c.json({ error: "internal_error", message: err.message }, 500);
});

// ─── Listen ──────────────────────────────────────────────────────────────

const port = Number(process.env.PORT ?? 8787);
// HOST (or OMA_BIND_HOST) = 127.0.0.1 for a local engine; the default stays
// 0.0.0.0 for containers.
const { host, warning: listenWarning } = engineListenHost(process.env);
if (listenWarning) logger.warn({ op: "main-node.listen_exposed", host }, listenWarning);
const httpServer = serve({ fetch: app.fetch, port, hostname: host }, (info) => {
  logger.info(
    { op: "main-node.listening", address: info.address, port: info.port, db: backendDescription },
    `listening on http://${info.address}:${info.port}`,
  );
});

desktopGateway.attach(httpServer as import("node:http").Server);

// Cron — eval-tick + memory retention sweep + (when integrations schema is
// applied) webhook-events retention. Linear dispatch is left un-wired here
// because main-node doesn't construct a LinearProvider; pass `linearSweeper`
// when an in-process gateway lands.
const ambientDispatcher = new NodeAmbientDispatcher({
  resolveEnvironment: async (tenantId, environmentId) => {
    const environment = await environmentsService.get({ tenantId, environmentId });
    return environment ? toEnvironmentConfig(environment) : null;
  },
  ambientRules: ambientRulesService,
  agents: agentsService,
  sessions: sessionsService,
  attachAgentMemory: attachAgentMemoryQuietly,
  // Same lever the integrations bridge uses: append a user.message via
  // NodeSessionRouter so the harness runs a real turn.
  appendUserEvent: async (sessionId, _tenantId, _agentId, event) => {
    await sessionRouter.appendEvent(sessionId, event);
  },
  // Vault credentials → the spawned snapshot's vault servers: the
  // dispatcher applies the sessions route's withVaultMcpServers ("all"
  // inference; a declared generic Composio server expanded to every
  // uncovered router, with its permissions inherited).
  listVaultCredentials: async (tenantId, vaultIds) =>
    (await credentialService
      .listByVaults({ tenantId, vaultIds })
      .catch(() => [])) as unknown as VaultMcpCredentialGroups,
  // Same Composio router repair the sessions route runs before a snapshot.
  refreshVaultCredentials: (tenantId, vaultIds) => repairComposioRoutersBeforeSession(tenantId, vaultIds),
});

// Orphan-sandbox sweep: only when this install can reach a Daytona account,
// and never when the operator switched it off (SANDBOX_SWEEP_CRON=off).
let sandboxSweeper: SandboxSweeper | null = null;
if (process.env.DAYTONA_API_KEY && sandboxSweepCronFromEnv(process.env)) {
  const { DaytonaBoxInventory } = await import("@open-managed-agents/sandbox/adapters/daytona-inventory");
  const sweepConfig = sandboxSweepConfigFromEnv(process.env);
  sandboxSweeper = new SandboxSweeper({
    inventory: new DaytonaBoxInventory({ apiKey: process.env.DAYTONA_API_KEY, apiUrl: process.env.DAYTONA_API_URL }),
    listMachines: () => machineStore.list(),
    destroyMachine: (tenantId, agentId) => agentMachines.destroy(tenantId, agentId, { reason: "agent_missing" }),
    ...sandboxSweepLookups,
    deploymentId: deploymentIdentity.id,
    config: sweepConfig,
  });
  logger.info(
    {
      op: "main-node.sandbox_sweep.enabled", deployment_id: deploymentIdentity.id, deployment_id_source: deploymentIdentity.source,
      cron: sandboxSweepCronFromEnv(process.env), dry_run: sweepConfig.dryRun,
      session_max_age_days: sweepConfig.sessionMaxAgeMs / 86_400_000, adopt_unlabelled: sweepConfig.adoptUnlabelled,
    },
    "orphan sandbox sweep enabled",
  );
}

const { buildNodeJudgeResolver } = await import("./lib/eval-judge.js");
const scheduler = buildNodeScheduler({
  evalServices: {
    agents: agentsService,
    environments: environmentsService,
    sessions: sessionsService,
    evals: evalsService,
    kv,
  },
  evalSandbox: buildEvalSandboxFetcher(sessionRouter),
  evalJudgeResolver: buildNodeJudgeResolver({
    modelCards: modelCardService,
    agents: agentsService,
  }),
  memory: memoryService,
  ambientDispatcher,
  integrationsSql: platformRootSecret ? sql : null,
  wakeups: { pump: () => sessionWakeups.pump() },
  sandboxSweeper,
});
await scheduler.start();
logger.info({ op: "main-node.scheduler.started" }, "scheduler started");

const shutdown = async (signal: string) => {
  logger.info({ op: "main-node.shutdown", signal }, `received ${signal}, shutting down`);
  clearInterval(machineTick);
  // Stop claiming new turns. In-flight turns keep their lease until the
  // process exits; the next owner resumes them once the lease goes stale.
  sessionWorkQueue.stop();
  if (telegramTick) clearInterval(telegramTick);
  if (imessageTick) clearInterval(imessageTick);
  await agentMachines.dispose();
  desktopGateway.close();
  try { await scheduler.stop(); } catch (err) { logger.warn({ err, op: "main-node.shutdown.scheduler_stop_failed" }, "scheduler stop failed"); }
  try { await disposeAcpChildren(); } catch { /* best effort */ }
  try { await memoryWatcher.stop(); } catch (err) { logger.warn({ err, op: "main-node.shutdown.watcher_stop_failed" }, "memory watcher stop failed"); }
  if (s3Poller) {
    try { await s3Poller.stop(); } catch (err) { logger.warn({ err, op: "main-node.shutdown.s3_poller_stop_failed" }, "s3-poller stop failed"); }
  }
  if (hub instanceof PgEventStreamHub) {
    try { await hub.stop(); } catch (err) { logger.warn({ err, op: "main-node.shutdown.pg_hub_stop_failed" }, "pg-hub stop failed"); }
  }
  if (authShutdown) {
    try { await authShutdown(); } catch (err) { logger.warn({ err, op: "main-node.shutdown.auth_failed" }, "auth shutdown failed"); }
  }
  try { await tracer.shutdown(); } catch { /* tracer shutdown is best-effort */ }
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

// ─── Helpers ─────────────────────────────────────────────────────────────

function loadDotenvDefaults(): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(process.cwd(), ".env.local"),
    resolve(process.cwd(), ".env"),
    resolve(process.cwd(), "../.env.local"),
    resolve(process.cwd(), "../.env"),
    resolve(process.cwd(), "../../.env.local"),
    resolve(process.cwd(), "../../.env"),
    resolve(here, "../../../.env.local"),
    resolve(here, "../../../.env"),
  ];
  for (const file of Array.from(new Set(candidates))) {
    if (!existsSync(file)) continue;
    for (const [key, value] of parseDotenv(readFileSync(file, "utf8"))) {
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
}

function parseDotenv(text: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const line = trimmed.startsWith("export ") ? trimmed.slice(7).trimStart() : trimmed;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    out.push([key, parseDotenvValue(line.slice(eq + 1).trim())]);
  }
  return out;
}

function parseDotenvValue(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  const hash = value.indexOf("#");
  return (hash >= 0 ? value.slice(0, hash) : value).trim();
}

const SENSITIVE_UPSTREAM_AUTH_HEADERS = ["authorization", "x-api-key"];

type NodeMcpProxyTarget = {
  upstreamUrl: string;
  upstreamToken: string;
  upstreamAuthHeader?: { name: string; value: string };
  /** mcp_oauth credentials: lets the proxy renew expired access tokens. */
  refresh?: NodeMcpProxyRefresh;
  /** Opt-in (`forward_session_context: true`) X-OMA-Session-Id /
   *  X-OMA-Agent-Id / X-OMA-Tenant-Id for the upstream request. */
  sessionContextHeaders?: Record<string, string>;
};

const nodeMcpBinding = {
  async fetch(request: Request): Promise<Response> {
    const tenantId = request.headers.get("x-oma-tenant");
    const sessionId = request.headers.get("x-oma-session");
    const serverName = request.headers.get("x-oma-mcp-server");
    if (!tenantId || !sessionId || !serverName) {
      return Response.json(
        { error: "missing x-oma-tenant / x-oma-session / x-oma-mcp-server header" },
        { status: 400 },
      );
    }

    const target = await resolveNodeMcpProxyTarget(tenantId, sessionId, serverName);
    if (!target) return Response.json({ error: "forbidden" }, { status: 403 });

    const inboundHeaders = new Headers(request.headers);
    inboundHeaders.delete("x-oma-tenant");
    inboundHeaders.delete("x-oma-session");
    inboundHeaders.delete("x-oma-mcp-server");
    const body = ["GET", "HEAD"].includes(request.method)
      ? null
      : await request.arrayBuffer();
    // Renews expired mcp_oauth tokens (pre-emptively / on 401) — before this
    // the Node proxy never refreshed, so one-hour tokens (Sentry) died
    // mid-day and every call 401'd until the user reconnected.
    return forwardNodeMcpRequestWithRefresh(
      target,
      undefined,
      request.method,
      inboundHeaders,
      body,
    );
  },
};

async function resolveNodeMcpProxyTarget(
  tenantId: string,
  sessionId: string,
  serverName: string,
): Promise<NodeMcpProxyTarget | null> {
  const session = await sessionsService.get({ tenantId, sessionId }).catch(() => null);
  if (!session || session.archived_at) return null;

  const agent = session.agent_snapshot as AgentConfig | null | undefined;
  const server = (agent?.mcp_servers ?? []).find((s) => s.name === serverName);
  if (!server?.url) return null;

  // Opt-in session identity for the upstream (empty unless the declared
  // server set forward_session_context: true). Taken from the session row,
  // never from the caller.
  const contextHeaders = mcpSessionContextHeaders(server, {
    sessionId,
    agentId: agent?.id || session.agent_id,
    tenantId,
  });
  const target = await resolveNodeMcpCredentialTarget(tenantId, session, agent, {
    url: server.url,
    authorization_token: server.authorization_token,
  });
  if (!target) return null;
  return Object.keys(contextHeaders).length > 0
    ? { ...target, sessionContextHeaders: contextHeaders }
    : target;
}

/** The upstream URL + auth for a declared server: inline token, else the
 *  first usable vault credential (see orderMatchingCredentials). */
async function resolveNodeMcpCredentialTarget(
  tenantId: string,
  session: { vault_ids?: string[] | null },
  agent: AgentConfig | null | undefined,
  server: { url: string; authorization_token?: string },
): Promise<NodeMcpProxyTarget | null> {
  if (server.authorization_token) {
    return { upstreamUrl: server.url, upstreamToken: server.authorization_token };
  }

  const vaultIds = session.vault_ids ?? [];
  if (vaultIds.length === 0) return null;

  const listed = await credentialService
    .listByVaults({ tenantId, vaultIds })
    .catch(() => []);
  // First usable match wins below: the vault this agent is bound to for
  // this server (Switch account, the saved-login line) comes first, and an
  // exact-URL credential beats a cosmetic look-alike (orderMatchingCredentials).
  const bound = boundVaultId(agent?.metadata, server.url);
  const composioCandidates: Array<NodeMcpProxyTarget & { previousUrls?: string[] }> = [];
  for (const { vault_id: vaultId, credential } of orderMatchingCredentials(listed, server.url, bound)) {
    const auth = (credential as unknown as CredentialConfig).auth as
      | {
          type?: string;
          mcp_server_url?: string;
          bearer_token?: string;
          token?: string;
          access_token?: string;
          api_key?: string;
          api_key_env?: string;
          refresh_token?: string;
          token_endpoint?: string;
          client_id?: string;
          client_secret?: string;
          expires_at?: string;
          composio_previous_mcp_server_urls?: string[];
        }
      | undefined;
    if (!auth) continue;

    if (auth.type === "composio_mcp") {
      const upstreamUrl = auth.mcp_server_url || server.url;
      const apiKey = resolveNodeComposioApiKey(auth, upstreamUrl);
      if (!apiKey) continue;
      composioCandidates.push({
        upstreamUrl,
        upstreamToken: apiKey,
        upstreamAuthHeader: { name: "x-api-key", value: apiKey },
        previousUrls: Array.isArray(auth.composio_previous_mcp_server_urls)
          ? auth.composio_previous_mcp_server_urls
          : undefined,
      });
      continue;
    }

    const token = auth.bearer_token ?? auth.token ?? auth.access_token;
    if (!token) continue;
    const credentialId = (credential as { id: string }).id;
    const refresh: NodeMcpProxyRefresh | undefined =
      auth.type === "mcp_oauth" && auth.refresh_token && auth.token_endpoint
        ? {
            refreshToken: auth.refresh_token,
            tokenEndpoint: auth.token_endpoint,
            clientId: auth.client_id,
            clientSecret: auth.client_secret,
            expiresAtMs: auth.expires_at ? Date.parse(auth.expires_at) || undefined : undefined,
            persist: async (t) => {
              await credentialService.refreshAuth({
                tenantId,
                vaultId,
                credentialId,
                auth: {
                  access_token: t.access_token,
                  refresh_token: t.refresh_token,
                  expires_at: t.expires_in
                    ? new Date(Date.now() + t.expires_in * 1000).toISOString()
                    : undefined,
                },
              });
            },
          }
        : undefined;
    return { upstreamUrl: server.url, upstreamToken: token, ...(refresh ? { refresh } : {}) };
  }
  // Composio: several routers can match — pickComposioCandidate decides
  // which one serves THIS server (exact URL, then its successor, then the
  // first concrete router; never the sentinel while a concrete one exists).
  const composio = pickComposioCandidate(composioCandidates, server.url);
  if (composio) {
    const { previousUrls: _previousUrls, ...target } = composio;
    return target;
  }
  return null;
}

/** A composio_mcp credential's own raw key, else the platform key — and
 *  that only for a real Composio upstream and the platform key's variable
 *  (composioPlatformKeyEnvFor): `api_key_env` and `mcp_server_url` are
 *  tenant-writable, and this value goes out as `x-api-key`. */
function resolveNodeComposioApiKey(auth: { api_key?: string; api_key_env?: string }, upstreamUrl: string): string | null {
  if (typeof auth.api_key === "string" && auth.api_key.length > 0) return auth.api_key;
  const envName = composioPlatformKeyEnvFor(auth, upstreamUrl);
  if (!envName) return null;
  const value = process.env[envName];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function normalizeMcpUrlForMatch(raw: string): string | null {
  return normalizeMcpServerUrl(raw);
}

async function forwardNodeMcpRequest(
  target: NodeMcpProxyTarget,
  method: string,
  inboundHeaders: Headers,
  body: BodyInit | null,
): Promise<Response> {
  const upstreamHeaders = new Headers(inboundHeaders);
  for (const header of SENSITIVE_UPSTREAM_AUTH_HEADERS) upstreamHeaders.delete(header);
  const authHeader = target.upstreamAuthHeader ?? {
    name: "authorization",
    value: `Bearer ${target.upstreamToken}`,
  };
  upstreamHeaders.set(authHeader.name, authHeader.value);
  upstreamHeaders.delete("host");
  upstreamHeaders.delete("connection");
  upstreamHeaders.delete("content-length");
  upstreamHeaders.delete("x-forwarded-for");
  upstreamHeaders.delete("x-forwarded-proto");
  upstreamHeaders.delete("x-real-ip");

  return fetch(new Request(target.upstreamUrl, {
    method,
    headers: upstreamHeaders,
    body: ["GET", "HEAD"].includes(method) ? undefined : body,
  }));
}

function parseCustomHeaders(raw: string | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const [name, ...rest] = part.split(":");
    if (!name || rest.length === 0) continue;
    out[name.trim()] = rest.join(":").trim();
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

type NodeV1App = Hono<{ Variables: { tenant_id: string; user_id?: string } }>;

function mountNodeEnvironmentRoutes(v1App: NodeV1App): void {
  v1App.post("/environments", async (c) => {
    const tenantId = c.get("tenant_id");
    const body = await c.req.json<{
      name?: string;
      description?: string;
      config?: import("@open-managed-agents/shared").EnvironmentConfig["config"];
      metadata?: Record<string, unknown>;
    }>();
    if (!body.name) return c.json({ error: "name is required" }, 400);
    // Fail at creation, not at the first session, when this engine refuses
    // the sandbox the environment would run on.
    const refusal = isolatedSandboxRefusal(process.env, {
      id: "",
      name: body.name,
      config: body.config ?? { type: "cloud" },
    } as import("@open-managed-agents/shared").EnvironmentConfig);
    if (refusal) return c.json({ error: refusal, code: "sandbox_not_isolated" }, 400);
    const row = await environmentsService.create({
      tenantId,
      name: body.name,
      description: body.description ?? null,
      config: body.config ?? { type: "cloud" },
      metadata: body.metadata ?? null,
      status: "ready",
      sandboxWorkerName: process.env.SANDBOX_PROVIDER ?? "subprocess",
      imageStrategy: null,
    });
    return c.json(toEnvironmentConfig(row), 201);
  });

  v1App.get("/environments", async (c) => {
    const statusRaw = c.req.query("status");
    let status: "active" | "archived" | "any" | undefined;
    if (statusRaw !== undefined) {
      if (statusRaw === "active" || statusRaw === "archived" || statusRaw === "any") {
        status = statusRaw;
      } else {
        return c.json({ error: `Invalid status '${statusRaw}'` }, 400);
      }
    }
    const createdAfter = parseIsoMs(c.req.query("created_after"));
    const createdBefore = parseIsoMs(c.req.query("created_before"));
    if (createdAfter.err) return c.json({ error: createdAfter.err }, 400);
    if (createdBefore.err) return c.json({ error: createdBefore.err }, 400);
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const page = await environmentsService.listPage({
      tenantId: c.get("tenant_id"),
      status,
      cursor: c.req.query("cursor") || undefined,
      q: c.req.query("q") || undefined,
      createdAfter: createdAfter.value,
      createdBefore: createdBefore.value,
      limit,
    });
    return c.json({
      data: page.items.map(toEnvironmentConfig),
      ...(page.nextCursor ? { next_cursor: page.nextCursor } : {}),
      has_more: !!page.nextCursor,
    });
  });

  v1App.get("/environments/:id", async (c) => {
    const row = await environmentsService.get({
      tenantId: c.get("tenant_id"),
      environmentId: c.req.param("id"),
    });
    if (!row) return c.json({ error: "Environment not found" }, 404);
    return c.json(toEnvironmentConfig(row));
  });

  v1App.on(["PUT", "POST"], "/environments/:id", async (c) => {
    const body = await c.req.json<{
      name?: string;
      description?: string;
      config?: import("@open-managed-agents/shared").EnvironmentConfig["config"];
      metadata?: Record<string, unknown>;
    }>();
    try {
      const row = await environmentsService.update({
        tenantId: c.get("tenant_id"),
        environmentId: c.req.param("id"),
        name: body.name,
        description: body.description,
        config: body.config,
        metadata: body.metadata,
      });
      return c.json(toEnvironmentConfig(row));
    } catch (err) {
      if (err instanceof EnvironmentNotFoundError) {
        return c.json({ error: "Environment not found" }, 404);
      }
      throw err;
    }
  });

  v1App.post("/environments/:id/archive", async (c) => {
    try {
      const row = await environmentsService.archive({
        tenantId: c.get("tenant_id"),
        environmentId: c.req.param("id"),
      });
      return c.json(toEnvironmentConfig(row));
    } catch (err) {
      if (err instanceof EnvironmentNotFoundError) {
        return c.json({ error: "Environment not found" }, 404);
      }
      throw err;
    }
  });

  v1App.delete("/environments/:id", async (c) => {
    try {
      await environmentsService.delete({
        tenantId: c.get("tenant_id"),
        environmentId: c.req.param("id"),
      });
      return c.json({ deleted: true });
    } catch (err) {
      if (err instanceof EnvironmentNotFoundError) {
        return c.json({ error: "Environment not found" }, 404);
      }
      throw err;
    }
  });
}

async function validateNodeModel(
  tenantId: string,
  model: string | { id: string; speed?: string },
): Promise<{ valid: boolean; error?: string }> {
  const id = typeof model === "string" ? model : model.id;
  const card = await modelCardService.findByModelId({ tenantId, modelId: id });
  if (card) return { valid: true };
  if (process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY) return { valid: true };
  // G3: with no API key at all, a Claude model the subscription engine
  // offers is still a model this workspace can run (on claude-agent-sdk,
  // directly or as a session override), where the operator enabled the
  // engine for the workspace.
  if (process.env.OMA_ENABLE_CLAUDE_AGENT_SDK === "1" && claudeSdkModels(process.env).includes(id)) {
    const approvals = claudeSdkApprovals(process.env, tenantId);
    if (approvals.all || approvals.agents.length > 0) return { valid: true };
  }
  return {
    valid: false,
    error: `No model card with model_id "${id}". Create a model card first.`,
  };
}

const tenantDefaultsInFlight = new Map<string, Promise<void>>();

async function ensureTenantDefaults(tenantId: string): Promise<void> {
  if (!tenantId || process.env.AUTO_SEED_TENANT_DEFAULTS === "0") return;
  if (tenantDefaultsInFlight.has(tenantId)) {
    await tenantDefaultsInFlight.get(tenantId);
    return;
  }
  const promise = seedTenantDefaults(tenantId).catch((err) => {
    tenantDefaultsInFlight.delete(tenantId);
    logger.warn(
      { err, op: "main-node.tenant_defaults.seed_failed", tenant_id: tenantId },
      "tenant defaults seed failed",
    );
  });
  tenantDefaultsInFlight.set(tenantId, promise);
  await promise;
}

async function seedTenantDefaults(tenantId: string): Promise<void> {
  const activeEnvironments = await environmentsService.listPage({
    tenantId,
    status: "active",
    limit: 1,
  });
  if (activeEnvironments.items.length === 0) {
    const provider = process.env.SANDBOX_PROVIDER ?? "subprocess";
    const providerName = provider === "daytona" ? "Daytona" : provider;
    await environmentsService.create({
      tenantId,
      name: `Default ${providerName} sandbox`,
      description: "Default sandbox environment for cloud agent sessions.",
      status: "ready",
      sandboxWorkerName: provider,
      config: {
        type: "cloud",
        sandbox: {
          provider,
          ...(process.env.SANDBOX_IMAGE ? { image: process.env.SANDBOX_IMAGE } : {}),
          ...(process.env.DAYTONA_WORKDIR ? { workdir: process.env.DAYTONA_WORKDIR } : {}),
          ...(process.env.DAYTONA_EPHEMERAL
            ? { ephemeral: parseBooleanEnv(process.env.DAYTONA_EPHEMERAL, true) }
            : {}),
          ...(process.env.DAYTONA_BOOTSTRAP_TOOLS
            ? { bootstrap_tools: parseBooleanEnv(process.env.DAYTONA_BOOTSTRAP_TOOLS, true) }
            : {}),
          ...(process.env.DAYTONA_BOOTSTRAP_APT_PACKAGES
            ? {
                bootstrap_apt_packages: process.env.DAYTONA_BOOTSTRAP_APT_PACKAGES
                  .split(",")
                  .map((item) => item.trim())
                  .filter(Boolean),
              }
            : {}),
          ...(process.env.DAYTONA_MAX_FILE_BYTES
            ? { max_file_bytes: parsePositiveIntEnv(process.env.DAYTONA_MAX_FILE_BYTES) }
            : {}),
        },
        networking: {
          type: "unrestricted",
          allow_mcp_servers: true,
          allow_package_managers: true,
        },
        resources: {
          outputs: true,
        },
      },
      metadata: {
        bootstrap_default: true,
        sandbox_provider: provider,
      },
      imageStrategy: null,
    });
  }

  const activeVaults = await vaultService.list({ tenantId, includeArchived: false });
  if (!activeVaults.some((vault) => vault.name === "Connected Apps")) {
    await vaultService.create({ tenantId, name: "Connected Apps" });
  }
}

function parseBooleanEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

function mountNodeSandboxConfigRoutes(v1App: NodeV1App): void {
  v1App.get("/sandbox/config", (c) => {
    const s3Status = getMemoryS3Status();
    return c.json({
      provider: process.env.SANDBOX_PROVIDER ?? "subprocess",
      /** OMA_REQUIRE_ISOLATED_SANDBOX: subprocess environments are refused. */
      isolation_required: requireIsolatedSandbox,
      image: process.env.SANDBOX_IMAGE ?? null,
      daytona_api_url_configured: !!process.env.DAYTONA_API_URL,
      daytona_api_key_configured: !!process.env.DAYTONA_API_KEY,
      memory_s3_configured: s3Status.configured,
      memory_s3_missing: s3Status.missing,
      memory_s3_endpoint_host: s3Status.endpointHost,
      memory_s3_bucket: s3Status.bucket,
      memory_s3_region: s3Status.region,
      session_outputs_backend: sessionOutputsBackend.kind,
      session_outputs_backend_description: sessionOutputsBackend.description,
    });
  });

  v1App.post("/sandbox/storage-check", async (c) => {
    const provider = process.env.SANDBOX_PROVIDER ?? "subprocess";
    const checkedAt = new Date().toISOString();

    if (!s3MemoryConfig) {
      const s3Status = getMemoryS3Status();
      return c.json({
        ok: false,
        configured: false,
        provider,
        checked_at: checkedAt,
        endpoint_host: s3Status.endpointHost,
        bucket: s3Status.bucket,
        region: s3Status.region,
        missing: s3Status.missing,
        checks: {
          s3_write_read_delete: {
            ok: false,
            error: s3Status.missing.length
              ? `Missing ${s3Status.missing.join(", ")}.`
              : "S3 memory config is incomplete.",
          },
        },
      });
    }

    const startedAt = Date.now();
    const key = `_oma_healthchecks/${process.pid}-${Date.now()}-${nanoid(8)}.txt`;
    const body = JSON.stringify({
      checked_at: checkedAt,
      provider,
      bucket: s3MemoryConfig.bucket,
    });

    try {
      const put = await memoryBlobs.put(key, body, {
        actorMetadata: {
          actor_type: "system",
          actor_id: "sandbox-storage-check",
        },
      });
      if (!put) {
        throw new Error("S3 put returned no metadata");
      }
      const read = await memoryBlobs.getText(key);
      if (!read) {
        throw new Error("S3 read returned no object after successful write");
      }
      if (read.text !== body) {
        throw new Error("S3 readback did not match the probe payload");
      }
      await memoryBlobs.delete(key);
      return c.json({
        ok: true,
        configured: true,
        provider,
        checked_at: checkedAt,
        endpoint_host: safeUrlHost(s3MemoryConfig.endpoint),
        bucket: s3MemoryConfig.bucket,
        region: s3MemoryConfig.region,
        key,
        checks: {
          s3_write_read_delete: {
            ok: true,
            duration_ms: Date.now() - startedAt,
            bytes: put.size,
          },
        },
      });
    } catch (err) {
      await memoryBlobs.delete(key).catch(() => {});
      return c.json({
        ok: false,
        configured: true,
        provider,
        checked_at: checkedAt,
        endpoint_host: safeUrlHost(s3MemoryConfig.endpoint),
        bucket: s3MemoryConfig.bucket,
        region: s3MemoryConfig.region,
        key,
        checks: {
          s3_write_read_delete: {
            ok: false,
            duration_ms: Date.now() - startedAt,
            error: errorMessage(err),
          },
        },
      });
    }
  });
}

function getMemoryS3Status(): {
  configured: boolean;
  missing: string[];
  endpointHost: string | null;
  bucket: string | null;
  region: string | null;
} {
  const required = [
    "MEMORY_S3_ENDPOINT",
    "MEMORY_S3_BUCKET",
    "MEMORY_S3_ACCESS_KEY",
    "MEMORY_S3_SECRET_KEY",
  ] as const;
  const missing = required.filter((key) => !process.env[key]);
  const endpoint = process.env.MEMORY_S3_ENDPOINT ?? null;
  return {
    configured: missing.length === 0,
    missing,
    endpointHost: endpoint ? safeUrlHost(endpoint) : null,
    bucket: process.env.MEMORY_S3_BUCKET ?? null,
    region: process.env.MEMORY_S3_REGION ?? null,
  };
}

function safeUrlHost(value: string): string {
  try {
    return new URL(value).host;
  } catch {
    return value;
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function mountNodeStatsRoutes(v1App: NodeV1App): void {
  v1App.get("/stats", async (c) => {
    const tenantId = c.get("tenant_id");
    const [
      agents,
      sessions,
      environments,
      vaults,
      modelCards,
      apiKeys,
    ] = await Promise.all([
      agentsService.count({ tenantId }),
      sessionsService.count({ tenantId }),
      environmentsService.count({ tenantId }),
      vaultService.count({ tenantId }),
      modelCardService.list({ tenantId }),
      apiKeyStorage.listByTenant(tenantId),
    ]);

    return c.json({
      agents,
      sessions,
      environments,
      vaults,
      skills: (await skillStore.list(tenantId)).length,
      model_cards: modelCards.filter((card) => !card.archived_at).length,
      api_keys: apiKeys.length,
    });
  });
}

function mountNodeModelCardRoutes(v1App: NodeV1App): void {
  v1App.post("/model_cards", async (c) => {
    const tenantId = c.get("tenant_id");
    const body = await c.req.json<{
      model_id?: string;
      model?: string;
      provider?: string;
      api_key?: string;
      base_url?: string;
      custom_headers?: Record<string, string>;
      is_default?: boolean;
    }>();
    if (!body.model_id || !body.provider || !body.api_key) {
      return c.json({ error: "model_id, provider, and api_key are required" }, 400);
    }
    if (!MODEL_CARD_PROVIDERS.includes(body.provider as (typeof MODEL_CARD_PROVIDERS)[number])) {
      return c.json({ error: `Invalid provider '${body.provider}'` }, 400);
    }
    try {
      const card = await modelCardService.create({
        tenantId,
        modelId: body.model_id,
        provider: body.provider,
        model: body.model || body.model_id,
        apiKey: body.api_key,
        baseUrl: body.base_url ?? null,
        customHeaders: body.custom_headers ?? null,
        makeDefault: !!body.is_default,
      });
      // CF parity: the console reads `probe` off the create response and
      // toasts "key verified" / "key didn't work: <upstream>". Without it a
      // bad key saves silently and surfaces only as a dead first turn.
      const probe = await probeModelCard({
        provider: body.provider,
        model: body.model || body.model_id,
        apiKey: body.api_key,
        baseUrl: body.base_url ?? null,
        customHeaders: body.custom_headers ?? null,
      });
      return c.json({ ...toModelCardApiShape(card), probe }, 201);
    } catch (err) {
      if (err instanceof ModelCardDuplicateModelIdError) {
        return c.json({ error: err.message }, 409);
      }
      throw err;
    }
  });

  v1App.get("/model_cards", async (c) => {
    const providerRaw = c.req.query("provider");
    if (
      providerRaw !== undefined &&
      !MODEL_CARD_PROVIDERS.includes(providerRaw as (typeof MODEL_CARD_PROVIDERS)[number])
    ) {
      return c.json({ error: `Invalid provider '${providerRaw}'` }, 400);
    }
    const createdAfter = parseIsoMs(c.req.query("created_after"));
    const createdBefore = parseIsoMs(c.req.query("created_before"));
    if (createdAfter.err) return c.json({ error: createdAfter.err }, 400);
    if (createdBefore.err) return c.json({ error: createdBefore.err }, 400);
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const page = await modelCardService.listPage({
      tenantId: c.get("tenant_id"),
      limit,
      cursor: c.req.query("cursor") || c.req.query("page") || undefined,
      q: c.req.query("q") || undefined,
      provider: providerRaw,
      createdAfter: createdAfter.value,
      createdBefore: createdBefore.value,
    });
    const data = page.items
      .filter((card) => card.archived_at === null)
      .map(toModelCardApiShape);
    return page.nextCursor
      ? c.json({ data, next_page: page.nextCursor, next_cursor: page.nextCursor })
      : c.json({ data });
  });

  v1App.get("/model_cards/:id/key", async (c) => {
    const apiKey = await modelCardService.getApiKey({
      tenantId: c.get("tenant_id"),
      cardId: c.req.param("id"),
    });
    if (apiKey === null) return c.json({ error: "Key not found" }, 404);
    return c.json({ api_key: apiKey });
  });

  v1App.get("/model_cards/:id", async (c) => {
    const card = await modelCardService.get({
      tenantId: c.get("tenant_id"),
      cardId: c.req.param("id"),
    });
    if (!card) return c.json({ error: "Model card not found" }, 404);
    return c.json(toModelCardApiShape(card));
  });

  v1App.post("/model_cards/:id", async (c) => {
    const body = await c.req.json<{
      model_id?: string;
      model?: string;
      provider?: string;
      api_key?: string;
      base_url?: string | null;
      custom_headers?: Record<string, string> | null;
      is_default?: boolean;
    }>();
    try {
      const updated = await modelCardService.update({
        tenantId: c.get("tenant_id"),
        cardId: c.req.param("id"),
        modelId: body.model_id,
        model: body.model,
        provider: body.provider,
        apiKey: body.api_key,
        baseUrl: body.base_url === undefined ? undefined : (body.base_url || null),
        customHeaders: body.custom_headers === undefined ? undefined : (body.custom_headers || null),
        isDefault: body.is_default,
      });
      return c.json(toModelCardApiShape(updated));
    } catch (err) {
      if (err instanceof ModelCardNotFoundError) {
        return c.json({ error: "Model card not found" }, 404);
      }
      if (err instanceof ModelCardDuplicateModelIdError) {
        return c.json({ error: err.message }, 409);
      }
      throw err;
    }
  });

  v1App.delete("/model_cards/:id", async (c) => {
    try {
      await modelCardService.delete({
        tenantId: c.get("tenant_id"),
        cardId: c.req.param("id"),
      });
      return c.json({ type: "model_card_deleted", id: c.req.param("id") });
    } catch (err) {
      if (err instanceof ModelCardNotFoundError) {
        return c.json({ error: "Model card not found" }, 404);
      }
      throw err;
    }
  });
}

function mountNodeModelsRoutes(v1App: NodeV1App): void {
  v1App.post("/models/list", async (c) => {
    const body = await c.req.json<{ provider?: string; api_key?: string }>();
    if (!body.api_key) return c.json({ error: "api_key is required" }, 400);
    try {
      return c.json({ data: await fetchProviderModels(body.provider || "ant", body.api_key) });
    } catch (err) {
      return c.json({ error: `Failed to fetch models: ${(err as Error).message}` }, 502);
    }
  });
}

function parseIsoMs(raw: string | undefined): { value?: number; err?: string } {
  if (!raw) return {};
  const ms = Date.parse(raw);
  return Number.isNaN(ms)
    ? { err: `Invalid timestamp '${raw}'` }
    : { value: ms };
}

async function fetchProviderModels(
  provider: string,
  apiKey: string,
): Promise<Array<{ id: string; name: string }>> {
  if (provider === "oai") {
    const res = await fetch("https://api.openai.com/v1/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!res.ok) throw new Error(`OpenAI API ${res.status}`);
    const data = (await res.json()) as { data?: Array<{ id: string }> };
    const chatPrefixes = ["gpt-", "o1", "o3", "o4", "chatgpt-"];
    return sortProviderModels(
      (data.data ?? [])
      .filter((m) => chatPrefixes.some((p) => m.id.startsWith(p)))
        .map((m) => ({ id: m.id, name: m.id })),
      [DEFAULT_OPENAI_MODEL, "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano"],
    );
  }
  const res = await fetch("https://api.anthropic.com/v1/models?limit=100", {
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
  });
  if (!res.ok) throw new Error(`Anthropic API ${res.status}`);
  const data = (await res.json()) as {
    data?: Array<{ id: string; display_name?: string }>;
  };
  return sortProviderModels(
    (data.data ?? []).map((m) => ({ id: m.id, name: m.display_name || m.id })),
    [ANTHROPIC_OPUS_MODEL, DEFAULT_ANTHROPIC_MODEL, LEGACY_ANTHROPIC_OPUS_MODEL, LEGACY_ANTHROPIC_OPUS_46_MODEL],
  );
}

function sortProviderModels<T extends { id: string }>(models: T[], preferred: string[]): T[] {
  const rank = new Map(preferred.map((id, index) => [id, index]));
  return [...models].sort((a, b) => {
    const ar = rank.get(a.id);
    const br = rank.get(b.id);
    if (ar !== undefined || br !== undefined) {
      return (ar ?? Number.MAX_SAFE_INTEGER) - (br ?? Number.MAX_SAFE_INTEGER);
    }
    return a.id.localeCompare(b.id);
  });
}

function modelHandle(model: import("@open-managed-agents/shared").AgentConfig["model"]): string {
  return typeof model === "string" ? model : model.id;
}

function toModelCardApiShape(card: ModelCardRow) {
  return {
    id: card.id,
    model_id: card.model_id,
    model: card.model,
    provider: card.provider,
    api_key_preview: card.api_key_preview,
    base_url: card.base_url ?? undefined,
    custom_headers: card.custom_headers ?? undefined,
    is_default: card.is_default,
    created_at: card.created_at,
    updated_at: card.updated_at ?? undefined,
    archived_at: card.archived_at,
  };
}

type NodeModelCredentials = {
  model: string;
  apiKey: string;
  baseURL?: string;
  apiCompat: ApiCompat;
  customHeaders?: Record<string, string>;
};

function providerToCompat(provider: string): ApiCompat {
  return provider === "oai" || provider === "oai-compatible"
    ? provider
    : provider === "ant-compatible"
      ? "ant-compatible"
      : "ant";
}

async function resolveNodeModelCredentials(
  agent: import("@open-managed-agents/shared").AgentConfig,
  tenantId: string,
): Promise<NodeModelCredentials> {
  const handle = modelHandle(agent.model);
  // tenantId MUST come from the session context, never from the agent
  // object: session agent_snapshots are persisted with tenant_id stripped
  // (sessions route), so `agent.tenant_id ?? "default"` silently searched
  // the wrong tenant at turn time and no real tenant's model card was
  // ever found — the production "No model card with model_id …" bug.
  const card = await modelCardService.findByModelId({ tenantId, modelId: handle });
  if (card) {
    const apiKey = await modelCardService.getApiKey({ tenantId, cardId: card.id });
    if (!apiKey) {
      throw new Error(`Model card "${card.model_id}" has no decryptable API key`);
    }
    return {
      model: card.model,
      apiKey,
      // Cards persist '' for "no base url" — coerce to undefined so the
      // provider default (with /v1) applies instead of an empty string.
      baseURL: card.base_url || undefined,
      apiCompat: providerToCompat(card.provider),
      customHeaders: card.custom_headers ?? undefined,
    };
  }

  const looksOpenAI = /^(gpt-|o\d|chatgpt-)/i.test(handle);
  if (!looksOpenAI && process.env.ANTHROPIC_API_KEY) {
    return {
      model: handle,
      apiKey: process.env.ANTHROPIC_API_KEY,
      baseURL: process.env.ANTHROPIC_BASE_URL,
      apiCompat: "ant",
      customHeaders: parseCustomHeaders(process.env.ANTHROPIC_CUSTOM_HEADERS),
    };
  }
  if (process.env.OPENAI_API_KEY) {
    return {
      model: handle,
      apiKey: process.env.OPENAI_API_KEY,
      baseURL: process.env.OPENAI_BASE_URL,
      apiCompat: "oai",
      customHeaders: parseCustomHeaders(process.env.OPENAI_CUSTOM_HEADERS),
    };
  }
  if (process.env.ANTHROPIC_API_KEY) {
    return {
      model: handle,
      apiKey: process.env.ANTHROPIC_API_KEY,
      baseURL: process.env.ANTHROPIC_BASE_URL,
      apiCompat: "ant",
      customHeaders: parseCustomHeaders(process.env.ANTHROPIC_CUSTOM_HEADERS),
    };
  }
  throw new Error(
    `No model card with model_id "${handle}" and no ANTHROPIC_API_KEY or OPENAI_API_KEY fallback is configured`,
  );
}

async function seedEnvModelCard(): Promise<void> {
  const tenantId = "default";
  const hasDefault = await modelCardService.getDefault({ tenantId });
  const candidates: Array<{
    modelId: string;
    provider: "ant" | "oai";
    apiKey: string;
  }> = [];
  if (process.env.ANTHROPIC_API_KEY) {
    const anthropicModels = unique([
      process.env.ANTHROPIC_MODEL ?? DEFAULT_ANTHROPIC_MODEL,
      ANTHROPIC_OPUS_MODEL,
      LEGACY_ANTHROPIC_OPUS_MODEL,
      LEGACY_ANTHROPIC_OPUS_46_MODEL,
      DEFAULT_ANTHROPIC_MODEL,
    ]);
    for (const modelId of anthropicModels) {
      candidates.push({
        modelId,
        provider: "ant",
        apiKey: process.env.ANTHROPIC_API_KEY,
      });
    }
  }
  if (process.env.OPENAI_API_KEY) {
    candidates.push({
      modelId: process.env.OPENAI_MODEL ?? DEFAULT_OPENAI_MODEL,
      provider: "oai",
      apiKey: process.env.OPENAI_API_KEY,
    });
  }

  const preferredAnthropicDefault =
    process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY
      ? process.env.ANTHROPIC_MODEL ?? DEFAULT_ANTHROPIC_MODEL
      : null;
  let defaultAssigned = !!hasDefault;
  for (const candidate of candidates) {
    const promoteOverLegacyOpenAI =
      candidate.provider === "oai" &&
      !process.env.OPENAI_MODEL &&
      hasDefault?.provider === "oai" &&
      hasDefault.model_id === LEGACY_OPENAI_MODEL &&
      candidate.modelId !== LEGACY_OPENAI_MODEL;
    const promoteAnthropicWhenOnlyAnthropicEnv =
      candidate.provider === "ant" &&
      candidate.modelId === preferredAnthropicDefault &&
      hasDefault?.provider === "oai";
    const makeDefault =
      !defaultAssigned || promoteOverLegacyOpenAI || promoteAnthropicWhenOnlyAnthropicEnv;
    const existing = await modelCardService.findByModelId({
      tenantId,
      modelId: candidate.modelId,
    });
    if (existing) {
      if (makeDefault && !existing.is_default) {
        await modelCardService.setDefault({ tenantId, cardId: existing.id });
        defaultAssigned = true;
      }
      continue;
    }
    await modelCardService.create({
      tenantId,
      modelId: candidate.modelId,
      provider: candidate.provider,
      model: candidate.modelId,
      apiKey: candidate.apiKey,
      makeDefault,
    });
    defaultAssigned = true;
  }
  await removeLegacyOpenAIEnvCard(tenantId);
}

async function removeLegacyOpenAIEnvCard(tenantId: string): Promise<void> {
  if (!process.env.OPENAI_API_KEY || process.env.OPENAI_MODEL === LEGACY_OPENAI_MODEL) return;
  const legacy = await modelCardService.findByModelId({
    tenantId,
    modelId: LEGACY_OPENAI_MODEL,
  });
  if (!legacy || legacy.is_default) return;

  const apiKey = await modelCardService.getApiKey({ tenantId, cardId: legacy.id });
  if (apiKey !== process.env.OPENAI_API_KEY) return;
  await modelCardService.delete({ tenantId, cardId: legacy.id });
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values.filter(Boolean)));
}

function randomFallback(): string {
  // Pre-bootstrap fallback — logger is built before BetterAuth in the
  // current ordering, so this can use the structured logger.
  logger.warn(
    { op: "main-node.auth_secret_missing" },
    "BETTER_AUTH_SECRET not set — generating per-process random secret. Sessions will not survive restart.",
  );
  return Array.from(crypto.getRandomValues(new Uint8Array(32)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * In-process forwarder for the package's `installProxy` deps. Each subpath
 * (e.g. "linear/publications/start-a1") routes to bridge.startInstallation.
 * Mirrors apps/main/src/routes/integrations.ts but skips the
 * INTEGRATIONS.fetch hop.
 *
 * Linear's publication-first endpoints use distinct subpath shapes:
 *   - POST  linear/publications                       → mode='create-publication'
 *   - PATCH linear/publications/<id>/credentials      → mode='submit-credentials-pub'
 * Slack/GitHub continue using the legacy /start-a1, /credentials,
 * /handoff-link variants until they ship their own publication-first
 * refactors.
 */
function bridgeAsInstallProxy(bridge: NodeInstallBridge): InstallProxyForwarder {
  return {
    async forward({ subpath, body, method }) {
      // Linear publication-first endpoints first — they share a subpath
      // prefix with the legacy ones so order matters.
      const newPub = /^linear\/publications$/.exec(subpath);
      if (newPub && method === "POST") {
        const result = await bridge.startInstallation!({
          provider: "linear",
          mode: "create-publication",
          body: (body ?? {}) as Record<string, unknown>,
        });
        return new Response(JSON.stringify(result.body), {
          status: result.status,
          headers: { "content-type": "application/json" },
        });
      }
      const newCreds = /^linear\/publications\/([^/]+)\/credentials$/.exec(subpath);
      if (newCreds && (method === "PATCH" || method === "POST")) {
        const result = await bridge.startInstallation!({
          provider: "linear",
          mode: "submit-credentials-pub",
          body: { ...(body ?? {}), publicationId: newCreds[1] } as Record<string, unknown>,
        });
        return new Response(JSON.stringify(result.body), {
          status: result.status,
          headers: { "content-type": "application/json" },
        });
      }

      const m = /^([^/]+)\/publications\/(start-a1|credentials|handoff-link|personal-token)$/.exec(
        subpath,
      );
      if (!m) {
        return new Response(
          JSON.stringify({ error: `unsupported install proxy subpath: ${subpath}` }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      const [, provider, mode] = m;
      const result = await bridge.startInstallation!({
        provider: provider as "linear" | "github" | "slack",
        mode: mode as "start-a1" | "credentials" | "handoff-link" | "personal-token",
        body: (body ?? {}) as Record<string, unknown>,
      });
      return new Response(JSON.stringify(result.body), {
        status: result.status,
        headers: { "content-type": "application/json" },
      });
    },
  };
}

/**
 * Lightweight SqlClient shim around a better-sqlite3 Database. Used only
 * to run the better-auth schema apply against the auth db (separate
 * connection from the main SqlClient). We don't ship a full adapter — only
 * .exec() is needed.
 */
function betterSqliteAsSqlClient(
  db: import("better-sqlite3").Database,
): SqlClient {
  return {
    exec: async (s: string) => {
      db.exec(s);
    },
    prepare: () => {
      throw new Error("not implemented");
    },
    batch: async () => [],
  } as SqlClient;
}
