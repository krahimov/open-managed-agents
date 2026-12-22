/**
 * Reading a failure.
 *
 * Runtimes report failures as the provider wrote them: a status code, a
 * sentence, sometimes a JSON tail and a request id. A person needs three
 * things from that, in this order: what went wrong in plain words, what to
 * do next, and (only if they ask) the provider's exact response.
 *
 * The session's error card and the Operations queue both read failures
 * through this one function, so the same failure says the same thing in
 * both places.
 */
export interface FailureReading {
  /** The cause in plain words, when the failure is one we recognise. */
  cause?: string;
  /** What to do about it. Present whenever `cause` is. */
  next?: string;
  /** The provider's own first sentence, without the JSON tail or request id. */
  headline: string;
  /** The credentials were rejected: offer "Review model keys". */
  auth: boolean;
  /** Out of quota, rate limited or a billing stop: also a keys-and-billing matter. */
  quota: boolean;
  /** The full response, when it says more than the headline. Shown collapsed. */
  raw?: string;
  /** What to call `raw`: only a failure known to come from the model provider is its response. */
  rawLabel: "Provider response" | "Error details";
}

const NO_REASON = "The runtime did not report a reason.";

/**
 * The sandbox's own refusals (SANDBOX_CAPACITY_MESSAGES in packages/sandbox),
 * by what ran out. The message can arrive wrapped: a memory store that could
 * not be mounted says so first ("mountMemoryStore x failed: Sandbox unavailable: …").
 */
const SANDBOX_REFUSALS: ReadonlyArray<{ says: RegExp; cause: string; next: string }> = [
  {
    says: /sandbox storage is full/i,
    cause: "This workspace's sandbox storage is full, so nothing was run.",
    next: "A workspace owner can free space by deleting agents and sessions that are no longer needed, or the operator of this server can raise the storage limit. Then retry.",
  },
  {
    says: /sandbox CPU\/memory allowance/i,
    cause: "This workspace's sandbox CPU and memory are all in use, so nothing was run.",
    next: "Wait for running sessions to finish, stop agent computers that are not needed, or ask the operator of this server to raise the limit. Then retry.",
  },
  {
    says: /reached its sandbox limit/i,
    cause: "This workspace has reached its sandbox limit, so nothing was run.",
    next: "A workspace owner can free capacity by deleting agents and sessions that are no longer needed, or the operator of this server can raise the limit. Then retry.",
  },
  {
    says: /(?:)/,
    cause: "The sandbox could not be started, so nothing was run.",
    next: "The error details say why. Retry once that is dealt with.",
  },
];

export function readFailure(error: string | null | undefined): FailureReading {
  const raw = (error ?? "").trim();
  if (!raw) return { headline: NO_REASON, auth: false, quota: false, rawLabel: "Error details" };
  const head = raw
    .split(/\s\{"/)[0]
    .replace(/\s*\(request id:[^)]*\)\s*$/i, "")
    .trim();
  const headline = head.length > 180 ? `${head.slice(0, 179)}…` : head;
  // Before the provider's failures: "Sandbox unavailable" is not an
  // overloaded model, and retrying the model does not free any storage.
  if (/\bsandbox unavailable:/i.test(raw)) {
    const { cause, next } = SANDBOX_REFUSALS.find((r) => r.says.test(raw))!;
    return { cause, next, headline, auth: false, quota: false, raw, rawLabel: "Error details" };
  }
  const auth = /\b401\b|\b403\b|api[- ]key|authorization|authentication/i.test(raw);
  const quota = !auth && /\b429\b|quota|rate limit|billing/i.test(raw);
  const overloaded = !auth && !quota && /\b529\b|\b503\b|overloaded|unavailable/i.test(raw);
  const timeout = /timed? ?out|\b504\b|deadline/i.test(raw);
  const silent = /no output generated/i.test(raw);

  let cause: string | undefined;
  let next: string | undefined;
  if (auth) {
    cause = "The model provider rejected this workspace's key.";
    next = "Check the key for this model in Models, then retry.";
  } else if (quota) {
    cause = "The model provider account is out of quota, or is rate limiting this key.";
    next = "Check the plan and billing for this model's key with the provider, then retry.";
  } else if (overloaded) {
    cause = "The model provider was overloaded and did not answer.";
    next = "This usually clears by itself. Retry in a minute.";
  } else if (timeout) {
    cause = "The request ran out of time before the model answered.";
    next = "Retry. If it keeps happening, the turn may be asking for too much at once.";
  } else if (silent) {
    cause = "The model returned nothing for this turn.";
    next = "Retry. If it repeats, rephrase the last message.";
  }
  // With a plain-words cause the provider's sentence is no longer on the
  // card, so the raw response always has something to add.
  const more = cause ? raw : raw !== headline ? raw : undefined;
  return { cause, next, headline, auth, quota, raw: more, rawLabel: cause ? "Provider response" : "Error details" };
}
