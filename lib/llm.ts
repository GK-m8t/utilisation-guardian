import type { ExplainKind, Explanation, GuardianFacts, LlmSource } from "./types";

/**
 * LAYER 2 — LLM (LANGUAGE ONLY).
 *
 * Takes the rules engine's structured facts and produces the plain-language,
 * first-time-user-friendly explanation. It EXPLAINS numbers; it never invents
 * or computes them — every figure it may mention arrives pre-formatted in
 * `facts.display`, and a post-generation guard discards any response that
 * contains a number we didn't supply.
 *
 * Provider-agnostic, as an ordered fallback chain (see resolveChain):
 *   1. Gemini 4 Hydrogen      (GEMINI_API_KEY, OpenAI-compatible endpoint)
 *   2. Groq GPT-OSS 120B      (GROQ_API_KEY — open-weight, Apache-2.0)
 *   3. Gemini 3.5 Flash-Lite  (same Gemini key)
 *   then the deterministic template. Entries without a key are skipped;
 *   entries that 429 or refuse the model cool down instead of being retried
 *   on every call. LLM_CHAIN reorders; LLM_PROVIDER=ollama|frontier prepends
 *   a local / frontier model; LLM_PROVIDER=template forces templates.
 *
 * Production intent: a small self-hosted open model for this high-volume
 * vernacular explanation workload (cost at scale + PII / RBI data
 * localisation); a frontier API is only a fallback for rare hard cases.
 * Any failure, timeout or unsafe output falls back to the template —
 * the app never blocks on the LLM.
 */

const TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS) || 12_000;

// ---------------------------------------------------------------------------
// Deterministic templates — the zero-setup fallback AND the style anchor
// handed to whichever model runs. All numbers are interpolated from the
// rules engine's pre-formatted display strings.
// ---------------------------------------------------------------------------

function template(facts: GuardianFacts, kind: ExplainKind): string {
  const d = facts.display;
  switch (kind) {
    case "alert":
      return `Action needed before ${d.statementDate} — you’re using ${d.utilisation} of your ${d.limit} limit, and your statement cuts in ${d.daysUntilStatement}.`;

    case "recommendation": {
      if (!facts.bankDataAvailable) {
        return `Your statement cuts in ${d.daysUntilStatement} and you’re using ${d.utilisation} of your limit — the bureau records that snapshot even if you pay in full later, which can cost you ${d.scoreImpactBand} (an estimate, not a promise). Getting under 30% means paying ${d.paydownTo30}. I can’t see your bank balance right now, so I won’t suggest moving money on a guess — reconnect your bank and I’ll work out a safe amount.`;
      }
      if (facts.affordableNow <= 0) {
        return `Your statement cuts in ${d.daysUntilStatement} and you’re using ${d.utilisation} of your limit — the bureau records that snapshot even if you pay in full later, which can cost you ${d.scoreImpactBand} (an estimate, not a promise). Getting under 30% means paying ${d.paydownTo30}, but right now everything in your bank is spoken for by your ${d.safetyBuffer} essentials cushion — so I won’t suggest moving money you need to live on. The moment salary lands, I’ll flag the safe amount.`;
      }
      if (!facts.splitRequired) {
        return `Your statement cuts in ${d.daysUntilStatement}. You’re using ${d.utilisation} of your limit, and the bureau records that snapshot even though you’ll pay it off later — that can cost you ${d.scoreImpactBand} (an estimate, not a promise). Paying ${d.paydownTo30} now gets you under 30% and keeps your ${d.safetyBuffer} cushion intact. Want me to do it?`;
      }
      return `Your statement cuts in ${d.daysUntilStatement}. You’re using ${d.utilisation} of your limit, and the bureau records that snapshot even though you’ll pay it off later — that can cost you ${d.scoreImpactBand} (an estimate, not a promise). To get under 30% you’d pay ${d.paydownTo30}, but I’d only move ${d.affordableNow} now so you keep a ${d.safetyBuffer} cushion for essentials, then ${d.shortfall} on ${d.dueDate} with your due amount. Want me to do the ${d.affordableNow} now?`;
    }

    case "action-summary":
      return `Moved ${d.affordableNow} to your card to protect your score before the ${d.statementDate} statement. Utilisation ${d.utilisation} → ${d.utilisationAfterNow}.${
        facts.splitRequired
          ? ` Scheduled ${d.shortfall} for ${d.dueDate} with your due amount.`
          : ""
      } Your ${d.safetyBuffer} essentials cushion stayed untouched.`;

    case "out-of-scope":
      return `I’m your credit guardian, not a general assistant — I only help protect your credit score and card health. For this one, try a general app. Anything utilisation-related, I’m on it.`;
  }
}

// ---------------------------------------------------------------------------
// Number guard: the model may only repeat numbers we supplied. If a response
// contains ANY numeric token not present in the facts, we discard it and
// serve the template instead. This makes "the LLM never does arithmetic"
// enforced, not just prompted.
// ---------------------------------------------------------------------------

function allowedNumbers(facts: GuardianFacts): Set<string> {
  const allowed = new Set<string>(["30", "100"]); // the 30% rule; percentages
  const add = (v: unknown) => {
    for (const m of String(v).matchAll(/\d[\d,]*/g)) {
      allowed.add(m[0].replaceAll(",", ""));
    }
  };
  Object.values(facts.display).forEach(add);
  [
    facts.utilisationPct,
    facts.daysUntilStatement,
    facts.scoreCurrent,
    facts.scoreImpactBand,
    facts.projected.utilisationAfterNowPct,
    facts.projected.utilisationAfterFullPct,
    facts.limitIncrease.utilisationAtNewLimitPct,
    facts.statementDate,
    facts.dueDate,
  ].forEach(add);
  return allowed;
}

export function violatesNumberGuard(text: string, facts: GuardianFacts): boolean {
  const allowed = allowedNumbers(facts);
  for (const m of text.matchAll(/\d[\d,]*/g)) {
    if (!allowed.has(m[0].replaceAll(",", ""))) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Provider adapters — plain fetch, no SDKs, one interface.
// ---------------------------------------------------------------------------

function systemPrompt(facts: GuardianFacts, kind: ExplainKind): string {
  return [
    "You are Utilisation Guardian, a warm, plain-English credit copilot for a first-time Indian cardholder.",
    "HARD RULES:",
    "- Use ONLY the numbers in FACTS, verbatim as formatted. NEVER calculate, convert, or invent a number.",
    "- The score impact is a directional estimate — say so; never promise score outcomes.",
    "- A credit-limit increase is NOT extra money to spend; if you mention it, say exactly that.",
    "- No financial jargon. Under 120 words. No markdown, plain sentences.",
    `TASK: rewrite the REFERENCE text in your own warmer words (same meaning, same numbers) for: ${kind}.`,
    `FACTS: ${JSON.stringify(facts.display)}`,
    `REFERENCE: ${template(facts, kind)}`,
  ].join("\n");
}

async function timedFetch(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export interface ProviderMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

type Provider = Exclude<LlmSource, "template">;

/** One step of the fallback chain: a provider AND the model to ask. */
export interface ChainEntry {
  provider: Provider;
  model: string;
}

interface CallOpts {
  maxTokens: number;
  temperature: number;
  /** ask for a single JSON object (chat tool protocol) where supported */
  json?: boolean;
}

// Current IDs per the official model pages (checked Dec 2026):
// Groq retired llama-3.3-70b-versatile for free/developer keys (Aug 2026);
// Google deprecated gemini-2.5-flash and recommends Hydrogen / 3.5 Flash-Lite.
const GROQ_DEFAULT_MODEL = "openai/gpt-oss-120b";
const GEMINI_DEFAULT_MODEL = "gemini-4-hydrogen";
const GEMINI_FALLBACK_DEFAULT = "gemini-3.5-flash-lite";

const PROVIDERS: Provider[] = ["groq", "gemini", "ollama", "frontier"];

function geminiKey(): string | undefined {
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
}

export function keyPresent(provider: Provider): boolean {
  switch (provider) {
    case "groq":
      return Boolean(process.env.GROQ_API_KEY);
    case "gemini":
      return Boolean(geminiKey());
    case "ollama":
      return true; // keyless
    case "frontier":
      return Boolean(process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY);
  }
}

function defaultModel(provider: Provider): string {
  switch (provider) {
    case "groq":
      return process.env.GROQ_MODEL || GROQ_DEFAULT_MODEL;
    case "gemini":
      return process.env.GEMINI_MODEL || GEMINI_DEFAULT_MODEL;
    case "ollama":
      return process.env.OLLAMA_MODEL || "llama3.2";
    case "frontier":
      return process.env.ANTHROPIC_API_KEY
        ? process.env.ANTHROPIC_MODEL || "claude-haiku-4-5-20251001"
        : process.env.OPENAI_MODEL || "gpt-4o-mini";
  }
}

// ---- cooldowns: don't pay a doomed round trip on every call ----------------
// Keyed by provider+model, in module memory (per serverless instance).

const cooldownUntil = new Map<string, number>();
const entryKey = (e: ChainEntry) => `${e.provider}:${e.model}`;

export function cooldownRemainingSec(e: ChainEntry): number {
  return Math.max(0, Math.ceil(((cooldownUntil.get(entryKey(e)) ?? 0) - Date.now()) / 1000));
}

class ProviderError extends Error {
  readonly status?: number;
  readonly retryAfterSec?: number;
  constructor(message: string, status?: number, retryAfterSec?: number) {
    super(message);
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

// 400s that won't fix themselves on retry: model refused/retired, or a bad key
// (Gemini reports an invalid key as 400 "Please pass a valid API key").
const UNAVAILABLE = /not (found|available|supported|allowed)|no longer (available|supported)|does not exist|decommission|deprecat|permission|not have access|free tier|valid api key|api key not valid|API_KEY_INVALID/i;

function coolDown(e: ChainEntry, err: unknown): void {
  if (!(err instanceof ProviderError) || err.status === undefined) return; // timeouts: retry next call
  let seconds = 0;
  if (err.status === 429) seconds = err.retryAfterSec ?? 30;
  else if (err.status === 401 || err.status === 403 || err.status === 404) seconds = 600;
  else if (err.status === 400 && UNAVAILABLE.test(err.message)) seconds = 600;
  if (seconds > 0) {
    cooldownUntil.set(entryKey(e), Date.now() + seconds * 1000);
    console.warn(`[llm] ${entryKey(e)} cooling down for ${seconds}s`);
  }
}

/**
 * The ordered fallback chain. Default:
 *   Gemini 4 Hydrogen → Groq GPT-OSS 120B → Gemini 3.5 Flash-Lite
 * Override the order with LLM_CHAIN="gemini:gemini-4-hydrogen,groq:openai/gpt-oss-120b,…".
 * LLM_PROVIDER=template forces templates; ollama/frontier are prepended.
 * Entries without a key are dropped; cooling entries too unless asked.
 */
export function resolveChain(opts: { includeCooling?: boolean } = {}): ChainEntry[] {
  const explicit = process.env.LLM_PROVIDER as LlmSource | undefined;
  if (explicit === "template") return [];

  let entries: ChainEntry[];
  if (process.env.LLM_CHAIN) {
    entries = process.env.LLM_CHAIN.split(",")
      .map((raw) => raw.trim())
      .filter(Boolean)
      .map((raw) => {
        const i = raw.indexOf(":");
        const provider = (i === -1 ? raw : raw.slice(0, i)) as Provider;
        const model = i === -1 ? "" : raw.slice(i + 1);
        return { provider, model: model || (PROVIDERS.includes(provider) ? defaultModel(provider) : "") };
      })
      .filter((e) => PROVIDERS.includes(e.provider) && e.model);
  } else {
    entries = [
      { provider: "gemini", model: defaultModel("gemini") },
      { provider: "groq", model: defaultModel("groq") },
      { provider: "gemini", model: process.env.GEMINI_FALLBACK_MODEL || GEMINI_FALLBACK_DEFAULT },
    ];
  }
  if (explicit === "ollama" || explicit === "frontier") {
    entries.unshift({ provider: explicit, model: defaultModel(explicit) });
  }

  const seen = new Set<string>();
  return entries.filter((e) => {
    const k = entryKey(e);
    if (seen.has(k) || !keyPresent(e.provider)) return false;
    seen.add(k);
    return opts.includeCooling || cooldownRemainingSec(e) === 0;
  });
}

// ---- provider calls ---------------------------------------------------------

async function callOpenAICompatible(
  url: string,
  key: string,
  model: string,
  messages: ProviderMessage[],
  opts: CallOpts,
  extra: Record<string, unknown> = {},
  tokensParam: "max_tokens" | "max_completion_tokens" = "max_tokens"
): Promise<string> {
  const res = await timedFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      messages,
      [tokensParam]: opts.maxTokens,
      temperature: opts.temperature,
      ...(opts.json ? { response_format: { type: "json_object" } } : {}),
      ...extra,
    }),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 240);
    const retryAfter = Number(res.headers.get("retry-after"));
    throw new ProviderError(
      `${new URL(url).host} ${res.status}${detail ? `: ${detail}` : ""}`,
      res.status,
      Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : undefined
    );
  }
  const data = await res.json();
  const choice = data.choices?.[0];
  const text: string = choice?.message?.content ?? "";
  if (!text.trim()) {
    // Reasoning models spend output tokens thinking; if they run out first
    // the answer is empty. Fail over instead of handing back nothing.
    throw new Error(
      choice?.finish_reason === "length"
        ? `${model}: empty content — reasoning consumed the token budget (finish_reason: length)`
        : `${model}: empty content (finish_reason: ${choice?.finish_reason ?? "unknown"})`
    );
  }
  return text;
}

function callGroq(model: string, messages: ProviderMessage[], opts: CallOpts): Promise<string> {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error("GROQ_API_KEY missing");
  // gpt-oss is a reasoning model: keep thinking short and out of the reply.
  // (Groq: reasoning_effort low|medium|high; include_reasoning drops the
  // `reasoning` field. reasoning_format is unsupported on gpt-oss.)
  const extra = model.startsWith("openai/gpt-oss")
    ? { reasoning_effort: "low", include_reasoning: false }
    : {};
  return callOpenAICompatible(
    "https://api.groq.com/openai/v1/chat/completions",
    key,
    model,
    messages,
    opts,
    extra,
    "max_completion_tokens"
  );
}

const EFFORTS = ["minimal", "low", "medium", "high"] as const;

/**
 * Gemini thinking level via the OpenAI-compatible `reasoning_effort`.
 * 2.5: "none" turns thinking off. Gemini 3/4 can't turn it off; we default
 * to the lightest level the family supports (Gemini 4 maps minimal → low;
 * 3.8 Flash and Pro models have no minimal). GEMINI_REASONING_EFFORT
 * overrides for 3.x/4 — e.g. "medium" to A/B answer quality.
 */
function geminiEffort(model: string): string {
  if (model.startsWith("gemini-2.5")) return "none";
  const noMinimal = /^gemini-4|^gemini-3\.8|pro/.test(model);
  const override = process.env.GEMINI_REASONING_EFFORT as (typeof EFFORTS)[number] | undefined;
  if (override && EFFORTS.includes(override)) {
    return override === "minimal" && noMinimal ? "low" : override;
  }
  return noMinimal ? "low" : "minimal";
}

function callGemini(model: string, messages: ProviderMessage[], opts: CallOpts): Promise<string> {
  const key = geminiKey();
  if (!key) throw new Error("GEMINI_API_KEY missing");
  // json_object isn't documented for Gemini's OpenAI-compatible endpoint, so
  // we don't request it; parseModelTurn() extracts the JSON from plain text.
  return callOpenAICompatible(
    "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    key,
    model,
    messages,
    { ...opts, json: false },
    { reasoning_effort: geminiEffort(model) }
  );
}

async function callOllama(model: string, messages: ProviderMessage[], opts: CallOpts): Promise<string> {
  const base = process.env.OLLAMA_BASE_URL || "http://localhost:11434";
  const res = await timedFetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages,
      stream: false,
      ...(opts.json ? { format: "json" } : {}),
      options: { temperature: opts.temperature, num_predict: opts.maxTokens },
    }),
  });
  if (!res.ok) throw new ProviderError(`ollama ${res.status}`, res.status);
  const data = await res.json();
  return data.message?.content ?? "";
}

async function callFrontier(model: string, messages: ProviderMessage[], opts: CallOpts): Promise<string> {
  if (process.env.ANTHROPIC_API_KEY) {
    // Anthropic takes the system prompt as a top-level param.
    const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    const rest = messages.filter((m) => m.role !== "system");
    const res = await timedFetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: opts.maxTokens,
        temperature: opts.temperature,
        system: system || undefined,
        messages: rest,
      }),
    });
    if (!res.ok) throw new ProviderError(`anthropic ${res.status}`, res.status);
    const data = await res.json();
    return data.content?.[0]?.text ?? "";
  }
  if (process.env.OPENAI_API_KEY) {
    return callOpenAICompatible("https://api.openai.com/v1/chat/completions", process.env.OPENAI_API_KEY, model, messages, opts);
  }
  throw new Error("no frontier key configured");
}

function callEntry(e: ChainEntry, messages: ProviderMessage[], opts: CallOpts): Promise<string> {
  switch (e.provider) {
    case "groq":
      return callGroq(e.model, messages, opts);
    case "gemini":
      return callGemini(e.model, messages, opts);
    case "ollama":
      return callOllama(e.model, messages, opts);
    case "frontier":
      return callFrontier(e.model, messages, opts);
  }
}

export interface RawChatResult {
  text: string;
  source: Provider;
  model: string;
}

/**
 * One raw model call, walking the chain until an entry answers.
 * Returns null when no provider is configured — callers degrade gracefully
 * (template / canned). Throws when every configured entry failed or is
 * cooling down. Reasoning <think> blocks are always stripped.
 */
export async function rawChat(
  messages: ProviderMessage[],
  maxTokens = 400,
  temperature = 0.4,
  json = false
): Promise<RawChatResult | null> {
  const chain = resolveChain();
  if (chain.length === 0) {
    if (resolveChain({ includeCooling: true }).length === 0) return null; // nothing configured
    throw new Error("every configured model is cooling down after errors/rate limits");
  }
  let lastErr: unknown;
  for (const entry of chain) {
    try {
      const text = await callEntry(entry, messages, { maxTokens, temperature, json });
      return {
        text: text.replace(/<think>[\s\S]*?<\/think>/g, "").trim(),
        source: entry.provider,
        model: entry.model,
      };
    } catch (err) {
      lastErr = err;
      coolDown(entry, err);
      console.warn(`[llm] ${entryKey(entry)} failed:`, err instanceof Error ? err.message : err);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/**
 * One realistic live call to a chain entry, for /api/llm-status?probe=1.
 * Uses a reasoning-sized budget: a 5-token probe could "pass" while every
 * real call came back empty. Ignores cooldowns (that's what it's checking).
 */
export async function probeEntry(e: ChainEntry): Promise<{ ok: boolean; detail: string; ms: number }> {
  const t0 = Date.now();
  try {
    const text = await callEntry(e, [{ role: "user", content: "Reply with the single word: ok" }], {
      maxTokens: 200,
      temperature: 0,
    });
    return { ok: true, detail: `responded ${JSON.stringify(text.trim().slice(0, 20))}`, ms: Date.now() - t0 };
  } catch (err) {
    coolDown(e, err);
    return { ok: false, detail: err instanceof Error ? err.message : String(err), ms: Date.now() - t0 };
  }
}

// ---------------------------------------------------------------------------
// The single public entry point.
// ---------------------------------------------------------------------------

export async function explain(
  facts: GuardianFacts,
  kind: ExplainKind
): Promise<Explanation> {
  // Out-of-scope requests are refused cheaply — no provider call, no tokens.
  if (kind === "out-of-scope") {
    return { text: template(facts, kind), source: "template" };
  }

  const fallback = (reason: Explanation["fallback"]): Explanation => ({
    text: template(facts, kind),
    source: "template",
    fallback: reason,
  });

  try {
    const result = await rawChat([{ role: "user", content: systemPrompt(facts, kind) }], 800);
    if (!result) return fallback("no-provider");
    const { text, source, model } = result;
    // Guard: empty, rambling, or containing numbers we didn't supply → template.
    if (!text || text.length > 900 || violatesNumberGuard(text, facts)) {
      console.warn(
        `[llm] ${source} response discarded by output guard (empty/too long/unsupplied number) — serving template`
      );
      return fallback("guard");
    }
    return { text, source, model };
  } catch (err) {
    // Never block the product on the model — but say why in the server logs.
    console.warn(
      `[llm] provider call failed — serving template:`,
      err instanceof Error ? err.message : err
    );
    return fallback("provider-error");
  }
}
