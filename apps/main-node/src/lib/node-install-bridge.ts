// Node impl of InstallBridge — direct in-process. No service binding.
//
// On Node, the InstallBridge runs inside main-node. It builds providers
// (Linear / GitHub / Slack) on the fly with a runtime-agnostic Container
// whose VaultManager / SessionCreator are wired against the in-process
// services bundle. The same providers from packages/{linear,github,slack}
// — same code path the CF gateway already runs — just with different
// adapters under them.

import { SessionGoneError } from "@open-managed-agents/integrations-core";
import type {
  ContinueInstallArgs,
  ContinueInstallResult,
  InstallBridge,
  InstallFormDetails,
  LinearMcpCredentialLookupArgs,
  LinearMcpCredentialLookupResult,
  RefreshGithubVaultArgs,
  RefreshGithubVaultResult,
  StartInstallationArgs,
  StartInstallationResult,
  Container,
  CreateCapCliInput,
  CreateCredentialInput,
  CreateSessionInput,
  SessionCreator,
  SessionEventInput,
  SessionId,
  VaultManager,
  UserId,
} from "@open-managed-agents/integrations-core";
import {
  ALL_CAPABILITIES as ALL_LINEAR_CAPS,
  DEFAULT_LINEAR_SCOPES,
  LinearProvider,
  type LinearContainer,
} from "@open-managed-agents/linear";
import {
  DEFAULT_GITHUB_CAPABILITIES,
  DEFAULT_GITHUB_MCP_URL,
  GitHubProvider,
  type GitHubContainer,
  mintAppJwt,
  buildInstallationTokenRequest,
  parseInstallationTokenResponse,
} from "@open-managed-agents/github";
import {
  ALL_SLACK_CAPABILITIES,
  DEFAULT_SLACK_BOT_SCOPES,
  DEFAULT_SLACK_USER_SCOPES,
  SlackProvider,
  type SlackContainer,
} from "@open-managed-agents/slack";
import {
  buildNodeRepos,
  WebCryptoAesGcm,
  CryptoIdGenerator,
  SqlSlackInstallationRepo,
  SqlSlackPublicationRepo,
  SqlSlackAppRepo,
  SqlSlackWebhookEventStore,
  SqlSlackSetupLinkRepo,
} from "@open-managed-agents/integrations-adapters-node";
import type { InstallProxyForwarder } from "@open-managed-agents/http-routes";
import type { SqlClient } from "@open-managed-agents/sql-client";
import type { OmaDb } from "@open-managed-agents/db-schema";
import type { VaultService } from "@open-managed-agents/vaults-store";
import type { CredentialService } from "@open-managed-agents/credentials-store";
import type { SessionService } from "@open-managed-agents/sessions-store";
import type { AgentService } from "@open-managed-agents/agents-store";
import {
  injectMcpServersIntoSnapshot,
  type AgentConfig,
  type SessionEvent,
  type UserMessageEvent,
} from "@open-managed-agents/shared";
import { getLogger } from "@open-managed-agents/observability";

const log = getLogger("apps.main-node.install-bridge");

/** Append-event hook into the host's session router so webhook → resume
 *  drives the same path as a human-typed `POST /v1/sessions/:id/events`.
 *  See `apps/main-node/src/index.ts` for the wiring. */
export type AppendUserEventHook = (
  sessionId: string,
  tenantId: string,
  agentId: string,
  event: SessionEvent,
) => Promise<void>;

export interface NodeInstallBridgeOpts {
  sql: SqlClient;
  db: OmaDb;
  platformRootSecret: string;
  gatewayOrigin: string;
  vaults: VaultService;
  credentials: CredentialService;
  sessions: SessionService;
  agents: AgentService;
  /** Look up the OMA tenantId for a userId. main-node uses the membership
   *  table for this; we accept it as a callback so the bridge stays
   *  agnostic to better-auth wiring. With `tenantId`, return it only while
   *  the user is a member of that workspace. */
  resolveTenantId: (userId: string, tenantId?: string) => Promise<string | null>;
  /** Optional: append a webhook-driven event onto a session, new or existing.
   *  When unset the event is only logged (older callers don't depend on it;
   *  main-node wires it). */
  appendUserEvent?: AppendUserEventHook;
  /** Attach the agent's own memory store (per its memory mode) to a session
   *  this bridge creates. Must not throw. */
  attachAgentMemory?: (input: import("./agent-memory-mode.js").AttachAgentMemoryInput) => Promise<void>;
  /** Before the snapshot is pinned: the sessions route's vault steps
   *  (Composio router repair, vault-contributed MCP servers). Should not
   *  throw; a failure leaves the snapshot as is. */
  prepareAgentSnapshot?: <A extends Record<string, unknown>>(tenantId: string, vaultIds: string[], agent: A) => Promise<A>;
}

/** The workspace an integration acts in. Rows written before publications
 *  recorded one fall back to the user's first workspace. */
async function workspaceFor(
  opts: NodeInstallBridgeOpts,
  input: { userId: string; tenantId?: string },
): Promise<string> {
  const resolved = await opts.resolveTenantId(input.userId, input.tenantId || undefined);
  if (resolved) return resolved;
  throw new Error(
    input.tenantId ? "the publisher is no longer a member of this workspace" : "user has no tenant",
  );
}

export class NodeInstallBridge implements InstallBridge {
  constructor(private readonly opts: NodeInstallBridgeOpts) {}

  /** The callback only carries the signed state, and the publisher may have
   *  left the workspace since. Check before the provider hands out a token. */
  private async assertPublisherIsMember(
    provider: "linear" | "github" | "slack",
    state: string,
    containers: ReturnType<NodeInstallBridge["buildContainers"]>,
  ): Promise<void> {
    // A bad state is the provider's to report.
    const { publicationId } = await containers.linear.jwt
      .verify<{ publicationId?: string }>(state)
      .catch(() => ({ publicationId: undefined }));
    const pub = publicationId ? await containers[provider].publications.get(publicationId) : null;
    if (pub) await workspaceFor(this.opts, pub);
  }

  async continueInstall(args: ContinueInstallArgs): Promise<ContinueInstallResult> {
    const containers = this.buildContainers();
    const { jwt } = containers.linear;
    await this.assertPublisherIsMember(args.provider, args.state ?? "", containers);

    if (args.provider === "linear") {
      const provider = new LinearProvider(containers.linear, {
        gatewayOrigin: this.opts.gatewayOrigin,
        scopes: DEFAULT_LINEAR_SCOPES,
        defaultCapabilities: ALL_LINEAR_CAPS,
      });
      const stateRaw = args.state ?? "";
      let stateKind: string | null = null;
      try {
        const payload = await jwt.verify<{ kind?: string }>(stateRaw);
        stateKind = payload.kind ?? null;
      } catch {
        throw new Error("invalid_state");
      }
      if (stateKind === "linear.oauth.reauth") {
        const r = await provider.completeReauthorize({
          publicationId: args.providerInstallationId ?? "",
          code: args.code ?? "",
          state: stateRaw,
          redirectBase: this.opts.gatewayOrigin,
        });
        return { publicationId: r.publicationId, returnUrl: null };
      }
      if (stateKind !== "linear.oauth.publication") {
        throw new Error(`invalid state kind: ${stateKind ?? "(none)"}`);
      }
      const result = await provider.handleOAuthCallback({
        publicationId: args.providerInstallationId ?? "",
        code: args.code ?? "",
        state: stateRaw,
      });
      return { publicationId: result.publicationId, returnUrl: result.returnUrl };
    }

    if (args.provider === "github") {
      const provider = new GitHubProvider(containers.github, {
        gatewayOrigin: this.opts.gatewayOrigin,
        defaultCapabilities: DEFAULT_GITHUB_CAPABILITIES,
        mcpServerUrl: DEFAULT_GITHUB_MCP_URL,
      });
      const stateRaw = args.state ?? "";
      const isManifest = Boolean(args.extra?.manifest);
      const isPublicationFirst = Boolean(args.extra?.publicationFirst);
      const result = await provider.continueInstall({
        publicationId: null,
        payload: isManifest
          ? { kind: "manifest_callback", code: args.code, state: stateRaw }
          : isPublicationFirst
          ? {
              kind: "oauth_callback_pub",
              publicationId: args.providerInstallationId,
              installationId: args.extra?.installationId,
              state: stateRaw,
            }
          : {
              kind: "install_callback",
              appOmaId: args.providerInstallationId,
              installationId: args.extra?.installationId,
              state: stateRaw,
            },
      });
      if (result.kind === "step" && result.step === "install_link") {
        return {
          publicationId: String(
            result.data.publicationId ?? result.data.appOmaId ?? "pending",
          ),
          returnUrl: String(result.data.url),
        };
      }
      if (result.kind !== "complete") throw new Error("unexpected install result");
      const statePayload = await jwt.verify<{ returnUrl: string }>(stateRaw);
      return { publicationId: result.publicationId, returnUrl: statePayload.returnUrl };
    }

    // Slack
    const provider = new SlackProvider(containers.slack, {
      gatewayOrigin: this.opts.gatewayOrigin,
      botScopes: DEFAULT_SLACK_BOT_SCOPES,
      userScopes: DEFAULT_SLACK_USER_SCOPES,
      defaultCapabilities: ALL_SLACK_CAPABILITIES,
    });
    const stateRaw = args.state ?? "";
    const result = await provider.continueInstall({
      publicationId: null,
      payload: {
        kind: "oauth_callback_pub",
        publicationId: args.providerInstallationId,
        code: args.code,
        state: stateRaw,
      },
    });
    if (result.kind !== "complete") throw new Error("unexpected install result");
    const statePayload = await jwt.verify<{ returnUrl: string }>(stateRaw);
    return {
      publicationId: result.publicationId,
      returnUrl: statePayload.returnUrl,
      ...(result.capabilityProbe ? { capabilityProbe: result.capabilityProbe } : {}),
    };
  }

  async refreshGithubVault(
    args: RefreshGithubVaultArgs,
  ): Promise<RefreshGithubVaultResult> {
    const containers = this.buildContainers();
    const container = containers.github;
    const installations = await container.installations.listByUser(args.userId, "github");
    const installation = installations.find((i) => i.vaultId === args.vaultId);
    if (!installation || !installation.appId) throw new Error("no github installation for vault");
    const app = await container.githubApps.get(installation.appId);
    if (!app) throw new Error("app row missing");
    const privateKey = await container.githubApps.getPrivateKey(app.id);
    if (!privateKey) throw new Error("private key missing");
    const appJwt = await mintAppJwt(privateKey, { appId: app.appId });
    const tokReq = buildInstallationTokenRequest(appJwt, installation.workspaceId);
    const tokRes = await container.http.fetch({
      method: "POST",
      url: tokReq.url,
      headers: tokReq.headers,
      body: tokReq.body,
    });
    if (tokRes.status < 200 || tokRes.status >= 300) {
      throw new Error(`github_token_mint_failed: ${tokRes.body.slice(0, 200)}`);
    }
    const fresh = parseInstallationTokenResponse(tokRes.body);
    await container.vaults.rotateBearerToken({
      userId: args.userId,
      tenantId: installation.tenantId,
      vaultId: args.vaultId,
      newBearerToken: fresh.token,
    });
    await container.vaults.rotateCapCliToken({
      userId: args.userId,
      tenantId: installation.tenantId,
      vaultId: args.vaultId,
      cliId: "gh",
      newToken: fresh.token,
    });
    return { token: fresh.token, expiresAt: fresh.expiresAt };
  }

  async lookupLinearCredentialForSession(
    args: LinearMcpCredentialLookupArgs,
  ): Promise<LinearMcpCredentialLookupResult> {
    const containers = this.buildContainers();
    const linear = containers.linear;
    // Read session metadata directly — no internal-secret RPC hop on Node.
    const session = await this.opts.sessions.getById({ sessionId: args.sessionId });
    if (!session) throw new Error(`session lookup not found`);
    const meta = (session.metadata as { linear?: Record<string, unknown> } | undefined)?.linear;
    if (!meta) throw new Error("session not linked to a Linear publication");
    const mcpToken = meta.mcp_token as string | undefined;
    if (!mcpToken || mcpToken !== args.bearerToken) throw new Error("invalid token");
    const publicationId = meta.publicationId as string | undefined;
    if (!publicationId) throw new Error("session not linked to a Linear publication");
    const issueId = (meta.issueId as string | null | undefined) ?? null;

    const pub = await linear.publications.get(publicationId);
    if (!pub) throw new Error("publication not found");
    const accessToken = await linear.installations.getAccessToken(pub.installationId);
    if (!accessToken) throw new Error("App OAuth token not available");

    const provider = new LinearProvider(linear, {
      gatewayOrigin: this.opts.gatewayOrigin,
      scopes: DEFAULT_LINEAR_SCOPES,
      defaultCapabilities: ALL_LINEAR_CAPS,
    });

    return {
      publicationId: pub.id,
      installationId: pub.installationId,
      userId: pub.userId,
      issueId,
      accessToken,
      refreshAccessToken: () => provider.refreshAccessToken(pub.installationId),
    };
  }

  async startInstallation(
    args: StartInstallationArgs,
  ): Promise<StartInstallationResult> {
    // Same publication-create wire shapes as apps/integrations/src/routes/
    // {linear,github,slack}/publications.ts. Status codes (200 / 400 / 500)
    // and JSON envelopes preserved verbatim — Console + CLI talk to either.
    const containers = this.buildContainers();
    const providers = {
      linear: new LinearProvider(containers.linear, {
        gatewayOrigin: this.opts.gatewayOrigin,
        scopes: DEFAULT_LINEAR_SCOPES,
        defaultCapabilities: ALL_LINEAR_CAPS,
      }),
      github: new GitHubProvider(containers.github, {
        gatewayOrigin: this.opts.gatewayOrigin,
        defaultCapabilities: DEFAULT_GITHUB_CAPABILITIES,
        mcpServerUrl: DEFAULT_GITHUB_MCP_URL,
      }),
      slack: new SlackProvider(containers.slack, {
        gatewayOrigin: this.opts.gatewayOrigin,
        botScopes: DEFAULT_SLACK_BOT_SCOPES,
        userScopes: DEFAULT_SLACK_USER_SCOPES,
        defaultCapabilities: ALL_SLACK_CAPABILITIES,
      }),
    } as const;
    const provider = providers[args.provider];
    if (!provider) return jsonResp(400, { error: `unknown provider: ${args.provider}` });
    const body = args.body;

    if (args.mode === "start-a1") {
      if (args.provider === "linear") {
        return jsonResp(410, {
          error: "linear_legacy_install_removed",
          remediation:
            "Linear's install flow is now publication-first. POST /v1/integrations/linear/publications instead.",
        });
      }
      if (!body.userId || !body.agentId || !body.environmentId || !body.personaName || !body.returnUrl) {
        return jsonResp(400, {
          error: "userId, agentId, environmentId, personaName, returnUrl required",
        });
      }
      const result = await provider.startInstall({
        userId: body.userId as string,
        tenantId: body.tenantId as string | undefined,
        agentId: body.agentId as string,
        environmentId: body.environmentId as string,
        mode: "full",
        persona: {
          name: body.personaName as string,
          avatarUrl: (body.personaAvatarUrl as string | null) ?? null,
        },
        returnUrl: body.returnUrl as string,
      });
      if (result.kind !== "step" || result.step !== "credentials_form") {
        return jsonResp(500, { error: "unexpected install result", result });
      }
      return jsonResp(200, result.data);
    }

    if (args.mode === "credentials") {
      if (args.provider === "linear") {
        return jsonResp(410, {
          error: "linear_legacy_install_removed",
          remediation:
            "Linear's install flow is now publication-first. PATCH /v1/integrations/linear/publications/<id>/credentials instead.",
        });
      }
      const required = requiredCredentialsKeys(args.provider);
      for (const key of required) {
        if (!body[key]) return jsonResp(400, credentialsBadInputBody(args.provider, required));
      }
      try {
        const result = await provider.continueInstall({
          publicationId: null,
          // `kind` last: this body comes from a public page, and another
          // kind would skip the form token check.
          payload: { ...body, kind: "submit_credentials" },
        });
        if (result.kind !== "step" || result.step !== "install_link") {
          return jsonResp(500, { error: "unexpected continue result", result });
        }
        return jsonResp(200, result.data);
      } catch (err) {
        return mapInstallErrorToResp(args.provider, "credentials", err);
      }
    }

    if (args.mode === "handoff-link") {
      if (args.provider === "linear") {
        return jsonResp(410, {
          error: "linear_handoff_removed",
          remediation:
            "Linear's handoff page is gone with the publication-first refactor — share the callback URL from POST /v1/integrations/linear/publications directly.",
        });
      }
      if (!body.formToken) return jsonResp(400, { error: "formToken required" });
      try {
        const result = await provider.continueInstall({
          publicationId: null,
          payload: { kind: "handoff_link", formToken: body.formToken as string },
        });
        if (result.kind !== "step" || result.step !== "install_link") {
          return jsonResp(500, { error: "unexpected handoff result", result });
        }
        return jsonResp(200, result.data);
      } catch (err) {
        return mapInstallErrorToResp(args.provider, "handoff", err);
      }
    }

    if (args.mode === "create-publication") {
      if (args.provider !== "linear") {
        return jsonResp(400, { error: "create-publication is linear-only" });
      }
      if (!body.userId || !body.agentId || !body.environmentId || !body.personaName || !body.returnUrl) {
        return jsonResp(400, {
          error: "userId, agentId, environmentId, personaName, returnUrl required",
        });
      }
      try {
        const r = await providers.linear.startPublication({
          userId: body.userId as string,
          tenantId: body.tenantId as string | undefined,
          agentId: body.agentId as string,
          environmentId: body.environmentId as string,
          persona: {
            name: body.personaName as string,
            avatarUrl: (body.personaAvatarUrl as string | null) ?? null,
          },
          returnUrl: body.returnUrl as string,
        });
        return jsonResp(200, publicationShellBody(r));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonResp(400, { error: "create_publication_failed", details: msg });
      }
    }

    // Resume an unfinished install on its existing row. The route has already
    // checked who owns it; the provider checks again.
    if (args.mode === "form-token") {
      if (!body.publicationId || !body.userId) {
        return jsonResp(400, { error: "publicationId, userId required" });
      }
      try {
        if (args.provider === "linear") {
          const r = await providers.linear.resumePublication({
            publicationId: body.publicationId as string,
            userId: body.userId as string,
            returnUrl: (body.returnUrl as string | undefined) ?? "",
          });
          return jsonResp(200, publicationShellBody(r));
        }
        const result = await provider.continueInstall({
          publicationId: null,
          payload: {
            kind: "reissue_form_token",
            publicationId: body.publicationId,
            userId: body.userId,
            returnUrl: body.returnUrl ?? "",
          },
        });
        if (result.kind !== "step" || result.step !== "credentials_form") {
          return jsonResp(500, { error: "unexpected reissue result", result });
        }
        return jsonResp(200, result.data);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonResp(400, { error: "reissue_failed", details: msg });
      }
    }

    if (args.mode === "submit-credentials-pub") {
      if (args.provider !== "linear") {
        return jsonResp(400, { error: "submit-credentials-pub is linear-only" });
      }
      if (
        !body.publicationId ||
        !body.clientId ||
        !body.clientSecret ||
        !body.webhookSecret ||
        !body.returnUrl
      ) {
        return jsonResp(400, {
          error:
            "publicationId, clientId, clientSecret, webhookSecret, returnUrl required",
        });
      }
      try {
        const r = await providers.linear.submitCredentials({
          publicationId: body.publicationId as string,
          clientId: body.clientId as string,
          clientSecret: body.clientSecret as string,
          webhookSecret: body.webhookSecret as string,
          signingSecret: (body.signingSecret as string | null | undefined) ?? null,
          returnUrl: body.returnUrl as string,
        });
        return jsonResp(200, {
          install_url: r.installUrl,
          publication_id: r.publicationId,
          callback_url: r.callbackUrl,
          webhook_url: r.webhookUrl,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonResp(400, { error: "credentials_failed", details: msg });
      }
    }

    if (args.mode === "personal-token") {
      if (args.provider !== "linear") {
        return jsonResp(400, { error: "personal-token install only supported on linear" });
      }
      if (!body.userId || !body.agentId || !body.environmentId || !body.personaName || !body.patToken) {
        return jsonResp(400, {
          error: "userId, agentId, environmentId, personaName, patToken required",
        });
      }
      try {
        const r = await providers.linear.installPersonalToken({
          userId: body.userId as string,
          tenantId: body.tenantId as string | undefined,
          agentId: body.agentId as string,
          environmentId: body.environmentId as string,
          persona: {
            name: body.personaName as string,
            avatarUrl: (body.personaAvatarUrl as string | null) ?? null,
          },
          patToken: body.patToken as string,
        });
        return jsonResp(200, { publicationId: r.publicationId });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return jsonResp(400, { error: "pat_install_failed", details: msg });
      }
    }

    return jsonResp(400, { error: `unknown mode: ${args.mode}` });
  }

  async describeInstallForm(args: {
    provider: "github" | "slack";
    formToken: string;
  }): Promise<InstallFormDetails> {
    const { [args.provider]: provider } = buildNodeProvidersForRequest(this, this.opts.gatewayOrigin);
    const form = await this.buildContainers().linear.jwt.verify<{
      kind?: string;
      publicationId?: string;
      userId?: string;
      returnUrl?: string;
    }>(args.formToken);
    if (form.kind !== `${args.provider}.pub.form`) throw new Error("this link is for another kind of setup");
    // Resuming reads everything off the publication, and refuses an install
    // that has already finished or was cancelled.
    const { data } = (await provider.continueInstall({
      publicationId: null,
      payload: {
        kind: "reissue_form_token",
        publicationId: form.publicationId,
        userId: form.userId,
        returnUrl: form.returnUrl,
      },
    })) as { data: Record<string, unknown> };
    return {
      personaName: String(data.suggestedAppName),
      callbackUrl: String(data.callbackUrl ?? data.setupUrl),
      webhookUrl: String(data.webhookUrl),
      manifestLaunchUrl: (data.manifestLaunchUrl as string | undefined) ?? null,
    };
  }

  async prepareGithubManifest(formToken: string) {
    await this.describeInstallForm({ provider: "github", formToken });
    return buildNodeProvidersForRequest(this, this.opts.gatewayOrigin).github.prepareManifestForm(formToken);
  }

  // ─── Container builders (per-call; cheap) ──────────────────────────

  /** Public so the apps/main-node webhook wiring can hand the same
   *  containers into a fresh provider instance per request. Cheap;
   *  no caching. */
  buildContainers(): {
    linear: LinearContainer;
    github: GitHubContainer;
    slack: SlackContainer;
  } {
    const repos = buildNodeRepos({
      sql: this.opts.sql,
      db: this.opts.db,
      PLATFORM_ROOT_SECRET: this.opts.platformRootSecret,
    });
    const sessions = new InProcessSessionCreator(this.opts);
    const vaults = new InProcessVaultManager(this.opts);

    const baseLinear: LinearContainer = {
      ...repos,
      installations: repos.linearInstallations,
      publications: repos.linearPublications,
      webhookEvents: repos.linearEvents,
      sessions,
      vaults,
    };
    const baseGithub: GitHubContainer = {
      ...repos,
      installations: repos.githubInstallations,
      publications: repos.githubPublications,
      webhookEvents: repos.githubWebhookEvents,
      sessions,
      vaults,
    };
    const slackCrypto = new WebCryptoAesGcm(this.opts.platformRootSecret, "integrations.tokens");
    const slackIds = new CryptoIdGenerator();
    const baseSlack: SlackContainer = {
      ...repos,
      installations: new SqlSlackInstallationRepo(this.opts.db, slackCrypto, slackIds),
      publications: new SqlSlackPublicationRepo(this.opts.db, slackIds, slackCrypto),
      apps: new SqlSlackAppRepo(this.opts.db, slackCrypto, slackIds),
      webhookEvents: new SqlSlackWebhookEventStore(this.opts.db),
      sessionScopes: repos.sessionScopes,
      setupLinks: new SqlSlackSetupLinkRepo(this.opts.db, slackIds),
      sessions,
      vaults,
    };
    return { linear: baseLinear, github: baseGithub, slack: baseSlack };
  }
}

// ─── In-process session/vault managers ────────────────────────────────
//
// These mirror what apps/main/src/routes/internal.ts does — but call the
// in-process services directly instead of going through the HTTP gateway.
// They're intentionally minimal: only the surface area providers actually
// hit during install + webhook dispatch.

class InProcessSessionCreator implements SessionCreator {
  constructor(private readonly opts: NodeInstallBridgeOpts) {}

  async create(input: CreateSessionInput): Promise<{ sessionId: SessionId }> {
    const tenantId = await workspaceFor(this.opts, input);
    const agentRow = await this.opts.agents.get({ tenantId, agentId: input.agentId });
    if (!agentRow) throw new Error("agent not found in tenant");
    // Strip tenant_id like internal.ts does so the snapshot shape matches.
    const agentBase = { ...agentRow, tenant_id: undefined } as unknown as Record<string, unknown>;
    delete agentBase.tenant_id;

    // Provider-supplied prose appended to system. Mirror apps/main internal.ts
    // so per_channel Slack sessions land here with the same frozen protocol
    // text. Idempotent on empty input.
    if (input.additionalSystemPrompt && input.additionalSystemPrompt.trim()) {
      const existing = (agentBase.system as string | undefined) ?? "";
      const sep = existing.length > 0 && !existing.endsWith("\n") ? "\n\n" : "";
      agentBase.system = existing + sep + input.additionalSystemPrompt;
    }

    // The provider's own MCP server (Slack / Linear / GitHub). Without it the
    // session holds the vault but the model sees none of the provider's tools.
    // A server the agent already declares under that name wins.
    const injected = injectMcpServersIntoSnapshot(agentBase as unknown as AgentConfig, input.mcpServers);
    const snapshotBase: Record<string, unknown> = {
      ...injected,
      mcp_servers: injected.mcp_servers?.filter(
        (server, i, all) => all.findIndex((other) => other.name === server.name) === i,
      ),
    };

    // Self-host agents always run on local-runtime. We use a synthetic env
    // snapshot rather than reading from environments-store; main-node
    // accepts any environment_id today (loadEnvironment returns a synthetic
    // local-runtime env). Mirror that here so install-triggered sessions
    // don't 404.
    const envSnapshot = { id: input.environmentId, runtime: "local", sandbox_template: null };
    const meta = Object.keys(input.metadata ?? {}).length === 0 ? undefined : input.metadata;
    const agentSnapshot = this.opts.prepareAgentSnapshot && input.vaultIds.length > 0
      ? await this.opts.prepareAgentSnapshot(tenantId, [...input.vaultIds], snapshotBase).catch(() => snapshotBase)
      : snapshotBase;
    const { session } = await this.opts.sessions.create({
      tenantId,
      agentId: input.agentId,
      environmentId: input.environmentId,
      title: "",
      vaultIds: [...input.vaultIds],
      agentSnapshot: agentSnapshot as never,
      environmentSnapshot: envSnapshot as never,
      metadata: meta as never,
      resources: (input.resources ?? []).map((resource) => {
        const repoUrl = resource.repo_url;
        return {
          type: "github_repository",
          url: repoUrl,
          repo_url: repoUrl,
          mount_path: resource.mount_path ?? "/workspace",
          checkout: resource.checkout,
        };
      }) as never,
    });
    await this.opts.attachAgentMemory?.({
      tenantId,
      sessionId: session.id,
      agentId: input.agentId,
      agentSnapshot: agentRow,
      metadata: meta as Record<string, unknown> | undefined,
      principalId: input.userId,
    });
    // The event that opened the session. If it cannot be stored the session
    // is useless, so take it back and let the provider release its claim.
    try {
      await this.appendEvent(session.id, tenantId, input.agentId, input.initialEvent);
    } catch (err) {
      await this.opts.sessions
        .delete({ tenantId, sessionId: session.id })
        .catch((cleanupErr: unknown) =>
          log.warn(
            { op: "install_bridge.create.cleanup_failed", session_id: session.id, err: String(cleanupErr) },
            "could not remove a session whose first event failed",
          ),
        );
      throw err;
    }
    return { sessionId: session.id as SessionId };
  }

  async resume(_userId: UserId, sessionId: SessionId, event: SessionEventInput): Promise<void> {
    // Resolve session + agent so the harness gets the right (sid, tenantId,
    // agentId) tuple. 404/410 surface to the provider's webhook handler,
    // which logs and returns 200 (webhook contract — never re-deliver).
    const session = await this.opts.sessions.getById({ sessionId });
    if (!session || session.archived_at) throw new SessionGoneError(sessionId);
    if (!session.agent_id) throw new Error(`session_agent_missing: ${sessionId}`);
    const agentRow = await this.opts.agents.get({
      tenantId: session.tenant_id,
      agentId: session.agent_id,
    });
    if (!agentRow) throw new Error(`agent_gone: ${session.agent_id}`);
    await this.appendEvent(sessionId, session.tenant_id, agentRow.id, event);
  }

  private async appendEvent(
    sessionId: string,
    tenantId: string,
    agentId: string,
    event: SessionEventInput,
  ): Promise<void> {
    if (!this.opts.appendUserEvent) {
      // Bridge wired without an append hook (e.g. unit tests).
      log.warn(
        { op: "install_bridge.append.no_hook", session_id: sessionId },
        "integration event received but appendUserEvent hook is not wired",
      );
      return;
    }
    // SessionEventInput from integrations-core is structurally a SessionEvent
    // (type + content). Translation rule: webhook events normalize to a
    // user.message with the provider's pre-formatted markdown body. Provider
    // metadata (publicationId, issueId, etc.) rides under metadata.linear /
    // .github / .slack — same shape CF passes through SessionDO.append.
    const userMsg = {
      ...(event.id ? { id: event.id } : {}),
      type: "user.message",
      content: event.content,
      ...(event.metadata ? { metadata: event.metadata } : {}),
    } as unknown as UserMessageEvent;
    await this.opts.appendUserEvent(sessionId, tenantId, agentId, userMsg);
  }
}

class InProcessVaultManager implements VaultManager {
  constructor(private readonly opts: NodeInstallBridgeOpts) {}

  async createCredentialForUser(
    input: CreateCredentialInput,
  ): Promise<{ vaultId: string; credentialId: string }> {
    const tenantId = await workspaceFor(this.opts, input);
    const vault = await this.opts.vaults.create({ tenantId, name: input.vaultName });
    const cred = await this.opts.credentials.create({
      tenantId,
      vaultId: vault.id,
      displayName: input.displayName,
      auth: {
        type: "static_bearer",
        mcp_server_url: input.mcpServerUrl,
        token: input.bearerToken,
        provider: input.provider,
      },
    });
    return { vaultId: vault.id, credentialId: cred.id };
  }

  async addCapCliCredential(
    input: CreateCapCliInput,
  ): Promise<{ vaultId: string; credentialId: string }> {
    const tenantId = await workspaceFor(this.opts, input);
    let vaultId = input.vaultId;
    if (!vaultId) {
      const v = await this.opts.vaults.create({ tenantId, name: input.vaultName });
      vaultId = v.id;
    }
    const cred = await this.opts.credentials.create({
      tenantId,
      vaultId: vaultId!,
      displayName: input.displayName,
      auth: {
        type: "cap_cli",
        cli_id: input.cliId,
        token: input.token,
        ...(input.expiresAt ? { expires_at: input.expiresAt } : {}),
        ...(input.refreshToken ? { refresh_token: input.refreshToken } : {}),
        ...(input.extras ? { extras: input.extras } : {}),
        provider: input.provider,
      },
    });
    return { vaultId: vaultId!, credentialId: cred.id };
  }

  async rotateBearerToken(input: {
    userId: string;
    tenantId?: string;
    vaultId: string;
    newBearerToken: string;
  }): Promise<boolean> {
    const tenantId = await this.opts.resolveTenantId(input.userId, input.tenantId || undefined);
    if (!tenantId) return false;
    const list = await this.opts.credentials.list({ tenantId, vaultId: input.vaultId });
    const target = list.find((c) => c.auth?.type === "static_bearer");
    if (!target) return false;
    await this.opts.credentials.update({
      tenantId,
      vaultId: input.vaultId,
      credentialId: target.id,
      auth: { token: input.newBearerToken },
    });
    return true;
  }

  async rotateCapCliToken(input: {
    userId: string;
    tenantId?: string;
    vaultId: string;
    cliId: string;
    newToken: string;
  }): Promise<boolean> {
    const tenantId = await this.opts.resolveTenantId(input.userId, input.tenantId || undefined);
    if (!tenantId) return false;
    const list = await this.opts.credentials.list({ tenantId, vaultId: input.vaultId });
    const target = list.find(
      (c) => c.auth?.type === "cap_cli" && c.auth.cli_id === input.cliId,
    );
    if (!target) return false;
    await this.opts.credentials.update({
      tenantId,
      vaultId: input.vaultId,
      credentialId: target.id,
      auth: { token: input.newToken },
    });
    return true;
  }
}

// Build the in-process providers off the bridge's containers. Used by
// apps/main-node to wire the webhook handlers without re-creating a
// duplicate container per request.
export function buildNodeProvidersForRequest(
  bridge: NodeInstallBridge,
  gatewayOrigin: string,
): { linear: LinearProvider; github: GitHubProvider; slack: SlackProvider } {
  const containers = bridge.buildContainers();
  return {
    linear: new LinearProvider(containers.linear, {
      gatewayOrigin,
      scopes: DEFAULT_LINEAR_SCOPES,
      defaultCapabilities: ALL_LINEAR_CAPS,
    }),
    github: new GitHubProvider(containers.github, {
      gatewayOrigin,
      defaultCapabilities: DEFAULT_GITHUB_CAPABILITIES,
      mcpServerUrl: DEFAULT_GITHUB_MCP_URL,
    }),
    slack: new SlackProvider(containers.slack, {
      gatewayOrigin,
      botScopes: DEFAULT_SLACK_BOT_SCOPES,
      userScopes: DEFAULT_SLACK_USER_SCOPES,
      defaultCapabilities: ALL_SLACK_CAPABILITIES,
    }),
  };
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
 * Resuming an unfinished install, any provider:
 *   - POST  <provider>/publications/<id>/form-token    → mode='form-token'
 * Slack/GitHub continue using the legacy /start-a1, /credentials,
 * /handoff-link variants until they ship their own publication-first
 * refactors.
 */
export function bridgeAsInstallProxy(bridge: NodeInstallBridge): InstallProxyForwarder {
  return {
    // Callers leave the method out for a POST (see InstallProxyForwarder).
    async forward({ subpath, body, method = "POST" }) {
      // Linear publication-first endpoints first — they share a subpath
      // prefix with the legacy ones so order matters.
      const newPub = /^linear\/publications$/.exec(subpath);
      if (newPub && method === "POST") {
        const result = await bridge.startInstallation({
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
        const result = await bridge.startInstallation({
          provider: "linear",
          mode: "submit-credentials-pub",
          body: { ...(body ?? {}), publicationId: newCreds[1] } as Record<string, unknown>,
        });
        return new Response(JSON.stringify(result.body), {
          status: result.status,
          headers: { "content-type": "application/json" },
        });
      }

      const formToken = /^(linear|github|slack)\/publications\/([^/]+)\/form-token$/.exec(subpath);
      if (formToken && method === "POST") {
        const result = await bridge.startInstallation({
          provider: formToken[1] as "linear" | "github" | "slack",
          mode: "form-token",
          body: { ...(body ?? {}), publicationId: decodeURIComponent(formToken[2]) } as Record<string, unknown>,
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
      const result = await bridge.startInstallation({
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

// ─── Wire-shape helpers ────────────────────────────────────────────────
//
// Replicate apps/integrations/src/routes/{linear,github,slack}/publications.ts
// JSON envelopes verbatim (must match CF responses).

function jsonResp(status: number, body: Record<string, unknown>): StartInstallationResult {
  return { status, body };
}

function publicationShellBody(r: {
  publicationId: string;
  callbackUrl: string;
  webhookUrl: string;
  suggestedAppName: string;
  suggestedAvatarUrl: string | null;
  returnUrl: string;
}): Record<string, unknown> {
  return {
    publication_id: r.publicationId,
    callback_url: r.callbackUrl,
    webhook_url: r.webhookUrl,
    suggested_app_name: r.suggestedAppName,
    suggested_avatar_url: r.suggestedAvatarUrl,
    return_url: r.returnUrl,
  };
}

function requiredCredentialsKeys(provider: string): string[] {
  if (provider === "linear") return ["formToken", "clientId", "clientSecret", "webhookSecret"];
  if (provider === "github") return ["formToken", "appId", "privateKey", "webhookSecret"];
  if (provider === "slack") return ["formToken", "clientId", "clientSecret", "signingSecret"];
  return ["formToken"];
}

function credentialsBadInputBody(provider: string, required: string[]): Record<string, unknown> {
  const error = `${required.join(", ")} required`;
  if (provider === "linear") {
    return {
      error,
      hint:
        "webhookSecret comes from the Linear App's webhook page (the 'lin_wh_…' value). " +
        "Linear auto-generates it; OMA can't predict it.",
    };
  }
  if (provider === "github") {
    return {
      error,
      hint:
        "From your GitHub App settings page: appId is the numeric ID at the top, " +
        "privateKey is the PEM file you download under 'Private keys', " +
        "webhookSecret is whatever you set in 'Webhook secret'.",
    };
  }
  if (provider === "slack") {
    return {
      error,
      hint:
        "signingSecret comes from the Slack App's Basic Information page " +
        "(Signing Secret field). Slack uses this single value to sign all webhook events.",
    };
  }
  return { error };
}

function mapInstallErrorToResp(
  provider: string,
  flow: "credentials" | "handoff",
  err: unknown,
): StartInstallationResult {
  const msg = err instanceof Error ? err.message : String(err);
  if (/JwtSigner\.verify/i.test(msg)) {
    return jsonResp(400, {
      error: "form_token_invalid",
      details: msg.replace(/.*JwtSigner\.verify:\s*/, ""),
      remediation: `Re-run ${provider} publish to mint a fresh form token (TTL ~30 min).`,
    });
  }
  if (provider === "github" && /appId mismatch/.test(msg)) {
    return jsonResp(400, {
      error: "credentials_mismatch",
      details: msg,
      remediation:
        "The numeric App ID you pasted doesn't match what GitHub sees for that " +
        "private key. Double-check both are from the same App's settings page.",
    });
  }
  return jsonResp(400, {
    error: flow === "handoff" ? "handoff_failed" : "credentials_failed",
    details: msg,
  });
}
