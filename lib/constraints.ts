import type { ChatMessage } from "./types";

/**
 * CONVERSATION CONSTRAINTS — deterministic, not model memory.
 *
 * Users state constraints mid-conversation ("I need ₹10k for rent", "I also
 * have a phone EMI of ₹3,000") and expect them to hold on every later turn.
 * We extract them from ALL user turns with plain rules and hand them to the
 * tools, so the plan honours them even when the model forgets to pass them
 * (and in the no-model canned path, where there is no model at all).
 */

export interface Reserve {
  amount: number;
  reason: string;
}

export interface ExtraObligation {
  name: string;
  amount: number;
}

export interface Constraints {
  reserves: Reserve[];
  obligations: ExtraObligation[];
  /** the LATEST user turn mentioned a bill without an amount → ask for it */
  missingAmountFor?: string;
}

export const NO_CONSTRAINTS: Constraints = { reserves: [], obligations: [] };

const AMOUNT = /₹\s?(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|lakh)?\b|\b(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|lakh)\b|\b(\d{1,3}(?:,\d{2,3})+|\d{4,})\b(?!\s*%)/gi;

function toRupees(num: string, unit?: string): number {
  const n = Number(num.replaceAll(",", ""));
  if (!Number.isFinite(n)) return 0;
  const u = unit?.toLowerCase();
  const mult = u === "k" || u === "thousand" ? 1000 : u === "lakh" ? 100_000 : 1;
  return Math.round(n * mult);
}

/** All rupee amounts in a message, in order. Ignores percentages and tiny numbers. */
export function amountsIn(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(AMOUNT)) {
    // a bare 4-digit 19xx/20xx is a year, not rupees
    if (m[5] && /^(19|20)\d\d$/.test(m[5])) continue;
    const v = m[1] ? toRupees(m[1], m[2]) : m[3] ? toRupees(m[3], m[4]) : toRupees(m[5]);
    if (v >= 100) out.push(v);
  }
  return out;
}

const RESERVE_CUE = /\b(need|keep|hold|set aside|aside|reserve|save|rent|limit|budget)\b/i;
const NOT_RESERVE = /\b(spare|only (have|pay|manage|afford)|can (i )?(pay|do|manage)|pay (it|this|that) down|emi)\b/i;
const CLEAR_CUE = /\b(forget|drop|remove|cancel|no longer|don'?t need|scrap)\b/i;
const EMI_BEFORE = /\b([a-z][a-z-]{1,20})\s+(?:emi|instal(?:l)?ment)\b/i;
const EMI_AFTER = /\b(?:emi|instal(?:l)?ment)\s+(?:for|on)\s+(?:my\s+|the\s+|a\s+)?([a-z][a-z-]{1,20})/i;
const EMI_ANY = /\b(?:emi|instal(?:l)?ment)s?\b/i;
const FILLER = new Set(["an", "a", "the", "my", "one", "another", "new", "monthly", "also", "of", "have", "pay", "this", "that", "its"]);

function reasonFor(text: string): string {
  if (/\brent\b/i.test(text)) return "rent";
  const m = text.match(/\bfor (?:my |the |a )?([a-z][a-z-]{2,20})/i);
  if (m && !/^(rent|it|this|that|now|today)$/i.test(m[1])) return m[1].toLowerCase();
  return "held back for you";
}

function titleCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

/** Split "set a 10k rent limit and plan for my phone EMI of 2500" into clauses. */
function clauses(text: string): string[] {
  return text
    .split(/\s*(?:[;!?]|\.(?!\d)|,(?=\s)\s*(?:and|but|also)?|\band\b|\bbut\b|\bplus\b)\s*/i)
    .map((c) => c.trim())
    .filter(Boolean);
}

export function extractConstraints(messages: ChatMessage[]): Constraints {
  const reserves = new Map<string, Reserve>();
  const obligations = new Map<string, ExtraObligation>();
  /** a bill mentioned without an amount, waiting for the user's next number */
  let pending: string | undefined;
  let missingAmountFor: string | undefined;

  const userTurns = messages.filter((m) => m.role === "user");
  userTurns.forEach((m, i) => {
    const isLatest = i === userTurns.length - 1;
    let turnMentionedPending = false;

    for (const text of clauses(m.content)) {
      const amounts = amountsIn(text);

      // "forget the rent" / "drop that reserve"
      if (CLEAR_CUE.test(text) && amounts.length === 0) {
        const reason = reasonFor(text);
        if (reserves.has(reason)) reserves.delete(reason);
        else if (/\b(reserve|that|it)\b/i.test(text)) reserves.clear();
        continue;
      }

      if (EMI_ANY.test(text)) {
        const before = text.match(EMI_BEFORE)?.[1];
        const after = text.match(EMI_AFTER)?.[1];
        const word = [before, after].find((w) => w && !FILLER.has(w.toLowerCase()));
        const name = word ? `${titleCase(word)} EMI` : "New EMI";
        if (amounts.length > 0) {
          obligations.set(name, { name, amount: amounts[0] });
          if (pending === name) pending = undefined;
        } else if (!obligations.has(name)) {
          pending = name;
          turnMentionedPending = true;
        }
        continue;
      }

      if (amounts.length > 0 && RESERVE_CUE.test(text) && !NOT_RESERVE.test(text)) {
        const reason = reasonFor(text);
        reserves.set(reason, { amount: amounts[0], reason });
        continue;
      }

      // "it's ₹3,000" right after "I also have a phone EMI" → that bill's amount
      if (pending && !turnMentionedPending && amounts.length > 0 && !NOT_RESERVE.test(text)) {
        obligations.set(pending, { name: pending, amount: amounts[0] });
        pending = undefined;
      }
    }

    if (isLatest && pending) missingAmountFor = pending;
  });

  return { reserves: [...reserves.values()], obligations: [...obligations.values()], missingAmountFor };
}

export function reserveTotal(c: Constraints): number {
  return c.reserves.reduce((s, r) => s + r.amount, 0);
}

export function hasConstraints(c: Constraints): boolean {
  return c.reserves.length > 0 || c.obligations.length > 0;
}
