"use client";

import Link from "next/link";
import type { ActionLogEntry, LlmFallback, LlmSource, Severity } from "@/lib/types";

export function BackLink({ href, label }: { href: string; label: string }) {
  return (
    <Link
      href={href}
      className="inline-flex items-center gap-1.5 text-[13px] text-mute transition-colors hover:text-cream-2"
    >
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M8.5 3 4.5 7l4 4" />
      </svg>
      {label}
    </Link>
  );
}

const SEVERITY: Record<Severity, { color: string; word: string }> = {
  none: { color: "var(--color-sage)", word: "healthy" },
  amber: { color: "var(--color-amber)", word: "elevated" },
  orange: { color: "var(--color-alert-orange)", word: "high" },
  red: { color: "var(--color-alert-red)", word: "critical" },
};

export function SeverityChip({ severity, pct }: { severity: Severity; pct: number }) {
  const s = SEVERITY[severity];
  return (
    <span
      className="inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[12.5px]"
      style={{
        borderColor: `color-mix(in srgb, ${s.color} 35%, transparent)`,
        color: s.color,
        background: `color-mix(in srgb, ${s.color} 9%, transparent)`,
      }}
    >
      <span
        aria-hidden
        className={`inline-block h-1.5 w-1.5 rounded-full ${severity === "red" ? "pulse-dot" : ""}`}
        style={{ background: s.color }}
      />
      {pct}% utilisation — {s.word}
    </span>
  );
}

const PROVIDER_NAME: Record<Exclude<LlmSource, "template">, string> = {
  groq: "Groq",
  gemini: "Gemini",
  ollama: "local Ollama",
  frontier: "frontier API",
};

/** "llama-3.3-70b-versatile" → "Llama 3.3 70B"; "gemini-2.5-flash" → "Gemini 2.5 Flash". */
export function prettyModel(model: string): string {
  const m = model.split("/").pop() ?? model;
  const llama = m.match(/llama-?(\d+(?:\.\d+)?)-(\d+)b/i);
  if (llama) return `Llama ${llama[1]} ${llama[2]}B`;
  const oss = m.match(/^gpt-oss-(\d+)b$/i);
  if (oss) return `GPT-OSS ${oss[1]}B`;
  if (/^gemini-/i.test(m)) {
    return m
      .split("-")
      .map((w) => (/^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
      .join(" ")
      .replace(/Flash Lite/, "Flash-Lite");
  }
  return m
    .replace(/-(versatile|instruct|latest|preview)$/i, "")
    .split("-")
    .map((w) => (/^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

const FALLBACK_NOTE: Record<LlmFallback, string> = {
  "no-provider": "no model configured",
  "provider-error": "model unavailable, fell back",
  guard: "model answer failed the number check",
  timeout: "model too slow, fell back",
};

/** One provenance line for any words on screen: live model, or which template and why. */
export function provenanceLabel(
  source: LlmSource | "canned",
  model?: string,
  fallback?: LlmFallback
): string {
  if (source === "template" || source === "canned") {
    const kind = source === "canned" ? "grounded template" : "templated copy";
    return fallback ? `${kind} · ${FALLBACK_NOTE[fallback]}` : kind;
  }
  const name = model ? prettyModel(model) : "open model";
  return `${name} via ${PROVIDER_NAME[source] ?? source}`;
}

/** Small provenance chip: where did these words come from? */
export function WordsBadge({
  source,
  model,
  fallback,
}: {
  source: LlmSource;
  model?: string;
  fallback?: LlmFallback;
}) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[11.5px] italic text-faint">
      <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" aria-hidden>
        <path d="M2 9.5c1.8-.4 2.4-1.6 2.6-2.8A2.6 2.6 0 1 1 7 9c-1 .9-2.8 1-5 .5Z" />
      </svg>
      words from {provenanceLabel(source, model, fallback)}
    </span>
  );
}

const LOG_DOT: Record<ActionLogEntry["type"], string> = {
  paydown: "var(--color-gold)",
  "auto-paydown": "var(--color-gold)",
  "scheduled-paydown": "var(--color-gold)",
  "limit-increase": "var(--color-sage)",
  "autopay-arm": "var(--color-sage)",
  "autopay-payment": "var(--color-gold)",
  "policy-deny": "var(--color-alert-red)",
  "settings-change": "var(--color-faint)",
  consent: "var(--color-sage)",
  setup: "var(--color-gold)",
};

const LOG_TITLE: Record<ActionLogEntry["type"], string> = {
  paydown: "Moved money to your card",
  "auto-paydown": "Guardian acted on its own",
  "scheduled-paydown": "Scheduled a payment",
  "limit-increase": "Limit increase requested",
  "autopay-arm": "Autopay armed",
  "autopay-payment": "Autopay paid your bill",
  "policy-deny": "Guardrail blocked an action",
  "settings-change": "Settings updated",
  consent: "Bank consent",
  setup: "Guardian set up",
};

export function ActionLog({ entries }: { entries: ActionLogEntry[] }) {
  if (entries.length === 0) {
    return (
      <div className="card px-5 py-6 text-center">
        <p className="serif text-[17px] text-cream-2">Nothing yet.</p>
        <p className="mx-auto mt-1.5 max-w-[26ch] text-[13px] leading-relaxed text-mute">
          When your Guardian acts — or a guardrail blocks it — every move lands
          here in plain words.
        </p>
      </div>
    );
  }
  return (
    <ol className="flex flex-col">
      {entries.map((e, i) => (
        <li key={e.id} className="relative flex gap-3.5 pb-5 last:pb-0">
          {/* timeline spine */}
          {i < entries.length - 1 && (
            <span
              aria-hidden
              className="absolute left-[4.5px] top-4 h-full w-px"
              style={{ background: "var(--hairline)" }}
            />
          )}
          <span
            aria-hidden
            className="relative mt-1.5 inline-block h-2.5 w-2.5 shrink-0 rounded-full"
            style={{ background: LOG_DOT[e.type] }}
          />
          <div>
            <p className="text-[13px] text-cream">
              {LOG_TITLE[e.type]}
              <span className="ml-2 text-[12px] text-faint">{e.date}</span>
            </p>
            <p className="mt-0.5 text-[13px] leading-relaxed text-mute">{e.note}</p>
            {e.receipt && (
              <p className="mt-1 inline-flex items-center gap-1.5 rounded-md border border-(--hairline) px-1.5 py-0.5 font-mono text-[10.5px] text-faint">
                <span
                  aria-hidden
                  className="inline-block h-1.5 w-1.5 rounded-full"
                  style={{ background: e.receipt.provider === "razorpay-test" ? "var(--color-sage)" : "var(--color-faint)" }}
                />
                {e.receipt.provider === "razorpay-test" ? "Razorpay test" : "simulated"} · {e.receipt.id}
              </p>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}

export function Spinner() {
  return (
    <svg className="animate-spin" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
      <path d="M14.5 8A6.5 6.5 0 0 0 8 1.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}
