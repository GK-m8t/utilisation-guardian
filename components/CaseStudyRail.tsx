"use client";

import { useState } from "react";
import { useGuardian } from "./GuardianProvider";
import { provenanceLabel } from "./ui";

/**
 * Desktop-only side rail: the demo narrating its own architecture, live.
 * Layer 1 shows the numbers the rules engine computed; layer 2 shows where
 * the words came from; layer 3 shows the checks the last action ran through.
 */
export function CaseStudyRail() {
  const { state, facts, lastVerdict, lastSource, lastModel, lastFallback, lastChatTrace, updateSettings } =
    useGuardian();
  const [switching, setSwitching] = useState(false);

  if (!facts || !state) return null;

  const sourceLabel =
    lastSource === null
      ? "waiting for the first answer — ask something in the Ask tab"
      : provenanceLabel(lastSource, lastModel ?? undefined, lastFallback ?? undefined);

  return (
    <aside className="sticky top-0 hidden max-h-dvh w-[320px] shrink-0 flex-col justify-center gap-5 py-10 xl:flex">
      <p className="lbl">How this prototype is built</p>
      <h2 className="serif text-[22px] leading-snug text-cream">
        Three layers, one boundary: the model explains, the rules decide.
      </h2>

      {/* scenario switch — the multi-obligation planning lives in Real life */}
      <div className="flex items-center justify-between gap-3 rounded-2xl border border-(--hairline) px-4 py-2.5">
        <p className="text-[12px] leading-snug text-mute">
          {state.scenario === "simple"
            ? "One card. Try Real life for two cards + an EMI competing for the same cash."
            : "Real life: two cards and an EMI compete for the same cash."}
        </p>
        <div className="flex shrink-0 rounded-lg border border-(--hairline) p-0.5" role="radiogroup" aria-label="Demo scenario">
          {(["simple", "messy"] as const).map((sc) => (
            <button
              key={sc}
              role="radio"
              aria-checked={state.scenario === sc}
              disabled={switching}
              onClick={async () => {
                if (state.scenario === sc) return;
                setSwitching(true);
                try {
                  await updateSettings({ scenario: sc });
                } finally {
                  setSwitching(false);
                }
              }}
              className={`rounded-md px-2 py-1 text-[11px] transition-colors ${state.scenario === sc ? "bg-ink-4 text-gold" : "text-faint hover:text-cream-2"}`}
            >
              {sc === "simple" ? "One card" : "Real life"}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <section className="card p-4">
          <h3 className="text-[13px] font-medium text-cream">
            1 — Rules engine <span className="text-faint">deterministic</span>
          </h3>
          <p className="mt-1.5 text-[12.5px] leading-relaxed text-mute">
            Owns every number on screen: utilisation{" "}
            <span className="text-cream-2">{facts.display.utilisation}</span>, paydown
            to 30% <span className="text-cream-2">{facts.display.paydownTo30}</span>,
            safe amount <span className="text-cream-2">{facts.display.affordableNow}</span>
            {facts.splitRequired && (
              <>
                {" "}
                + <span className="text-cream-2">{facts.display.shortfall}</span>{" "}
                scheduled
              </>
            )}
            . The model never does arithmetic.
          </p>
        </section>

        <section className="card p-4">
          <h3 className="text-[13px] font-medium text-cream">
            2 — Language layer <span className="text-faint">LLM, swappable</span>
          </h3>
          <p className="mt-1.5 text-[12.5px] leading-relaxed text-mute">
            Turns facts into plain words and orchestrates chat — but knows no
            numbers itself. Current source:{" "}
            <span className="text-gold">{sourceLabel}</span>. Open-model-first by
            design — cost at scale and RBI data locality.
          </p>
          {lastChatTrace && (
            <div className="mt-2 border-t border-(--hairline) pt-2">
              <p className="text-[11px] italic text-faint">last chat answer grounded via:</p>
              <p className="mt-0.5 text-[11.5px] leading-relaxed text-cream-2">
                {lastChatTrace.map((t) => t.tool).join(" → ")}
              </p>
            </div>
          )}
        </section>

        <section className="card p-4">
          <h3 className="text-[13px] font-medium text-cream">
            3 — Policy gate <span className="text-faint">before any action</span>
          </h3>
          {lastVerdict ? (
            <ul className="mt-2 flex flex-col gap-1.5">
              {lastVerdict.checks.map((c) => (
                <li key={c.name} className="flex items-start gap-2 text-[12.5px]">
                  <span
                    aria-hidden
                    className="mt-1 inline-block h-2 w-2 shrink-0 rounded-full"
                    style={{
                      background: c.pass
                        ? "var(--color-sage)"
                        : "var(--color-alert-red)",
                    }}
                  />
                  <span className="text-mute">
                    <span className="text-cream-2">{c.name}.</span> {c.detail}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-mute">
              No action attempted yet. When one is, every consent, buffer and cap
              check it passed (or failed) appears here.
            </p>
          )}
        </section>
      </div>

      <p className="text-[12px] italic leading-relaxed text-faint">
        “Use the model for what it’s good at — language, empathy, explanation — and
        rules for what it must never get wrong: financial math, thresholds,
        actions. That boundary is the product design.”
      </p>
    </aside>
  );
}
