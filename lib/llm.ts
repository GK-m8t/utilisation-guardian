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
 * Provider-agnostic. LLM_PROVIDER picks the first provider; any other
 * provider with a key configured becomes a fallback, tried in order:
 *   "groq"     — Groq (GROQ_API_KEY), default Llama 3.3 70B. Open model, fast.
 *   "gemini"   — Google Gemini (GEMINI_API_KEY), OpenAI-compatible endpoint
 *   "ollama"   — local open model (keyless, offline)
 *   "frontier" — Anthropic (ANTHROPIC_API_KEY) or OpenAI (OPENAI_API_KEY)
 *   unset      — auto: groq if its key is set, then gemini; else template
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

interface CallOpts {
  maxTokens: number;
  temperature: number;
  /** ask for a single JSON object (chat tool protocol) where supported */
  json?: boolean;
}

const GROQ_DEFAULT_MODEL = "llama-3.3-70b-versatile";
const GEMINI_DEFAULT_MODEL = "gemini-2.5-flash";

function geminiKey(): string | undefined {
  return process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
}

/** The model id a provider will use — for provenance labels and diagnostics. */
export function modelFor(provider: Provider): string {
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

const PROVIDERS: Provider[] = ["groq", "gemini", "ollama", "frontier"];

/**
 * Ordered provider chain. An explicit LLM_PROVIDER goes first; every other
 * keyed cloud provider (groq, gemini) follows as a fallback. With nothing
 * set, auto-detect from whichever key exists. Empty chain → template.
 */
export function resolveProviders(): Provider[] {
  const explicit = process.env.LLM_PROVIDER as LlmSource | undefined;
  if (explicit === "template") return [];
  const chain: Provider[] = [];
  if (explicit && PROVIDERS.includes(explicit as Provider)) chain.push(explicit as Provider);
  for (const p of ["groq", "gemini"] as const) {
    if (!chain.includes(p) && keyPresent(p)) chain.push(p);
  }
  return chain;
}

async function callOpenAICompatible(
  url: string,
  key: string,
  model: string,
  messages: ProviderMessage[],
  opts: CallOpts,
  extra: Record<string, unknown> = {}
): Promise<string> {
  const res = await timedFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model,
      messages,
      max_tokens: opts.maxTokens,
      temperature: opts.temperature,
      ...(opts.json ? { response_format: { type: "json_object" } } : {}),
      ...extra,
    }),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`${new URL(url).host} ${res.status}${detail ? `: ${detail}` : ""}`);
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? "";
}

function callGroq(messages: ProviderMessage[], opts: CallOpts): Promise<string> {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error("GROQ_API_KEY missing");
  return callOpenAICompatible(
    "https://api.groq.com/openai/v1/chat/completions",
    key,
    modelFor("groq"),
    messages,
    opts
  );
}

function callGemini(messages: ProviderMessage[], opts: CallOpts): Promise<string> {
  const key = geminiKey();
  if (!key) throw new Error("GEMINI_API_KEY missing");
  const model = modelFor("gemini");
  // 2.5-series models think by default; this short-form workload doesn't
  // need it, and thinking time eats the timeout budget.
  const extra = model.startsWith("gemini-2.5") ? { reasoning_effort: "none" } : {};
  return callOpenAICompatible(
    "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    key,
    model,
    messages,
    opts,
    extra
  );
}

async function callOllama(messages: ProviderMessage[], opts: CallOpts): Promise<string> {
  const base = process.env.OLLAMA_BASE_URL || "http://localhost:11434";
  const res = await timedFetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: modelFor("ollama"),
      messages,
      stream: false,
      ...(opts.json ? { format: "json" } : {}),
      options: { temperature: opts.temperature, num_predict: opts.maxTokens },
    }),
  });
  if (!res.ok) throw new Error(`ollama ${res.status}`);
  const data = await res.json();
  return data.message?.content ?? "";
}

async function callFrontier(messages: ProviderMessage[], opts: CallOpts): Promise<string> {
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
        model: modelFor("frontier"),
        max_tokens: opts.maxTokens,
        temperature: opts.temperature,
        system: system || undefined,
        messages: rest,
      }),
    });
    if (!res.ok) throw new Error(`anthropic ${res.status}`);
    const data = await res.json();
    return data.content?.[0]?.text ?? "";
  }
  if (process.env.OPENAI_API_KEY) {
    return callOpenAICompatible(
      "https://api.openai.com/v1/chat/completions",
      process.env.OPENAI_API_KEY,
      modelFor("frontier"),
      messages,
      opts
    );
  }
  throw new Error("no frontier key configured");
}

function callProvider(provider: Provider, messages: ProviderMessage[], opts: CallOpts): Promise<string> {
  switch (provider) {
    case "groq":
      return callGroq(messages, opts);
    case "gemini":
      return callGemini(messages, opts);
    case "ollama":
      return callOllama(messages, opts);
    case "frontier":
      return callFrontier(messages, opts);
  }
}

export interface RawChatResult {
  text: string;
  source: Provider;
  model: string;
}

/**
 * One raw model call, walking the provider chain until one answers.
 * Returns null when no provider is configured — callers degrade gracefully
 * (template / canned). Throws only when EVERY configured provider failed.
 * Reasoning <think> blocks are always stripped.
 */
export async function rawChat(
  messages: ProviderMessage[],
  maxTokens = 400,
  temperature = 0.4,
  json = false
): Promise<RawChatResult | null> {
  const chain = resolveProviders();
  if (chain.length === 0) return null;
  let lastErr: unknown;
  for (const provider of chain) {
    try {
      const text = await callProvider(provider, messages, { maxTokens, temperature, json });
      return {
        text: text.replace(/<think>[\s\S]*?<\/think>/g, "").trim(),
        source: provider,
        model: modelFor(provider),
      };
    } catch (err) {
      lastErr = err;
      console.warn(`[llm] ${provider} failed:`, err instanceof Error ? err.message : err);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** One minimal live call to a provider, for /api/llm-status?probe=1. */
export async function probeProvider(provider: Provider): Promise<{ ok: boolean; detail: string }> {
  if (!keyPresent(provider)) return { ok: false, detail: `${provider}: key missing` };
  try {
    const text = await callProvider(
      provider,
      [{ role: "user", content: "Reply with the single word: ok" }],
      { maxTokens: 5, temperature: 0 }
    );
    return { ok: true, detail: `${provider} responded (${JSON.stringify(text.trim().slice(0, 20))})` };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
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
    const result = await rawChat([{ role: "user", content: systemPrompt(facts, kind) }], 300);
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
