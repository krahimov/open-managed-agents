import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import yaml from "js-yaml";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeftIcon,
  BoxIcon,
  CalendarClockIcon,
  CheckIcon,
  CpuIcon,
  IdCardIcon,
  LayoutGridIcon,
  NetworkIcon,
  PlugIcon,
  PuzzleIcon,
  WrenchIcon,
} from "lucide-react";

import { VaultIcon } from "@/components/icons";
import { toast } from "sonner";

import { ApiError, getActiveTenantId, readApiErrorMessage, useApi } from "../../lib/api";
import { useConfirmEngine } from "../../lib/server-features";
import { getClerkBearerToken } from "../../lib/clerk-auth";
import { useApiQuery } from "../../lib/useApiQuery";
import { isOAuthFlowResult, newOAuthFlowId, subscribeOAuthMessages } from "../../lib/oauth-popup";
import { pickDefaultEnvironmentId } from "../../lib/default-environment";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { buildTriggerRuleBody } from "../../components/agents/TriggerFields";
import { Callout } from "../../components/Callout";
import { memoryForWire, parseMemoryMode } from "../../components/MemoryModeControl";
import { SegmentedControl } from "../../components/SegmentedControl";
import { Steps } from "../../components/Steps";
import { Tip } from "../../components/Tip";
import { SearchInput } from "../../components/Toolbar";
import { FACE_METADATA_KEY, formatFace, parseFace } from "../../lib/agent-face";
import { type AgentTemplate } from "../../lib/agent-templates";
import {
  COMPOSIO_NOT_CONFIGURED_MESSAGE,
  type ComposioIntegrationEntry,
  type ComposioStatusResponse,
} from "../../lib/composio-integrations";
import {
  DEFAULT_REASONING_LEVEL,
  MCP_TOOL_LOADING_MODES,
  isReasoningLevel,
  type McpToolLoading,
  type ModelCard,
} from "@open-managed-agents/api-types";
import type { AgentRecord as Agent } from "../../types/agent";
import { BasicsSection, ModelSection } from "./form/BasicsSections";
import { AppsSection, DelegationSection, McpSection, SkillsSection, ToolsSection } from "./form/CapabilitySections";
import {
  COMPOSIO_MCP_SERVER,
  DEFAULT_MODEL,
  INITIAL_FORM,
  uniqueStrings,
  type CallableEntry,
  type ComposioAuthCompletion,
  type ComposioConnectedAccountItem,
  type ComposioConnectedAccountsResponse,
  type ComposioConnectionState,
  type EnvironmentLite,
  type FormState,
  type FormTab,
  type McpEntry,
  engineLabel,
  isSubscriptionHarness,
  mcpServerProblem,
  reasoningLevelForWire,
  type HarnessValue,
  type RuntimeLite,
  type SandboxConfig,
  type SkillEntry,
  type SkillLite,
  type ToolOverride,
  type VaultCredentialLite,
  type VaultCredentialsResponse,
  type VaultLite,
} from "./form/model";
import { SandboxSection, TriggersSection, VaultsSection, formToTriggerDraft } from "./form/RuntimeSections";
import { TemplateStep } from "./form/TemplateStep";
import { ScrollFade } from "../../components/agents/ScrollFade";

interface AgentFormDialogProps {
  open: boolean;
  onClose: () => void;
  /** Called after the agent is created successfully. Parent uses this
   *  to refresh the list. The dialog handles its own navigation to the
   *  new agent's setup chat. */
  onCreated?: () => void;
  /** Edit mode: the dialog edits this agent instead of creating one. The
   *  form starts from its configuration, there is no template step, and
   *  saving posts a new version to /v1/agents/:id (guarded by `version`,
   *  so a version saved meanwhile, for example by the setup chat, is not
   *  overwritten). When a newer version arrives here, a form with unsaved
   *  changes stays on the one it started from and offers to load it. */
  editAgent?: Agent | null;
  /** Edit mode: called with the saved agent. */
  onSaved?: (agent: Agent) => void;
  /** Edit mode: offers "Setup chat", which leaves the form for the agent's
   *  setup conversation (the parent opens it). */
  onOpenSetup?: () => void;
  /** Data sets the form's pickers pull from. The parent fetches these
   *  on mount (loadAux) and passes them down so the dialog doesn't have
   *  to re-fetch on every open. */
  allAgents: Agent[];
  customSkills: SkillLite[];
  modelCards: ModelCard[];
  runtimes: RuntimeLite[];
}

type NavItem = {
  id: FormTab;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  /** A count of what is configured, or `true` for "set". */
  mark?: number | boolean;
};

/**
 * New-agent dialog. Two steps: choose a starting point (a template or a
 * blank agent), then configure. The configure step is a form with a side
 * navigation of sections, grouped by what they decide:
 *
 *   Agent         Basics · Model and engine
 *   Capabilities  Tools · Skills · Apps · MCP servers · Delegation
 *   Runtime       Sandbox · Vaults
 *   Automation    Triggers
 *
 * The same configuration can be edited as YAML or JSON (the editor switch
 * in the header). This component owns all of the state and the create
 * flow (including the Composio OAuth hand-off); the sections under
 * `./form` render and edit it. The shell is the shared Radix dialog, so
 * focus trapping, Escape, scroll lock and focus restore come from there.
 */
export function AgentFormDialog({
  open,
  onClose,
  onCreated,
  editAgent: latestAgent = null,
  onSaved,
  onOpenSetup,
  allAgents,
  customSkills,
  modelCards,
  runtimes,
}: AgentFormDialogProps) {
  const { api } = useApi();
  const nav = useNavigate();
  const queryClient = useQueryClient();
  /** The agent the form was filled from. It is what a save is guarded by and
   *  compared with, so it only moves on with the form (see below). */
  const [editAgent, setEditAgent] = useState<Agent | null>(latestAgent);
  const isEdit = !!editAgent;

  const [createError, setCreateError] = useState("");
  const confirmEngine = useConfirmEngine();
  /**
   * True when an agent on `harness` can be saved. An engine this server has
   * switched off would make an agent whose first turn fails, so both ways of
   * creating one (the form and the YAML/JSON editor) ask the server first.
   * Says why on the form when it cannot.
   */
  const engineCanRun = async (harness: unknown): Promise<boolean> => {
    if (typeof harness !== "string") return true;
    // An existing agent may have been approved for the engine by name.
    const check = await confirmEngine(harness, editAgent?.id);
    if (check === "on") return true;
    setCreateError(
      check === "off"
        ? `${engineLabel(harness)} is off on this server. Choose another engine under Model and engine.`
        : `Could not confirm that this server runs ${engineLabel(harness)}. Check your connection and try again.`,
    );
    return false;
  };
  const [createStep, setCreateStep] = useState<"template" | "form">("template");
  const [templateSearch, setTemplateSearch] = useState("");
  const [form, setForm] = useState({ ...INITIAL_FORM });
  const [tab, setTab] = useState<FormTab>("basic");
  const [templateName, setTemplateName] = useState("");
  const [creating, setCreating] = useState(false);
  const [createMode, setCreateMode] = useState<"form" | "yaml" | "json">("form");
  const [codeValue, setCodeValue] = useState("");
  /** How often saving was stopped by an MCP server (0: not yet). */
  const [mcpChecks, setMcpChecks] = useState(0);
  const [integrationSearch, setIntegrationSearch] = useState("");
  const [vaults, setVaults] = useState<VaultLite[]>([]);
  const [environments, setEnvironments] = useState<EnvironmentLite[]>([]);
  const [sandboxConfig, setSandboxConfig] = useState<SandboxConfig | null>(null);
  const [composioConnections, setComposioConnections] =
    useState<ComposioConnectionState>({});
  const [connectingIntegration, setConnectingIntegration] = useState<string | null>(null);
  const {
    data: composioStatus,
    isLoading: composioStatusLoading,
    refetch: refetchComposioStatus,
  } = useApiQuery<ComposioStatusResponse>("/v1/composio/status", undefined, {
    enabled: open,
  });
  const composioConfigured = composioStatus?.configured === true;

  const bodyRef = useRef<HTMLDivElement>(null);
  // What the form looked like when the person reached it (a template's
  // prefill, a restored draft or the agent being edited). The automatic
  // prefills (default model key, default environment) are folded into it
  // too, so only the person's own changes count as unsaved work.
  const pristineFormRef = useRef<FormState | null>(null);
  // Set once the person types in the YAML/JSON editor.
  const codeEditedRef = useRef(false);
  // The YAML/JSON as it was written out from the form. While the editor still
  // holds exactly this there is nothing in it to read back.
  const codeFromFormRef = useRef<string | null>(null);
  /** Edit mode: the footer is asking whether to throw the changes away. */
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  /** Create mode: the form came back from a draft left earlier. */
  const [restoredDraft, setRestoredDraft] = useState(false);
  const composioConnectionsRef = useRef<ComposioConnectionState>({});
  const composioAuthWaitersRef = useRef<
    Map<string, Set<(completion: ComposioAuthCompletion) => void>>
  >(new Map());
  /** The app sign-ins this form opened: it hears the ones of other tabs too. */
  const flowsRef = useRef(new Set<string>());
  const composioAuthFailureWaitersRef = useRef<Map<string, Set<(err: Error) => void>>>(
    new Map(),
  );

  const setComposioConnectionsSynced = useCallback(
    (
      updater:
        | ComposioConnectionState
        | ((prev: ComposioConnectionState) => ComposioConnectionState),
    ) => {
      const next =
        typeof updater === "function"
          ? updater(composioConnectionsRef.current)
          : updater;
      composioConnectionsRef.current = next;
      setComposioConnections(next);
    },
    [],
  );

  const markComposioConnected = useCallback(
    (completion: ComposioAuthCompletion) => {
      const toolkit = completion.toolkit ? normalizeToolkitSlug(completion.toolkit) : "";
      setComposioConnectionsSynced((prev) => {
        const next = { ...prev };
        const targetSlugs =
          toolkit && next[toolkit]
            ? [toolkit]
            : Object.keys(next).filter((slug) => next[slug].status === "pending");
        for (const slug of targetSlugs) {
          const current = next[slug];
          next[slug] = {
            ...current,
            connectedAccountId: completion.connectedAccountId || current.connectedAccountId,
            authConfigId: completion.authConfigId || current.authConfigId,
            status: "connected",
          };
        }
        return next;
      });
    },
    [setComposioConnectionsSynced],
  );

  const notifyComposioAuthComplete = useCallback(
    (completion: ComposioAuthCompletion) => {
      const toolkit = completion.toolkit ? normalizeToolkitSlug(completion.toolkit) : "";
      const notify = (slug: string) => {
        const waiters = composioAuthWaitersRef.current.get(slug);
        if (!waiters) return;
        composioAuthWaitersRef.current.delete(slug);
        for (const waiter of waiters) waiter(completion);
      };
      if (toolkit) notify(toolkit);
      else {
        for (const slug of Array.from(composioAuthWaitersRef.current.keys())) notify(slug);
      }
      markComposioConnected(completion);
    },
    [markComposioConnected],
  );

  const notifyComposioAuthFailed = useCallback((toolkit: string | undefined, error: string) => {
    const slug = toolkit ? normalizeToolkitSlug(toolkit) : "";
    const err = new Error(`Provider OAuth failed: ${error}`);
    const notify = (key: string) => {
      const waiters = composioAuthFailureWaitersRef.current.get(key);
      if (!waiters) return;
      composioAuthFailureWaitersRef.current.delete(key);
      for (const waiter of waiters) waiter(err);
    };
    if (slug) notify(slug);
    else {
      for (const key of Array.from(composioAuthFailureWaitersRef.current.keys())) notify(key);
    }
  }, []);

  // Pre-select default model card when entering the form step. (tenant_id,
  // model_id) is UNIQUE in DB, so picking a card uniquely determines the
  // model. Skip if user/paste already set model. Re-runs when modelCards
  // arrives if the dialog opened before the aux fetch.
  useEffect(() => {
    if (createStep !== "form") return;
    if (form.modelCardId || form.model) return;
    if (modelCards.length === 0) return;
    const def = modelCards.find((mc) => mc.is_default) ?? modelCards[0];
    setForm((f) => ({ ...f, modelCardId: def.id, model: def.model_id }));
    const pristine = pristineFormRef.current;
    if (pristine && !pristine.modelCardId && !pristine.model) {
      pristineFormRef.current = { ...pristine, modelCardId: def.id, model: def.model_id };
    }
    // Intentionally not depending on form.* — guards above prevent the
    // re-trigger loop and we only want to hydrate on step entry / cards arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createStep, modelCards.length]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    Promise.all([
      api<{ data: VaultLite[] }>("/v1/vaults?status=active&limit=100").catch(() => ({ data: [] })),
      api<{ data: EnvironmentLite[] }>("/v1/environments?limit=100").catch(() => ({ data: [] })),
      api<SandboxConfig>("/v1/sandbox/config").catch(() => ({
        provider: "subprocess",
      })),
    ]).then(([vaultRes, envRes, sandboxRes]) => {
      if (cancelled) return;
      const activeVaults = (vaultRes.data ?? []).filter((v) => !v.archived_at);
      setVaults(activeVaults);
      setEnvironments(envRes.data ?? []);
      setSandboxConfig(sandboxRes);
      // Never preselect an agent-computer environment: a persistent
      // computer is a deliberate choice on the Sandbox section.
      const defaultEnvironmentId = pickDefaultEnvironmentId(envRes.data ?? []);
      if (editAgent || !defaultEnvironmentId) return;
      setForm((f) => (f.environmentId ? f : { ...f, environmentId: defaultEnvironmentId }));
      const pristine = pristineFormRef.current;
      if (pristine && !pristine.environmentId) {
        pristineFormRef.current = { ...pristine, environmentId: defaultEnvironmentId };
      }
    });
    return () => {
      cancelled = true;
    };
    // The agent being edited is read once per open (below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, open]);

  // Edit mode: start from the agent each time the dialog opens, and mark the
  // apps already backed by a credential in one of its vaults as connected
  // (best effort; saving checks again anyway).
  useEffect(() => {
    if (!open || !editAgent) return;
    const next = configToForm(editAgent as unknown as Record<string, unknown>);
    setForm(next);
    pristineFormRef.current = next;
    codeEditedRef.current = false;
    setConfirmDiscard(false);
    setCreateStep("form");
    setCreateMode("form");
    setTab("basic");
    setCreateError("");
    const vaultId = next.defaultVaultIds[0];
    if (!vaultId || next.composioToolkits.length === 0) return;
    let cancelled = false;
    void (async () => {
      for (const slug of next.composioToolkits) {
        const account = await findConnectedComposioAccount(vaultId, slug).catch(() => null);
        if (cancelled) return;
        if (account) setComposioConnectionsSynced((prev) => ({ ...prev, [slug]: account }));
      }
    })();
    return () => {
      cancelled = true;
    };
    // Prefill again only when another agent or version is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editAgent?.id, editAgent?.version]);

  // Create mode: a half-built agent left with Escape, the close button or
  // Cancel comes back as it was the next time the dialog opens.
  useEffect(() => {
    if (!open || editAgent) return;
    const draft = readAgentDraft();
    if (!draft) return;
    setForm(draft.form);
    pristineFormRef.current = draft.pristine;
    codeEditedRef.current = false;
    setTemplateName(draft.templateName);
    setTab(draft.tab);
    // Text left in the code editor comes back in it, word for word.
    if (draft.code) {
      setCodeValue(draft.code.text);
      codeFromFormRef.current = null;
      codeEditedRef.current = true;
    }
    setCreateMode(draft.code?.mode ?? "form");
    setCreateStep("form");
    setRestoredDraft(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const closeCreate = () => {
    setCreateStep("template");
    setTemplateSearch("");
    setForm({ ...INITIAL_FORM });
    setTab("basic");
    setCreateError("");
    setCreateMode("form");
    setCodeValue("");
    setMcpChecks(0);
    setIntegrationSearch("");
    setComposioConnectionsSynced({});
    composioAuthWaitersRef.current.clear();
    composioAuthFailureWaitersRef.current.clear();
    setConnectingIntegration(null);
    setTemplateName("");
    setCreating(false);
    pristineFormRef.current = null;
    codeEditedRef.current = false;
    setConfirmDiscard(false);
    setRestoredDraft(false);
    onClose();
  };

  const formChanged = () => {
    const pristine = pristineFormRef.current;
    return !!pristine && JSON.stringify(form) !== JSON.stringify(pristine);
  };
  /** Work that would be lost: only the configure step counts (the template
   *  picker has nothing worth keeping). */
  const unsaved = () => createStep === "form" && (codeEditedRef.current || formChanged());

  // The record behind an open form is read again now and then (on focus, after
  // the setup chat saved). It is followed until there is something to lose.
  if (latestAgent !== editAgent && (!open || latestAgent?.id !== editAgent?.id || !unsaved())) {
    setEditAgent(latestAgent);
  }
  const newer = editAgent && latestAgent && latestAgent.version > editAgent.version ? latestAgent : null;

  /** Escape, the close button and Cancel. A new agent with something in it
   *  is kept as a draft and comes back on the next open; changes to an
   *  existing agent are only thrown away once the person says so. */
  const dismiss = () => {
    if (creating) return;
    if (!unsaved()) {
      if (!isEdit && createStep === "form") clearAgentDraft();
      closeCreate();
      return;
    }
    if (isEdit) {
      setConfirmDiscard(true);
      return;
    }
    // Text in the code editor is kept as text: the form cannot show all of a
    // config, and an unfinished one does not parse.
    const code =
      createMode !== "form" && codeValue !== codeFromFormRef.current ? { mode: createMode, text: codeValue } : undefined;
    const saved = writeAgentDraft({ form, pristine: pristineFormRef.current ?? form, templateName, tab, code });
    if (!saved) {
      setConfirmDiscard(true);
      return;
    }
    toast("Your new agent is kept as a draft", { description: "It comes back the next time you open New agent." });
    closeCreate();
  };

  /** Throw the draft away and choose a start again. */
  const startOver = () => {
    clearAgentDraft();
    setRestoredDraft(false);
    setForm({ ...INITIAL_FORM, environmentId: pickDefaultEnvironmentId(environments) });
    pristineFormRef.current = null;
    codeEditedRef.current = false;
    setTemplateName("");
    setCreateMode("form");
    setCodeValue("");
    setMcpChecks(0);
    setCreateError("");
    setTemplateSearch("");
    setCreateStep("template");
  };

  // Each section starts at its top.
  useEffect(() => {
    bodyRef.current?.scrollTo?.({ top: 0 });
    // On a phone the sections are one scrolling row.
    document.getElementById(`agent-form-tab-${tab}`)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [tab, createMode, createStep]);

  useEffect(() => {
    if (!open) return;
    const handleOAuthMessage = (event: MessageEvent | { data: unknown }) => {
      const data = (
        event as {
          data?: {
            type?: string;
            toolkit?: string;
            connected_account_id?: string;
            auth_config_id?: string;
            flow_id?: string;
            error?: string;
          };
        }
      ).data;
      if (data?.type !== "composio_auth_complete" || !isOAuthFlowResult(data, flowsRef.current)) return;
      if ("error" in data && typeof data.error === "string" && data.error) {
        const toolkit = data.toolkit ? normalizeToolkitSlug(data.toolkit) : undefined;
        setConnectingIntegration(null);
        notifyComposioAuthFailed(toolkit, data.error);
        toast.error(`Provider OAuth failed: ${data.error}`);
        return;
      }
      const toolkit = data.toolkit ? normalizeToolkitSlug(data.toolkit) : undefined;
      setConnectingIntegration(null);
      notifyComposioAuthComplete({
        toolkit,
        connectedAccountId:
          typeof data.connected_account_id === "string" ? data.connected_account_id : undefined,
        authConfigId:
          typeof data.auth_config_id === "string" ? data.auth_config_id : undefined,
      });
      toast.success("Provider account connected.");
    };
    return subscribeOAuthMessages(handleOAuthMessage);
  }, [notifyComposioAuthComplete, notifyComposioAuthFailed, open]);

  // Serialize the form's tool-policy state into the AMA-shape
  // `tools` array. Always emits exactly one toolset entry of type
  // `agent_toolset_20260401`; per-tool overrides only land in
  // `configs[]` when they differ from the default.
  const buildToolsField = () => {
    const overrides = Object.entries(form.toolOverrides)
      .filter(([, v]) => v !== "default")
      .map(([name, v]) => {
        if (v === "disabled") return { name, enabled: false };
        if (v === "enabled") return { name, enabled: true };
        return {
          name,
          enabled: true,
          permission_policy: { type: v as "always_allow" | "always_ask" },
        };
      });
    // AMA spec: each entry in mcp_servers gets a corresponding mcp_toolset
    // tool that references it by name. Surface them all as always_allow
    // by default — the user already opted in by adding the server.
    const effectiveMcpServers =
      form.composioToolkits.length > 0 && !form.mcpServers.some((m) => isComposioMcpUrl(m.url))
        ? [COMPOSIO_MCP_SERVER, ...form.mcpServers]
        : form.mcpServers;
    const mcpToolsets = effectiveMcpServers
      .filter((m) => m.name)
      .map((m) => ({
        type: "mcp_toolset" as const,
        mcp_server_name: m.name,
        default_config: { permission_policy: { type: "always_allow" as const } },
      }));
    return [
      {
        type: "agent_toolset_20260401",
        default_config: {
          enabled: form.toolDefaultEnabled,
          permission_policy: { type: form.toolDefaultPermission },
        },
        ...(overrides.length > 0 ? { configs: overrides } : {}),
      },
      ...mcpToolsets,
    ];
  };

  const selectedDefaultVaultIds = () => uniqueStrings(form.defaultVaultIds.map((id) => id.trim()));

  const getVaultForComposio = async (vaultId: string): Promise<VaultLite> => {
    const existing = vaults.find((v) => v.id === vaultId);
    if (existing) return existing;
    const fetched = await api<VaultLite>(`/v1/vaults/${encodeURIComponent(vaultId)}`);
    if (fetched.archived_at) {
      throw new Error(`Selected vault ${vaultId} is archived.`);
    }
    setVaults((prev) => (prev.some((v) => v.id === fetched.id) ? prev : [fetched, ...prev]));
    return fetched;
  };

  const ensureIntegrationVault = async (): Promise<VaultLite> => {
    const selectedVaultId = selectedDefaultVaultIds()[0];
    if (selectedVaultId) return getVaultForComposio(selectedVaultId);
    const preferred = vaults.find((v) => v.name === "Connected Apps") ?? vaults[0];
    if (preferred) return preferred;
    const created = await api<VaultLite>("/v1/vaults", {
      method: "POST",
      body: JSON.stringify({ name: "Connected Apps" }),
    });
    setVaults((prev) => [created, ...prev]);
    return created;
  };

  const findConnectedComposioAccount = async (
    vaultId: string,
    toolkit: string,
    expectedAccountId?: string,
    fallbackAuthConfigId?: string,
  ): Promise<ComposioConnectionState[string] | null> => {
    const slug = normalizeToolkitSlug(toolkit);
    const params = new URLSearchParams({ toolkit: slug, limit: "100" });
    const accounts = await fetchJsonQuiet<ComposioConnectedAccountsResponse>(
      `/v1/vaults/${vaultId}/credentials/composio_accounts?${params.toString()}`,
    );
    const readyAccounts = (accounts.items ?? []).filter(isComposioAccountReady);
    const account =
      (expectedAccountId
        ? readyAccounts.find((item) => item.id === expectedAccountId)
        : undefined) ?? readyAccounts[0];
    if (!account) return null;
    return {
      connectedAccountId: account.id,
      authConfigId: account.auth_config?.id || fallbackAuthConfigId || "",
      status: "connected",
    };
  };

  const waitForComposioConnection = async (opts: {
    vaultId: string;
    toolkit: string;
    connectedAccountId: string;
    authConfigId: string;
    popup?: Window | null;
    timeoutMs?: number;
  }): Promise<ComposioConnectionState[string]> => {
    const slug = normalizeToolkitSlug(opts.toolkit);
    return new Promise((resolve, reject) => {
      let settled = false;
      let pollInFlight = false;
      let pollTimer = 0;
      let closeTimer = 0;
      let timeoutTimer = 0;
      let firstPollTimer = 0;

      const cleanup = () => {
        const waiters = composioAuthWaitersRef.current.get(slug);
        if (waiters) {
          waiters.delete(onComplete);
          if (waiters.size === 0) composioAuthWaitersRef.current.delete(slug);
        }
        const failureWaiters = composioAuthFailureWaitersRef.current.get(slug);
        if (failureWaiters) {
          failureWaiters.delete(onFailure);
          if (failureWaiters.size === 0) composioAuthFailureWaitersRef.current.delete(slug);
        }
        window.clearInterval(pollTimer);
        window.clearInterval(closeTimer);
        window.clearTimeout(timeoutTimer);
        window.clearTimeout(firstPollTimer);
      };

      const finish = (connection: ComposioConnectionState[string]) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(connection);
      };

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onComplete = (completion: ComposioAuthCompletion) => {
        finish({
          connectedAccountId: completion.connectedAccountId || opts.connectedAccountId,
          authConfigId: completion.authConfigId || opts.authConfigId,
          status: "connected",
        });
      };
      const onFailure = (err: Error) => fail(err);

      const waiters = composioAuthWaitersRef.current.get(slug) ?? new Set();
      waiters.add(onComplete);
      composioAuthWaitersRef.current.set(slug, waiters);
      const failureWaiters = composioAuthFailureWaitersRef.current.get(slug) ?? new Set();
      failureWaiters.add(onFailure);
      composioAuthFailureWaitersRef.current.set(slug, failureWaiters);

      const pollOnce = async () => {
        if (settled || pollInFlight) return;
        pollInFlight = true;
        try {
          const account = await findConnectedComposioAccount(
            opts.vaultId,
            slug,
            opts.connectedAccountId,
            opts.authConfigId,
          );
          if (account) finish(account);
        } catch {
          // Keep waiting. The popup callback is the primary signal; polling is
          // a backup for browsers that sever opener messaging.
        } finally {
          pollInFlight = false;
        }
      };

      firstPollTimer = window.setTimeout(() => void pollOnce(), 1200);
      pollTimer = window.setInterval(() => void pollOnce(), 2000);
      closeTimer = window.setInterval(() => {
        if (!opts.popup?.closed) return;
        void pollOnce().finally(() => {
          if (!settled) fail(new Error(`Authentication window closed before ${slug} connected.`));
        });
      }, 1000);
      timeoutTimer = window.setTimeout(() => {
        fail(new Error(`Timed out waiting for ${slug} authentication.`));
      }, opts.timeoutMs ?? 5 * 60 * 1000);
    });
  };

  const startComposioToolkitAuth = async (
    toolkitSlug: string,
    opts: {
      wait?: boolean;
      popup?: Window | null;
      keepCallbackOpen?: boolean;
    } = {},
  ): Promise<ComposioConnectionState[string]> => {
    if (!composioConfigured) {
      throw new Error(COMPOSIO_NOT_CONFIGURED_MESSAGE);
    }
    const slug = normalizeToolkitSlug(toolkitSlug);
    const popup =
      opts.popup ?? window.open("", `composio-${slug}`, "width=600,height=720,popup=yes");
    if (!popup) {
      throw new Error("Allow pop-ups for this site to connect the selected app.");
    }
    setConnectingIntegration(slug);
    setForm((f) => ({
      ...f,
      composioToolkits: f.composioToolkits.includes(slug)
        ? f.composioToolkits
        : [...f.composioToolkits, slug],
    }));
    try {
      const vault = await ensureIntegrationVault();
      const flow = newOAuthFlowId();
      flowsRef.current.add(flow);
      const callbackParams = new URLSearchParams({ toolkit: slug, flow });
      if (opts.keepCallbackOpen) callbackParams.set("keep_open", "1");
      const callbackUrl = `${window.location.origin}/composio/callback?${callbackParams.toString()}`;
      const link = await api<{
        redirect_url: string;
        connected_account_id: string;
        auth_config_id: string;
      }>(`/v1/vaults/${vault.id}/credentials/composio_accounts/link`, {
        method: "POST",
        body: JSON.stringify({ toolkit: slug, callback_url: callbackUrl }),
      });
      const pendingConnection = {
        connectedAccountId: link.connected_account_id,
        authConfigId: link.auth_config_id,
        status: "pending" as const,
        redirectUrl: link.redirect_url,
      };
      setComposioConnectionsSynced((prev) => ({
        ...prev,
        [slug]: pendingConnection,
      }));
      popup.location.href = link.redirect_url;
      if (!opts.wait) {
        return pendingConnection;
      }
      const connected = await waitForComposioConnection({
        vaultId: vault.id,
        toolkit: slug,
        connectedAccountId: link.connected_account_id,
        authConfigId: link.auth_config_id,
        popup,
      });
      setComposioConnectionsSynced((prev) => ({
        ...prev,
        [slug]: connected,
      }));
      return connected;
    } catch (err) {
      if (!opts.popup && !popup.closed) popup.close();
      throw err;
    } finally {
      setConnectingIntegration(null);
    }
  };

  const connectComposioToolkit = async (entry: ComposioIntegrationEntry) => {
    try {
      await startComposioToolkitAuth(entry.slug);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to start provider OAuth");
    }
  };

  const toggleIntegration = (entry: ComposioIntegrationEntry) => {
    const slug = normalizeToolkitSlug(entry.slug);
    setForm((f) => {
      const selected = f.composioToolkits.includes(slug);
      return {
        ...f,
        composioToolkits: selected
          ? f.composioToolkits.filter((s) => s !== slug)
          : [...f.composioToolkits, slug],
      };
    });
  };

  const vaultHasComposioCredential = async (
    vaultId: string,
    selectedToolkits: string[],
  ): Promise<boolean> => {
    const creds = await fetchJsonQuiet<VaultCredentialsResponse>(
      `/v1/vaults/${encodeURIComponent(vaultId)}/credentials`,
    );
    return (creds.data ?? []).some((cred) =>
      composioCredentialCoversToolkits(cred, selectedToolkits),
    );
  };

  const ensureComposioCredentialForAgent = async (): Promise<string[]> => {
    if (form.composioToolkits.length === 0) return form.defaultVaultIds;
    if (!composioConfigured) {
      throw new Error(COMPOSIO_NOT_CONFIGURED_MESSAGE);
    }
    const selectedToolkits = uniqueStrings(form.composioToolkits.map(normalizeToolkitSlug));
    const selectedVaultIds = selectedDefaultVaultIds();
    for (const vaultId of selectedVaultIds) {
      if (await vaultHasComposioCredential(vaultId, selectedToolkits)) {
        return selectedVaultIds;
      }
    }

    const initiallyMissing = selectedToolkits.filter(
      (slug) => composioConnectionsRef.current[slug]?.status !== "connected",
    );
    const authPopup =
      initiallyMissing.length > 0
        ? window.open("", "composio-agent-auth", "width=600,height=720,popup=yes")
        : null;
    if (authPopup) {
      try {
        authPopup.document.title = "Connect app";
        authPopup.document.body.innerHTML =
          '<div style="font-family:system-ui,sans-serif;padding:24px;color:#111">Preparing authentication...</div>';
      } catch {
        // Some browser policies restrict writing to popup documents.
      }
    }
    const vault = await ensureIntegrationVault();
    if (
      !selectedVaultIds.includes(vault.id) &&
      (await vaultHasComposioCredential(vault.id, selectedToolkits))
    ) {
      return uniqueStrings([...form.defaultVaultIds, vault.id]);
    }
    for (const slug of initiallyMissing) {
      const existing = await findConnectedComposioAccount(vault.id, slug);
      if (!existing) continue;
      setComposioConnectionsSynced((prev) => ({
        ...prev,
        [slug]: existing,
      }));
    }

    const missing = selectedToolkits.filter(
      (slug) => composioConnectionsRef.current[slug]?.status !== "connected",
    );
    if (missing.length > 0) {
      setTab("integrations");
      if (!authPopup) {
        throw new Error("Allow pop-ups for this site to connect the selected apps.");
      }
      toast.info(`Connect ${missing.join(", ")} to finish creating this agent.`);
      try {
        for (const slug of missing) {
          await startComposioToolkitAuth(slug, {
            wait: true,
            popup: authPopup,
            keepCallbackOpen: missing.length > 1,
          });
        }
      } finally {
        if (!authPopup.closed) authPopup.close();
      }
    } else if (authPopup && !authPopup.closed) {
      authPopup.close();
    }

    const linkedEntries = selectedToolkits
      .map((slug) => [slug, composioConnectionsRef.current[slug]] as const)
      .filter((entry): entry is readonly [string, ComposioConnectionState[string]] => {
        return entry[1]?.status === "connected";
      });
    if (linkedEntries.length !== selectedToolkits.length) {
      const missingAfterAuth = selectedToolkits.filter(
        (slug) => composioConnectionsRef.current[slug]?.status !== "connected",
      );
      throw new Error(`Connect selected apps first: ${missingAfterAuth.join(", ")}`);
    }
    const connectedAccounts = Object.fromEntries(
      linkedEntries.map(([slug, link]) => [slug, link.connectedAccountId]),
    );
    const authConfigs = Object.fromEntries(
      linkedEntries
        .filter(([, link]) => Boolean(link.authConfigId))
        .map(([slug, link]) => [slug, link.authConfigId]),
    );
    const credentialBody: Record<string, unknown> = {
      display_name: `Composio Tool Router (${form.name || "Agent"})`,
      toolkits: { enable: selectedToolkits },
      connected_accounts: connectedAccounts,
    };
    if (Object.keys(authConfigs).length > 0) credentialBody.auth_configs = authConfigs;
    await api(`/v1/vaults/${vault.id}/credentials/composio_tool_router_session`, {
      method: "POST",
      body: JSON.stringify(credentialBody),
    });
    return uniqueStrings([...form.defaultVaultIds, vault.id]);
  };

  const mergedMcpServersForCreate = () => {
    if (form.composioToolkits.length === 0) return form.mcpServers;
    const hasComposio = form.mcpServers.some((m) => isComposioMcpUrl(m.url));
    return hasComposio ? form.mcpServers : [COMPOSIO_MCP_SERVER, ...form.mcpServers];
  };

  /** The model to send. An unchanged one keeps its {id, speed}; the form only
   *  shows the id. */
  const modelForWire = (): Agent["model"] => {
    const id = form.runtimeId
      ? form.model
      : isSubscriptionHarness(form.harness)
        ? // Subscription harnesses need no model card; an empty model falls back
          // to "default", which matches neither harness's pass-through pattern so
          // both use the subscription's own default model.
          form.model.trim() || "default"
        : form.model || DEFAULT_MODEL;
    const original = editAgent?.model;
    return typeof original === "object" && original?.id === id ? original : id;
  };

  const mcpProblems = form.mcpServers.map((s) => mcpServerProblem(s, editAgent?.mcp_servers as McpEntry[] | undefined));
  /** False, with the servers in question marked, when one cannot be saved. */
  const mcpServersReady = () => {
    if (!mcpProblems.some(Boolean)) return true;
    setTab("mcp");
    setMcpChecks((n) => n + 1);
    return false;
  };

  // After an agent is created, drop the user into its first session in SETUP
  // MODE: the agent reads its own harness (the YAML) and interviews the user to
  // refine it live. Falls back to the agent page if a session can't be started.
  /** The trigger set up in the form, which is a record of its own: the agent
   *  is saved by now, so a failure here is said and does not undo that. */
  const createTrigger = async (agentId: string, body: Record<string, unknown> | null) => {
    if (!body) return;
    try {
      await api(`/v1/agents/${agentId}/ambient-rules`, { method: "POST", body: JSON.stringify(body) });
    } catch (err) {
      toast.error("The agent was saved, but its trigger was not created.", {
        description: err instanceof Error ? err.message : undefined,
      });
    }
  };

  const goToSetup = async (agent: Agent) => {
    try {
      // The agent's own default, else the first ordinary environment: never a
      // persistent agent computer nobody chose.
      const environmentId = form.environmentId || pickDefaultEnvironmentId(environments);
      const session = await api<{ id: string }>("/v1/sessions", {
        method: "POST",
        body: JSON.stringify({
          agent: agent.id,
          ...(environmentId ? { environment_id: environmentId } : {}),
          metadata: { oma_setup: true },
        }),
      });
      // Kick off the interview so the agent speaks first.
      await api(`/v1/sessions/${session.id}/events`, {
        method: "POST",
        body: JSON.stringify({
          events: [
            {
              type: "user.message",
              content: [
                {
                  type: "text",
                  text:
                    "I just created you from a template. Walk me through setting up your harness — ask me what you should do, and refine your config as we go.",
                },
              ],
            },
          ],
        }),
      });
      nav(`/agents/${agent.id}/setup?session=${session.id}`);
    } catch {
      nav(`/agents/${agent.id}`);
    }
  };

  const create = async () => {
    if (creating) return;
    setCreateError("");
    if (!mcpServersReady()) return;
    setCreating(true);
    try {
      // A restored draft or pasted config can carry an engine this server
      // has switched off.
      if (!form.runtimeId && !(await engineCanRun(form.harness))) {
        setTab("model");
        return;
      }
    } finally {
      setCreating(false);
    }
    setCreating(true);
    try {
      const ambientRuleBody = form.ambientEnabled ? buildAmbientRuleBody(form) : null;
      const defaultVaultIds = await ensureComposioCredentialForAgent();
      const mcpServers = mergedMcpServersForCreate();
      const payload: Record<string, unknown> = {
        name: form.name,
        model: modelForWire(),
        system: form.system || undefined,
        description: form.description || undefined,
        tools: buildToolsField(),
      };
      if (mcpServers.length) payload.mcp_servers = mcpServers;
      if (form.skills.length) payload.skills = form.skills;
      if (form.callableAgents.length) {
        payload.multiagent = { type: "coordinator", agents: form.callableAgents };
      }
      const metadata: Record<string, unknown> = {};
      if (form.environmentId) metadata.default_environment_id = form.environmentId;
      if (defaultVaultIds.length > 0) metadata.default_vault_ids = defaultVaultIds;
      if (form.composioToolkits.length > 0) {
        metadata.composio_toolkits = form.composioToolkits;
      }
      if (form.longRunning) metadata.long_running = true;
      if (form.avatar) metadata[FACE_METADATA_KEY] = form.avatar;
      if (Object.keys(metadata).length > 0) payload.metadata = metadata;
      if (form.enableGeneralSubagent) {
        payload.enable_general_subagent = true;
      }
      // Local-runtime agent: opt into acp-proxy harness when both runtimeId
      // and acpAgentId are set. Partial config silently falls back to the
      // default cloud loop — same semantics as the CLI flag pair.
      if (form.runtimeId && form.acpAgentId) {
        payload._oma = {
          harness: "acp-proxy",
          runtime_binding: {
            runtime_id: form.runtimeId,
            acp_agent_id: form.acpAgentId,
            ...(form.localSkillBlocklist.length > 0
              ? { local_skill_blocklist: form.localSkillBlocklist }
              : {}),
          },
        };
      }
      // Any engine other than the managed loop (Pi, or a subscription
      // harness) is mutually exclusive with the local-runtime path above.
      if (!form.runtimeId && form.harness !== "default") {
        payload._oma = {
          ...((payload._oma as Record<string, unknown>) ?? {}),
          harness: form.harness,
        };
      }
      if (!form.runtimeId) {
        payload._oma = { ...((payload._oma as Record<string, unknown>) ?? {}), ...cloudOmaFields(form) };
      }
      if (form.vaultMcpServers === "all") {
        payload._oma = { ...((payload._oma as Record<string, unknown>) ?? {}), vault_mcp_servers: "all" };
      }

      const agent = await api<Agent>("/v1/agents", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      await createTrigger(agent.id, ambientRuleBody);
      // Keep the dialog (and its busy button) up until the setup chat is
      // ready, then leave: closing first showed the list for a beat.
      clearAgentDraft();
      onCreated?.();
      await goToSetup(agent);
      closeCreate();
    } catch (e: any) {
      setCreateError(e?.message || "Failed to create agent");
    } finally {
      setCreating(false);
    }
  };

  // Edit mode: the form models the built-in toolset's policy and one
  // always-allow mcp_toolset per server. Everything else on the agent is
  // kept as it is: custom tools, and an existing mcp_toolset (with its own
  // permissions) for a server that is still attached.
  const toolsForEdit = (): unknown[] => {
    const existing = (editAgent?.tools ?? []) as Array<Record<string, unknown>>;
    const existingMcp = new Map(
      existing
        .filter((t) => t?.type === "mcp_toolset" && typeof t.mcp_server_name === "string")
        .map((t) => [t.mcp_server_name as string, t]),
    );
    // A tool policy nobody touched goes back as it is stored: the form shows
    // less than a policy can say.
    const policy = (f: FormState) => JSON.stringify([f.toolDefaultEnabled, f.toolDefaultPermission, f.toolOverrides]);
    const stored = configToForm(editAgent as unknown as Record<string, unknown>);
    const builtin =
      policy(form) === policy(stored) ? existing.find((t) => t?.type === "agent_toolset_20260401") : undefined;
    const generated = buildToolsField().map((t) =>
      "mcp_server_name" in t ? (existingMcp.get(t.mcp_server_name) ?? t) : (builtin ?? t),
    );
    const passthrough = existing.filter((t) => t?.type !== "agent_toolset_20260401" && t?.type !== "mcp_toolset");
    return [...generated, ...passthrough];
  };

  /** Someone else saved a version first: fetch it, so it can be loaded. */
  const noteConflict = (e: unknown) => {
    if (editAgent && e instanceof ApiError && e.status === 409) {
      void queryClient.invalidateQueries({ queryKey: [`/v1/agents/${editAgent.id}`] });
    }
  };

  const save = async () => {
    if (!editAgent || creating) return;
    setCreateError("");
    setConfirmDiscard(false);
    if (!mcpServersReady()) return;
    setCreating(true);
    try {
      // Moving the agent onto a host engine is checked like creating one
      // on it, before anything else is saved.
      const nextHarness = form.runtimeId ? "acp-proxy" : form.harness || "default";
      if (nextHarness !== (editAgent._oma?.harness ?? "default") && !(await engineCanRun(nextHarness))) {
        setTab("model");
        return;
      }
      const ambientRuleBody = form.ambientEnabled ? buildAmbientRuleBody(form) : null;
      const defaultVaultIds = await ensureComposioCredentialForAgent();
      const mcpServers = mergedMcpServersForCreate();
      const payload: Record<string, unknown> = {
        // A version saved since this dialog opened (the setup chat edits the
        // same agent) is refused rather than overwritten.
        version: editAgent.version,
        name: form.name,
        model: modelForWire(),
        system: form.system || null,
        description: form.description || null,
        tools: toolsForEdit(),
        mcp_servers: mcpServers.length ? mcpServers : null,
        skills: form.skills.length ? form.skills : null,
        multiagent: form.callableAgents.length ? { type: "coordinator", agents: form.callableAgents } : null,
        enable_general_subagent: form.enableGeneralSubagent,
      };
      // Metadata merges per key on the server (null deletes), so only the
      // keys this form owns are sent, and only when they changed.
      const currentMeta = editAgent.metadata ?? {};
      const desiredMeta: Record<string, unknown> = {
        default_environment_id: form.environmentId || null,
        default_vault_ids: defaultVaultIds.length ? defaultVaultIds : null,
        composio_toolkits: form.composioToolkits.length ? form.composioToolkits : null,
        long_running: form.longRunning ? true : null,
        [FACE_METADATA_KEY]: form.avatar || null,
      };
      const metaPatch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(desiredMeta)) {
        if (JSON.stringify(v ?? undefined) !== JSON.stringify(currentMeta[k] ?? undefined)) metaPatch[k] = v;
      }
      if (Object.keys(metaPatch).length > 0) payload.metadata = metaPatch;

      const current = editAgent._oma ?? {};
      const oma: Record<string, unknown> = {};
      if (form.runtimeId && form.acpAgentId) {
        oma.harness = "acp-proxy";
        oma.runtime_binding = {
          runtime_id: form.runtimeId,
          acp_agent_id: form.acpAgentId,
          ...(form.localSkillBlocklist.length > 0 ? { local_skill_blocklist: form.localSkillBlocklist } : {}),
        };
      } else {
        if (current.runtime_binding) oma.runtime_binding = null;
        const harness = !form.harness || (form.harness as string) === "acp-proxy" ? "default" : form.harness;
        if (harness !== (current.harness ?? "default")) oma.harness = harness;
        const desiredLevel = reasoningLevelForWire(form.reasoningLevel);
        if ((desiredLevel ?? DEFAULT_REASONING_LEVEL) !== (current.reasoning_level ?? DEFAULT_REASONING_LEVEL)) {
          oma.reasoning_level = desiredLevel;
        }
        // null goes back to the default (auto); unchanged is not sent.
        const desiredLoading = form.mcpToolLoading || null;
        if (desiredLoading !== (current.mcp_tool_loading ?? null)) oma.mcp_tool_loading = desiredLoading;
        // A memory mode the person chose is written as chosen, Off included.
        if (form.memoryChosen && (!current.memory || form.memoryMode !== parseMemoryMode(current.memory))) {
          oma.memory = memoryForWire(form.memoryMode, current.memory);
        }
      }
      if (form.vaultMcpServers !== (current.vault_mcp_servers ?? "declared")) {
        oma.vault_mcp_servers = form.vaultMcpServers === "all" ? "all" : null;
      }
      payload._oma = oma;

      const agent = await api<Agent>(`/v1/agents/${editAgent.id}`, { method: "POST", body: JSON.stringify(payload) });
      await createTrigger(agent.id, ambientRuleBody);
      toast.success(`Saved as version ${agent.version}`);
      onSaved?.(agent);
      closeCreate();
    } catch (e: unknown) {
      noteConflict(e);
      setCreateError(e instanceof Error ? e.message : "The agent could not be saved");
    } finally {
      setCreating(false);
    }
  };

  const addMcp = () => {
    setMcpChecks(0);
    setForm({ ...form, mcpServers: [...form.mcpServers, { name: "", type: "url", url: "" }] });
  };
  const addMcpFromRegistry = (entry: { id: string; name: string; url: string }) => {
    if (form.mcpServers.some((m) => m.url === entry.url)) return;
    setForm({
      ...form,
      mcpServers: [...form.mcpServers, { name: entry.id, type: "url", url: entry.url }],
    });
  };
  const updateMcp = (i: number, field: keyof McpEntry, val: string) => {
    const updated = [...form.mcpServers];
    updated[i] = { ...updated[i], [field]: val };
    setForm({ ...form, mcpServers: updated });
  };
  const removeMcp = (i: number) =>
    setForm({ ...form, mcpServers: form.mcpServers.filter((_, j) => j !== i) });

  const toggleAnthropicSkill = (skillId: string) => {
    const exists = form.skills.find((s) => s.type === "anthropic" && s.skill_id === skillId);
    if (exists) {
      setForm({
        ...form,
        skills: form.skills.filter((s) => !(s.type === "anthropic" && s.skill_id === skillId)),
      });
    } else {
      setForm({
        ...form,
        skills: [...form.skills, { type: "anthropic", skill_id: skillId }],
      });
    }
  };

  const addCallable = (agentId: string) => {
    if (form.callableAgents.find((c) => c.id === agentId)) return;
    setForm({
      ...form,
      callableAgents: [...form.callableAgents, { type: "agent", id: agentId, version: 1 }],
    });
  };
  const removeCallable = (i: number) =>
    setForm({ ...form, callableAgents: form.callableAgents.filter((_, j) => j !== i) });

  const selectTemplate = (tmpl: AgentTemplate) => {
    const baseForm: FormState = {
      ...INITIAL_FORM,
      environmentId: form.environmentId || pickDefaultEnvironmentId(environments),
    };
    const next: FormState =
      tmpl.id === "blank"
        ? baseForm
        : {
            ...baseForm,
            name: tmpl.name,
            model: tmpl.model,
            system: tmpl.system,
            description: tmpl.description,
            // The agent keeps the face its template card wore.
            avatar: tmpl.face ?? "",
            mcpServers: tmpl.mcpServers.map((m) => ({ ...m })),
            skills: tmpl.skills.map((s) => ({ ...s }) as SkillEntry),
          };
    setForm(next);
    // A template's prefill is where the person starts, not a change.
    pristineFormRef.current = next;
    codeEditedRef.current = false;
    clearAgentDraft();
    setRestoredDraft(false);
    setTemplateName(tmpl.id === "blank" ? "" : tmpl.name);
    setCreateStep("form");
    setTab("basic");
  };

  // Convert current form state to a config object
  const formToConfig = () => {
    const config: Record<string, unknown> = {
      name: form.name,
      model: modelForWire(),
    };
    if (form.system) config.system = form.system;
    if (form.description) config.description = form.description;
    config.tools = isEdit ? toolsForEdit() : buildToolsField();
    const mcpServers = mergedMcpServersForCreate();
    if (mcpServers.length) config.mcp_servers = mcpServers;
    if (form.skills.length) config.skills = form.skills;
    if (form.callableAgents.length) {
      config.multiagent = { type: "coordinator", agents: form.callableAgents };
    }
    const metadata: Record<string, unknown> = {};
    if (form.environmentId) metadata.default_environment_id = form.environmentId;
    if (form.defaultVaultIds.length > 0) metadata.default_vault_ids = form.defaultVaultIds;
    if (form.composioToolkits.length > 0) metadata.composio_toolkits = form.composioToolkits;
    if (form.longRunning) metadata.long_running = true;
    if (form.avatar) metadata[FACE_METADATA_KEY] = form.avatar;
    if (Object.keys(metadata).length > 0) config.metadata = metadata;
    if (form.enableGeneralSubagent) {
      config.enable_general_subagent = true;
    }
    const oma: Record<string, unknown> = {};
    if (form.runtimeId && form.acpAgentId) {
      oma.harness = "acp-proxy";
      oma.runtime_binding = {
        runtime_id: form.runtimeId,
        acp_agent_id: form.acpAgentId,
        ...(form.localSkillBlocklist.length > 0 ? { local_skill_blocklist: form.localSkillBlocklist } : {}),
      };
    } else {
      if (form.harness !== "default") oma.harness = form.harness;
      Object.assign(oma, cloudOmaFields(form, isEdit ? editAgent?._oma?.memory : undefined));
    }
    if (form.vaultMcpServers === "all") oma.vault_mcp_servers = "all";
    if (Object.keys(oma).length > 0) config._oma = oma;
    return config;
  };

  // Switch between form/yaml/json modes
  const switchMode = (mode: "form" | "yaml" | "json") => {
    if (mode === createMode) return;
    if (createMode === "form") {
      // form → code: serialize current form
      const config = formToConfig();
      const text = mode === "yaml" ? yaml.dump(config, { lineWidth: -1 }) : JSON.stringify(config, null, 2);
      codeFromFormRef.current = text;
      setCodeValue(text);
    } else if (mode === "form") {
      // code → form: parse an edited config back (best effort; the form keeps
      // only the fields it shows). One that was only looked at leaves the form
      // as it is.
      const next = codeValue === codeFromFormRef.current ? null : codeToForm(createMode, codeValue);
      if (next) setForm({ ...next, ...notInConfig(form) });
    } else {
      // yaml ↔ json: convert between formats
      try {
        const parsed = createMode === "yaml" ? yaml.load(codeValue) : JSON.parse(codeValue);
        const text = mode === "yaml" ? yaml.dump(parsed, { lineWidth: -1 }) : JSON.stringify(parsed, null, 2);
        if (codeValue === codeFromFormRef.current) codeFromFormRef.current = text;
        setCodeValue(text);
      } catch {
        /* keep current value if parse fails */
      }
    }
    setCreateMode(mode);
  };

  // Create agent from code editor
  const createFromCode = async () => {
    if (creating) return;
    setCreateError("");
    setCreating(true);
    try {
      const parsed =
        createMode === "yaml"
          ? (yaml.load(codeValue) as Record<string, unknown>)
          : JSON.parse(codeValue);
      if (!parsed.name) {
        setCreateError("The config needs a name.");
        return;
      }
      // The editor posts the config as written, so the engine is checked
      // here too: `_oma.harness`, the one field the API reads it from (a
      // top-level `harness` is ignored there and must not vouch for it).
      // An edit that leaves the agent on the engine it already has is let
      // through: it changes something else.
      const codeHarness = (parsed as { _oma?: { harness?: unknown } })._oma?.harness;
      const keepsEngine = !!editAgent && (codeHarness ?? "default") === (editAgent._oma?.harness ?? "default");
      if (!keepsEngine && !(await engineCanRun(codeHarness))) return;
      // The code cannot show a trigger set up in the form, but it is saved too.
      const ambientRuleBody = form.ambientEnabled ? buildAmbientRuleBody({ ...form, name: String(parsed.name) }) : null;
      if (editAgent) {
        const agent = await api<Agent>(`/v1/agents/${editAgent.id}`, {
          method: "POST",
          body: JSON.stringify({ version: editAgent.version, ...parsed }),
        });
        await createTrigger(agent.id, ambientRuleBody);
        toast.success(`Saved as version ${agent.version}`);
        onSaved?.(agent);
        closeCreate();
        return;
      }
      if (!parsed.tools) parsed.tools = [{ type: "agent_toolset_20260401" }];
      const agent = await api<Agent>("/v1/agents", {
        method: "POST",
        body: JSON.stringify(parsed),
      });
      await createTrigger(agent.id, ambientRuleBody);
      clearAgentDraft();
      onCreated?.();
      await goToSetup(agent);
      closeCreate();
    } catch (e: unknown) {
      noteConflict(e);
      const msg = e instanceof Error ? e.message : "Invalid config";
      setCreateError(msg);
    } finally {
      setCreating(false);
    }
  };

  // Resolve which card the Model picker should highlight: explicit pick
  // wins, otherwise derive from model_id (paste path / pre-select effect).
  // Empty string when nothing matches (e.g. paste mode with an unknown model).
  const selectedCardId =
    form.modelCardId || modelCards.find((mc) => mc.model_id === form.model)?.id || "";

  const engineSet = !!form.runtimeId || isSubscriptionHarness(form.harness) || !!selectedCardId;
  const delegation =
    form.callableAgents.length + (form.longRunning ? 1 : 0) + (form.enableGeneralSubagent ? 1 : 0);
  const navGroups: Array<{ label: string; items: NavItem[] }> = [
    {
      label: "Agent",
      items: [
        { id: "basic", label: "Basics", icon: IdCardIcon, mark: !!form.name.trim() },
        { id: "model", label: "Model and engine", icon: CpuIcon, mark: engineSet },
      ],
    },
    {
      label: "Capabilities",
      items: [
        { id: "tools", label: "Tools", icon: WrenchIcon, mark: Object.keys(form.toolOverrides).length },
        { id: "skills", label: "Skills", icon: PuzzleIcon, mark: form.skills.length },
        { id: "integrations", label: "Apps", icon: LayoutGridIcon, mark: form.composioToolkits.length },
        { id: "mcp", label: "MCP servers", icon: PlugIcon, mark: form.mcpServers.length },
        { id: "agents", label: "Delegation", icon: NetworkIcon, mark: delegation },
      ],
    },
    {
      label: "Runtime",
      items: [
        { id: "sandbox", label: "Sandbox", icon: BoxIcon, mark: !!form.environmentId },
        { id: "vaults", label: "Vaults", icon: VaultIcon, mark: form.defaultVaultIds.length },
      ],
    },
    {
      label: "Automation",
      items: [{ id: "ambient", label: "Triggers", icon: CalendarClockIcon, mark: form.ambientEnabled ? 1 : 0 }],
    },
  ];
  const navOrder = navGroups.flatMap((g) => g.items.map((i) => i.id));

  const onNavKeyDown = (e: React.KeyboardEvent) => {
    const i = navOrder.indexOf(tab);
    let next = i;
    // Left and right too: on a phone the sections are a row.
    if (e.key === "ArrowDown" || e.key === "ArrowRight") next = Math.min(navOrder.length - 1, i + 1);
    else if (e.key === "ArrowUp" || e.key === "ArrowLeft") next = Math.max(0, i - 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = navOrder.length - 1;
    else return;
    e.preventDefault();
    setTab(navOrder[next]);
    document.getElementById(`agent-form-tab-${navOrder[next]}`)?.focus();
  };

  const canCreate = createMode === "form" ? !!form.name.trim() : !!codeValue.trim();
  const footerHint = isEdit
    ? createMode !== "form"
      ? "The config is saved as written, as a new version."
      : !form.name.trim()
        ? "Give the agent a name to save it."
        : "Only what you change is saved. Everything else stays as it is."
    : createMode !== "form"
      ? "The config is sent as written. Tools default to the built-in toolset when left out."
      : !form.name.trim()
        ? "Give the agent a name to create it."
        : "Next, the agent opens a setup chat and asks what you want it to do.";
  const errorTitle = isEdit ? "The agent was not saved" : "The agent was not created";
  /** Above the form and the code editor alike. */
  const notices = (
    <>
      {createError && (
        <Callout tone="danger" title={errorTitle} className="mb-5">
          {createError}
        </Callout>
      )}
      {newer && !creating && (
        <Callout
          tone="warning"
          title={`Version ${newer.version} was saved while you were editing`}
          className="mb-5"
          action={
            <Button variant="outline" size="sm" onClick={() => setEditAgent(newer)}>
              Load version {newer.version}
            </Button>
          }
        >
          Your changes started from version {editAgent?.version}, so they cannot be saved over it. Loading the new
          version discards them.
        </Callout>
      )}
      {restoredDraft && !isEdit && (
        <Callout
          title="Picking up where you left off"
          className="mb-5"
          action={
            <Button variant="outline" size="sm" onClick={startOver}>
              Start over
            </Button>
          }
        >
          This is the agent you were setting up. Nothing has been created yet.
        </Callout>
      )}
    </>
  );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // Escape and the close button. Cancel goes the same way.
        if (!next) dismiss();
      }}
    >
      <DialogContent
        // A click on the scrim should not throw away a half-built agent.
        onInteractOutside={(e) => {
          if (createStep === "form") e.preventDefault();
        }}
        // An input method uses Escape to cancel what it is composing.
        onEscapeKeyDown={(e) => {
          if (e.isComposing) e.preventDefault();
        }}
        className={cn(
          "flex w-full flex-col gap-0 overflow-hidden p-0",
          // Tall enough for every template on a tall screen; on a short one the grid scrolls under a fade.
          createStep === "template" ? "h-[min(88vh,940px)] sm:max-w-4xl" : "h-[min(90vh,840px)] sm:max-w-5xl",
        )}
      >
        {/* Step 1: choose a starting point */}
        {createStep === "template" && (
          <>
            <header className="shrink-0 px-6 pt-5 pb-4">
              {/* The stepper shares a line with the title only; the subtitle has the full width,
                  so it is never squeezed into leaving one word on a line of its own. */}
              <div className="flex items-center justify-between gap-6 pr-10">
                <DialogTitle>New agent</DialogTitle>
                <Steps steps={["Choose a start", "Configure"]} current={0} className="hidden shrink-0 md:flex" />
              </div>
              <DialogDescription className="mt-1 text-pretty">
                Start from a template or a blank agent. Everything can be changed in the next step.
              </DialogDescription>
              <SearchInput
                value={templateSearch}
                onChange={setTemplateSearch}
                placeholder="Search templates"
                width="w-full max-w-sm"
                className="mt-4"
                autoFocus
              />
            </header>
            {/* More templates than fit fade out at the edge instead of being cut by it. */}
            <ScrollFade fade={40} className="min-h-0 flex-1 px-6 pt-1 pb-6">
              <TemplateStep search={templateSearch} onPick={selectTemplate} onClearSearch={() => setTemplateSearch("")} />
            </ScrollFade>
          </>
        )}

        {/* Step 2: configure */}
        {createStep === "form" && (
          <>
            <header className={cn("flex shrink-0 items-center gap-3 border-b border-border py-3.5 pr-14", isEdit ? "pl-6" : "pl-4")}>
              {!isEdit && (
              <Tip label="Back to templates">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Back to templates"
                  disabled={creating}
                  onClick={() => {
                    setCreateStep("template");
                    setTemplateSearch("");
                    setCreateMode("form");
                    setCreateError("");
                  }}
                >
                  <ArrowLeftIcon />
                </Button>
              </Tip>
              )}
              <div className="min-w-0 flex-1">
                <DialogTitle className="truncate">{isEdit ? `Edit ${editAgent?.name || "agent"}` : "New agent"}</DialogTitle>
                <DialogDescription className="truncate text-xs">
                  {isEdit
                    ? `Saving creates version ${(editAgent?.version ?? 0) + 1}. Sessions that are running keep version ${editAgent?.version ?? 0}.`
                    : templateName
                      ? `Started from the ${templateName} template`
                      : "Started from a blank agent"}
                </DialogDescription>
              </div>
              <SegmentedControl<"form" | "yaml" | "json">
                label="Editor"
                size="sm"
                value={createMode}
                onChange={switchMode}
                options={[
                  { value: "form", label: "Form" },
                  { value: "yaml", label: "YAML" },
                  { value: "json", label: "JSON" },
                ]}
              />
            </header>

            {/* On a phone the sections are a row above the form, so the form has the width. */}
            <div className="flex min-h-0 flex-1 flex-col md:flex-row">
              {createMode === "form" && (
                <nav
                  role="tablist"
                  aria-orientation="vertical"
                  aria-label="Agent configuration sections"
                  onKeyDown={onNavKeyDown}
                  className="flex shrink-0 gap-1 overflow-x-auto border-b border-border bg-bg-inset/60 p-2 md:block md:w-[13.5rem] md:space-y-4 md:overflow-x-visible md:overflow-y-auto md:border-r md:border-b-0 md:p-3"
                >
                  {navGroups.map((group) => (
                    <div key={group.label} className="contents md:block">
                      <div className="hidden px-2.5 pb-1 text-xs font-medium text-fg-subtle md:block">{group.label}</div>
                      <div className="contents md:block md:space-y-0.5">
                        {group.items.map((item) => {
                          const active = tab === item.id;
                          return (
                            <button
                              key={item.id}
                              id={`agent-form-tab-${item.id}`}
                              type="button"
                              role="tab"
                              aria-selected={active}
                              aria-controls="agent-form-panel"
                              tabIndex={active ? 0 : -1}
                              onClick={() => setTab(item.id)}
                              className={cn(
                                "flex h-9 shrink-0 items-center gap-2.5 rounded-md px-2.5 md:w-full text-left text-small-size font-medium transition-quick",
                                active
                                  ? "bg-bg-surface text-fg shadow-[var(--shadow-xs)] dark:bg-bg-pressed"
                                  : "text-fg-muted hover:bg-bg-hover hover:text-fg",
                              )}
                            >
                              <item.icon className="size-4 shrink-0" />
                              <span className="min-w-0 flex-1 truncate">{item.label}</span>
                              {typeof item.mark === "number" && item.mark > 0 && (
                                <span
                                  className={cn(
                                    "inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1.5 text-micro-size font-medium",
                                    active ? "bg-bg-pressed text-fg" : "bg-bg-soft text-fg-subtle",
                                  )}
                                >
                                  {item.mark}
                                  <span className="sr-only"> configured</span>
                                </span>
                              )}
                              {item.mark === true && (
                                <>
                                  <CheckIcon className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
                                  <span className="sr-only">set</span>
                                </>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </nav>
              )}

              <div ref={bodyRef} className="min-w-0 flex-1 overflow-y-auto">
                {createMode !== "form" ? (
                  <div className="flex h-full min-h-[320px] flex-col px-4 py-6 md:px-8">
                    {notices}
                    <p className="mb-3 max-w-[72ch] text-small text-fg-muted">
                      The whole agent as {createMode === "yaml" ? "YAML" : "JSON"}. {isEdit ? "Saving" : "Creating"} from
                      here sends it as written. Switching back to the form keeps only the fields the form can show.
                      {form.ambientEnabled && " The trigger set up in the form is not part of this text, but is created with it."}
                    </p>
                    <Textarea
                      value={codeValue}
                      onChange={(e) => {
                        codeEditedRef.current = true;
                        setCodeValue(e.target.value);
                      }}
                      aria-label={`Agent config as ${createMode === "yaml" ? "YAML" : "JSON"}`}
                      className="min-h-0 flex-1 resize-none [field-sizing:fixed] font-mono text-xs leading-relaxed md:text-xs"
                      spellCheck={false}
                    />
                  </div>
                ) : (
                  <div
                    id="agent-form-panel"
                    role="tabpanel"
                    aria-labelledby={`agent-form-tab-${tab}`}
                    className="mx-auto w-full max-w-[720px] px-4 pt-6 pb-10 md:px-8"
                  >
                    {notices}
                    {tab === "basic" && <BasicsSection form={form} setForm={setForm} />}
                    {tab === "model" && (
                      <ModelSection
                        form={form}
                        setForm={setForm}
                        modelCards={modelCards}
                        runtimes={runtimes}
                        selectedCardId={selectedCardId}
                        agentId={editAgent?.id}
                      />
                    )}
                    {tab === "tools" && <ToolsSection form={form} setForm={setForm} />}
                    {tab === "skills" && (
                      <SkillsSection
                        form={form}
                        setForm={setForm}
                        customSkills={customSkills}
                        toggleAnthropicSkill={toggleAnthropicSkill}
                      />
                    )}
                    {tab === "integrations" && (
                      <AppsSection
                        form={form}
                        search={integrationSearch}
                        setSearch={setIntegrationSearch}
                        connections={composioConnections}
                        connecting={connectingIntegration}
                        composioConfigured={composioConfigured}
                        composioStatusLoading={composioStatusLoading}
                        onComposioConnected={() => void refetchComposioStatus()}
                        onToggle={toggleIntegration}
                        onConnect={(entry) => void connectComposioToolkit(entry)}
                      />
                    )}
                    {tab === "mcp" && (
                      <McpSection
                        form={form}
                        addMcp={addMcp}
                        addMcpFromRegistry={addMcpFromRegistry}
                        updateMcp={updateMcp}
                        removeMcp={removeMcp}
                        problems={mcpProblems}
                        checks={mcpChecks}
                      />
                    )}
                    {tab === "agents" && (
                      <DelegationSection
                        form={form}
                        setForm={setForm}
                        allAgents={allAgents}
                        addCallable={addCallable}
                        removeCallable={removeCallable}
                      />
                    )}
                    {tab === "sandbox" && (
                      <SandboxSection
                        form={form}
                        setForm={setForm}
                        environments={environments}
                        sandboxConfig={sandboxConfig}
                      />
                    )}
                    {tab === "vaults" && <VaultsSection form={form} setForm={setForm} vaults={vaults} />}
                    {tab === "ambient" && <TriggersSection form={form} setForm={setForm} />}
                  </div>
                )}
              </div>
            </div>

            <footer className="flex shrink-0 items-center justify-between gap-4 border-t border-border bg-bg-inset/60 px-4 py-3.5 md:px-6">
              {confirmDiscard ? (
                <>
                  <p role="alert" className="min-w-0 truncate text-small font-medium text-fg">
                    Discard your changes to this agent?
                  </p>
                  <div className="flex shrink-0 items-center gap-2">
                    <Button variant="ghost" onClick={() => setConfirmDiscard(false)} autoFocus>
                      Keep editing
                    </Button>
                    <Button variant="destructive" onClick={closeCreate}>
                      Discard changes
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <p className="min-w-0 truncate text-xs text-fg-subtle" title={footerHint}>
                    {footerHint}
                  </p>
                  <div className="flex shrink-0 items-center gap-2">
                    <Button variant="ghost" onClick={dismiss} disabled={creating}>
                      Cancel
                    </Button>
                    {isEdit && onOpenSetup && (
                      <Tip label="Leaves this form without saving. Refine the agent by talking to it.">
                        <Button
                          variant="outline"
                          disabled={creating}
                          onClick={() => {
                            closeCreate();
                            onOpenSetup();
                          }}
                        >
                          Setup chat
                        </Button>
                      </Tip>
                    )}
                    <Button
                      onClick={createMode === "form" ? (isEdit ? save : create) : createFromCode}
                      disabled={!canCreate}
                      loading={creating}
                    >
                      {isEdit ? "Save changes" : "Create agent"}
                    </Button>
                  </div>
                </>
              )}
            </footer>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function buildAmbientRuleBody(form: FormState): Record<string, unknown> {
  return buildTriggerRuleBody(formToTriggerDraft(form), `${form.name.trim()} heartbeat`);
}

/** The `_oma` fields a cloud agent's form decides beyond its engine: the
 *  reasoning level (the default is stored as unset), MCP tool loading
 *  (unset = auto) and memory (only once someone chose a mode; a chosen Off
 *  is written as `{ mode: "off" }` so the first trigger does not switch it
 *  on, keeping the store an edited agent already has). */
function cloudOmaFields(form: FormState, currentMemory?: NonNullable<Agent["_oma"]>["memory"]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const level = reasoningLevelForWire(form.reasoningLevel);
  if (level !== null) out.reasoning_level = level;
  if (form.mcpToolLoading) out.mcp_tool_loading = form.mcpToolLoading;
  if (form.memoryChosen) out.memory = memoryForWire(form.memoryMode, currentMemory);
  return out;
}

/**
 * The inverse of the create payload, best effort: an agent configuration
 * (a pasted YAML/JSON config, or a GET /v1/agents/:id answer, where the
 * engine, reasoning, memory and the MCP settings ride under `_oma` and the
 * model is `{ id, speed }`) back onto the form. The tool policy comes from
 * the first agent_toolset_20260401 entry; custom tools and MCP toolsets are
 * not editable in the form and are carried by the caller.
 */
export function configToForm(parsed: Record<string, unknown>): FormState {
  const oma = (parsed._oma ?? {}) as {
    harness?: unknown;
    runtime_binding?: { runtime_id?: string; acp_agent_id?: string; local_skill_blocklist?: string[] };
    reasoning_level?: unknown;
    mcp_tool_loading?: unknown;
    vault_mcp_servers?: unknown;
    memory?: unknown;
  };
  const rb = (parsed.runtime_binding as typeof oma.runtime_binding | undefined) ?? oma.runtime_binding;
  const metadata =
    parsed.metadata && typeof parsed.metadata === "object" ? (parsed.metadata as Record<string, unknown>) : {};
  const toolset = Array.isArray(parsed.tools)
    ? (parsed.tools as Array<Record<string, unknown>>).find((t) => t?.type === "agent_toolset_20260401")
    : undefined;
  const dc = (toolset?.default_config ?? {}) as { enabled?: boolean; permission_policy?: { type?: string } };
  const cfgs = (toolset?.configs ?? []) as Array<{ name?: string; enabled?: boolean; permission_policy?: { type?: string } }>;
  const overrides: Record<string, ToolOverride> = {};
  for (const c of cfgs) {
    if (!c?.name) continue;
    if (c.enabled === false) overrides[c.name] = "disabled";
    else if (c.permission_policy?.type === "always_ask") overrides[c.name] = "always_ask";
    else if (c.permission_policy?.type === "always_allow") overrides[c.name] = "always_allow";
    // On, with the default's permission: "default" would drop it, and with it
    // the only tool of an agent whose others are off.
    else if (c.enabled === true) overrides[c.name] = "enabled";
  }
  const rawModel = parsed.model;
  const model =
    typeof rawModel === "string"
      ? rawModel
      : rawModel && typeof rawModel === "object"
        ? String((rawModel as { id?: unknown }).id ?? "")
        : "";
  const multiagent = parsed.multiagent as { agents?: unknown } | null | undefined;
  const rl = (parsed.reasoning_level as unknown) ?? oma.reasoning_level;
  const mtl = (parsed.mcp_tool_loading as unknown) ?? oma.mcp_tool_loading;
  const vms = (parsed.vault_mcp_servers as unknown) ?? oma.vault_mcp_servers;
  const memory = (parsed.memory as unknown) ?? oma.memory;
  const rawHarness = (parsed.harness as unknown) ?? oma.harness;
  const harness = typeof rawHarness === "string" && rawHarness && rawHarness !== "acp-proxy" ? rawHarness : "default";
  return {
    ...INITIAL_FORM,
    name: String(parsed.name || ""),
    // Paste-mode fallback: a config with no model gets claude-sonnet-4-6, a
    // real model id; the form's own picker offers the workspace's keys.
    model: model || DEFAULT_MODEL,
    system: String(parsed.system || ""),
    description: String(parsed.description || ""),
    avatar: formatFace(parseFace(metadata[FACE_METADATA_KEY])),
    mcpServers: Array.isArray(parsed.mcp_servers) ? (parsed.mcp_servers as McpEntry[]).map((m) => ({ ...m })) : [],
    composioToolkits: Array.isArray(metadata.composio_toolkits)
      ? metadata.composio_toolkits.filter((id): id is string => typeof id === "string")
      : [],
    defaultVaultIds: Array.isArray(metadata.default_vault_ids)
      ? metadata.default_vault_ids.filter((id): id is string => typeof id === "string")
      : [],
    environmentId: typeof metadata.default_environment_id === "string" ? metadata.default_environment_id : "",
    skills: Array.isArray(parsed.skills) ? (parsed.skills as SkillEntry[]).map((sk) => ({ ...sk })) : [],
    callableAgents: Array.isArray(multiagent?.agents) ? (multiagent.agents as CallableEntry[]).map((a) => ({ ...a })) : [],
    runtimeId: rb?.runtime_id ?? "",
    acpAgentId: rb?.acp_agent_id ?? "claude-agent-acp",
    harness: harness as HarnessValue,
    localSkillBlocklist: Array.isArray(rb?.local_skill_blocklist) ? rb.local_skill_blocklist : [],
    toolDefaultEnabled: dc.enabled ?? true,
    toolDefaultPermission: dc.permission_policy?.type === "always_ask" ? "always_ask" : "always_allow",
    toolOverrides: overrides,
    enableGeneralSubagent: parsed.enable_general_subagent === true,
    longRunning: metadata.long_running === true,
    // Any level the server knows, "instant" and "xhigh" included; anything
    // else is what unset means.
    reasoningLevel: isReasoningLevel(rl) ? rl : DEFAULT_REASONING_LEVEL,
    memoryMode: parseMemoryMode(memory),
    memoryChosen: !!memory && typeof memory === "object",
    mcpToolLoading: (MCP_TOOL_LOADING_MODES as readonly unknown[]).includes(mtl) ? (mtl as McpToolLoading) : "",
    vaultMcpServers: vms === "all" ? "all" : "declared",
  };
}

/** What the form holds that an agent's config does not: its trigger is created
 *  by a request of its own. */
function notInConfig(form: FormState) {
  const {
    ambientEnabled,
    ambientRuleName,
    ambientRuleDescription,
    ambientRuleActive,
    ambientTrigger,
    ambientWakeMode,
    ambientNextWakeAt,
    ambientDecisionPreset,
    ambientBudgetPreset,
    browserAutoOverride,
  } = form;
  return {
    ambientEnabled,
    ambientRuleName,
    ambientRuleDescription,
    ambientRuleActive,
    ambientTrigger,
    ambientWakeMode,
    ambientNextWakeAt,
    ambientDecisionPreset,
    ambientBudgetPreset,
    browserAutoOverride,
  };
}

/** The code view's text as a form, or null when it does not parse. */
function codeToForm(mode: "yaml" | "json" | "form", text: string): FormState | null {
  if (mode === "form") return null;
  try {
    const parsed = mode === "yaml" ? yaml.load(text) : JSON.parse(text);
    return parsed && typeof parsed === "object" ? configToForm(parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// ── Draft of a new agent ────────────────────────────────────────────────
// Kept in this browser only (per workspace), like the session starter's
// draft: a convenience, so every read and write tolerates storage that is
// missing or full.

interface AgentDraft {
  form: FormState;
  pristine: FormState;
  templateName: string;
  tab: FormTab;
  /** What was written in the code editor, when it was left open there. */
  code?: { mode: "yaml" | "json"; text: string };
}

const draftKey = () => `oma-agent-draft:${getActiveTenantId() ?? "default"}`;

function readAgentDraft(): AgentDraft | null {
  try {
    const raw = window.localStorage.getItem(draftKey());
    if (!raw) return null;
    const draft = JSON.parse(raw) as Partial<AgentDraft>;
    if (!draft.form || typeof draft.form !== "object") return null;
    // Fields added since the draft was kept take their initial values.
    const form = { ...INITIAL_FORM, ...draft.form } as FormState;
    return {
      form,
      pristine: { ...INITIAL_FORM, ...(draft.pristine ?? draft.form) } as FormState,
      templateName: typeof draft.templateName === "string" ? draft.templateName : "",
      tab: (draft.tab as FormTab) || "basic",
      ...((draft.code?.mode === "yaml" || draft.code?.mode === "json") && typeof draft.code.text === "string"
        ? { code: draft.code }
        : {}),
    };
  } catch {
    return null;
  }
}

function writeAgentDraft(draft: AgentDraft): boolean {
  try {
    window.localStorage.setItem(draftKey(), JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}

function clearAgentDraft(): void {
  try {
    window.localStorage.removeItem(draftKey());
  } catch {
    /* nothing to clear */
  }
}

function normalizeToolkitSlug(slug: string): string {
  return slug.trim().toLowerCase();
}

function composioCredentialCoversToolkits(
  cred: VaultCredentialLite,
  selectedToolkits: string[],
): boolean {
  if (cred.archived_at || cred.auth?.type !== "composio_mcp") return false;
  const credentialToolkits = Array.isArray(cred.auth.composio_toolkits)
    ? uniqueStrings(cred.auth.composio_toolkits.map(normalizeToolkitSlug))
    : [];
  if (credentialToolkits.length === 0) return true;
  return selectedToolkits.every((slug) => credentialToolkits.includes(slug));
}

function isComposioMcpUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/\/+$/, "");
    return (
      (parsed.hostname === "app.composio.dev" || parsed.hostname === "backend.composio.dev") &&
      path.includes("/tool_router/") &&
      path.endsWith("/mcp")
    );
  } catch {
    return false;
  }
}

async function fetchJsonQuiet<T>(path: string): Promise<T> {
  const activeTenant = getActiveTenantId();
  const clerkToken = await getClerkBearerToken();
  const res = await fetch(path, {
    credentials: "include",
    headers: {
      ...(clerkToken ? { authorization: `Bearer ${clerkToken}` } : {}),
      ...(activeTenant ? { "x-active-tenant": activeTenant } : {}),
    },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(readApiErrorMessage(body, res.status));
  }
  return res.json() as Promise<T>;
}

function isComposioAccountReady(account: ComposioConnectedAccountItem): boolean {
  const status = account.status?.trim().toUpperCase();
  if (!status) return true;
  if (["ACTIVE", "CONNECTED", "SUCCESS", "COMPLETED", "ENABLED", "READY"].includes(status)) {
    return true;
  }
  if (
    status.includes("PENDING") ||
    status.includes("INITIATED") ||
    status.includes("PROCESSING") ||
    status.includes("IN_PROGRESS")
  ) {
    return false;
  }
  return !["FAILED", "ERROR", "DISABLED", "EXPIRED"].includes(status);
}
