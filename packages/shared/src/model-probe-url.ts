/**
 * Where a model card's key check is sent. It must be the URL a turn will use
 * (apps/agent/src/harness/provider.ts): Anthropic hosts get a missing version
 * segment added, OpenAI-style base URLs are used exactly as entered.
 */
export function modelProbeUrl(api: "anthropic" | "openai", baseUrl: string | null): string {
  const base = baseUrl?.replace(/\/+$/, "");
  if (api === "openai") return `${base || "https://api.openai.com/v1"}/chat/completions`;
  const host = base || "https://api.anthropic.com";
  return `${/\/v\d+$/.test(host) ? host : `${host}/v1`}/messages`;
}
