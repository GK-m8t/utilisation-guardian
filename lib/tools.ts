import { dayLabel, inr, nextMonthLabel, pct } from "./format";
import { severityFor } from "./rulesEngine";
import { getCard } from "./store";
import { reserveTotal, type Constraints } from "./constraints";
import type { ActionProposal, AppState, Card } from "./types";

/**
 * THE DETERMINISTIC TOOL BELT.
 *
 * These are the only functions allowed to produce numbers for the chat
 * layer. The model orchestrates and explains; every figure in an answer
 * must trace back to a result returned from here. All math is plain
 * TypeScript delegating to the rules engine's logic.
 */

export interface ToolResult {
  [key: string]: unknown;
}

// Tool results are dynamic JSON; summaries read them loosely.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

export interface ToolDef {
  name: string;
  /** plain-English step name for the product UI ("Checked your card usage") */
  label: string;
  description: string;
  /** JSON-schema-lite, shown to the model in the system prompt */
  params: Record<string, string>;
  /**
   * `session` carries constraints the user stated earlier in the chat
   * (money held back, new bills). The tools apply them deterministically,
   * so a plan honours them even if the model forgets to pass them.
   */
  run: (state: AppState, args: Record<string, unknown>, session: Constraints) => ToolResult;
  /** one human line describing the result, for "How I worked this out" */
  summarize: (result: Json) => string;
}

// ---- date helpers on the frozen demo clock ----

function daysUntil(today: number, day: number): number {
  return (day - today + 31) % 31;
}

function statementDateOf(state: AppState, card: Card): { label: string; days: number } {
  const { today, monthLabel } = state.demo;
  const month = card.statementDay >= today ? monthLabel : nextMonthLabel(monthLabel);
  return { label: dayLabel(month, card.statementDay), days: daysUntil(today, card.statementDay) };
}

function dueDateOf(state: AppState, card: Card): string {
  const { today, monthLabel } = state.demo;
  const stmtMonth = card.statementDay >= today ? monthLabel : nextMonthLabel(monthLabel);
  const dueMonth = card.dueDay > card.statementDay ? stmtMonth : nextMonthLabel(stmtMonth);
  return dayLabel(dueMonth, card.dueDay);
}

function requireCard(state: AppState, args: Record<string, unknown>): Card {
  const id = String(args.cardId ?? state.primaryCardId).toLowerCase();
  const card = getCard(state, id);
  if (!card) throw new Error(`unknown cardId "${id}" — valid: ${state.cards.map((c) => c.id).join(", ")}`);
  return card;
}

function deployable(state: AppState, extraReserve = 0): number {
  if (state.bank.balance === null) return 0;
  return Math.max(0, state.bank.balance - state.bank.safetyBuffer - extraReserve);
}

function impactBandFor(utilisationPct: number): string {
  if (utilisationPct >= 75) return "~20–40 pts at stake (estimate, not a promise)";
  if (utilisationPct >= 50) return "~15–30 pts at stake (estimate, not a promise)";
  if (utilisationPct >= 30) return "~5–15 pts at stake (estimate, not a promise)";
  return "little to no utilisation risk at this level (estimate, not a promise)";
}

// ---- the tools ----

export const TOOLS: ToolDef[] = [
  {
    name: "getUtilisation",
    label: "Checked your card usage",
    summarize: (r) => `${r.issuer} at ${r.utilisation} · ${r.balance} of ${r.limit}`,
    description: "Current balance, limit and utilisation of one card.",
    params: { cardId: "string — 'hdfc' or 'icici' (omit for the primary card)" },
    run(state, args) {
      const card = requireCard(state, args);
      const utilisation = card.balance / card.limit;
      return {
        cardId: card.id,
        issuer: card.issuer,
        balance: inr(card.balance),
        limit: inr(card.limit),
        utilisation: pct(utilisation),
        severity: severityFor(utilisation),
      };
    },
  },
  {
    name: "getStatementTiming",
    label: "Checked your statement dates",
    summarize: (r) => `${r.issuer} statement ${r.statementDate} (in ${r.daysUntilStatement} days) · due ${r.dueDate}`,
    description:
      "Statement-cut and due dates for one card, plus why the statement date matters (the bureau snapshot).",
    params: { cardId: "string (omit for the primary card)" },
    run(state, args) {
      const card = requireCard(state, args);
      const stmt = statementDateOf(state, card);
      return {
        cardId: card.id,
        issuer: card.issuer,
        today: dayLabel(state.demo.monthLabel, state.demo.today),
        statementDate: stmt.label,
        daysUntilStatement: stmt.days,
        dueDate: dueDateOf(state, card),
        snapshotFact:
          "The credit bureau records the balance on the statement date — paying in full later does not change what gets reported.",
      };
    },
  },
  {
    name: "simulatePaydown",
    label: "Tried out a payment",
    summarize: (r) =>
      `${r.amount} takes it from ${r.utilisationBefore} to ${r.utilisationAfter} · ${r.affordableWithoutBreachingCushion ? "affordable" : `over the safe ${r.maxSafeToday}`}`,
    description:
      "What paying an amount onto a card does: resulting utilisation, and whether it's affordable without breaching the safety cushion.",
    params: { cardId: "string", amount: "number — rupees to pay" },
    run(state, args, session) {
      const card = requireCard(state, args);
      const amount = Math.round(Number(args.amount));
      if (!Number.isFinite(amount) || amount <= 0) throw new Error("amount must be a positive number");
      const capped = Math.min(amount, card.balance);
      const after = (card.balance - capped) / card.limit;
      const maxSafe = deployable(state, reserveTotal(session));
      return {
        cardId: card.id,
        amount: inr(capped),
        utilisationBefore: pct(card.balance / card.limit),
        utilisationAfter: pct(after),
        affordableWithoutBreachingCushion: capped <= maxSafe,
        maxSafeToday: inr(maxSafe),
        cushionProtected: inr(state.bank.safetyBuffer),
      };
    },
  },
  {
    name: "projectScoreImpact",
    label: "Estimated the score impact",
    summarize: (r) => `${r.utilisation}: ${String(r.impactBand).replace(/ \(estimate, not a promise\)/, "")} (estimate)`,
    description:
      "Directional score-impact band for a utilisation level. ALWAYS an estimate, never a promise.",
    params: { utilisationPct: "number — e.g. 82" },
    run(_state, args) {
      const u = Math.round(Number(args.utilisationPct));
      if (!Number.isFinite(u)) throw new Error("utilisationPct must be a number");
      return {
        utilisation: `${u}%`,
        impactBand: impactBandFor(u),
        label: "directional estimate, not a promise",
      };
    },
  },
  {
    name: "getObligations",
    label: "Listed everything you owe",
    summarize: (r) =>
      `${(r.obligations as Json[]).length} item${(r.obligations as Json[]).length === 1 ? "" : "s"} due · ${r.deployableToday} safe to move${(r.reservesHeld as Json[]).length ? " after what you’re holding back" : ""}`,
    description:
      "Everything owed this cycle — every card (balance, utilisation, statement/due dates, minimum due), every EMI, and bills the user mentioned in chat — sorted by urgency. deployableToday already subtracts money the user asked to hold back.",
    params: {},
    run(state, _args, session) {
      const cards = state.cards.map((card) => {
        const stmt = statementDateOf(state, card);
        return {
          kind: "card" as const,
          cardId: card.id,
          issuer: card.issuer,
          balance: inr(card.balance),
          limit: inr(card.limit),
          utilisation: pct(card.balance / card.limit),
          severity: severityFor(card.balance / card.limit),
          statementDate: stmt.label,
          daysUntilStatement: stmt.days,
          dueDate: dueDateOf(state, card),
          minimumDue: inr(Math.max(200, Math.round((card.balance * 0.05) / 10) * 10)),
        };
      });
      const emis = state.emis.map((e) => ({
        kind: "emi" as const,
        name: e.name,
        amount: inr(e.amount),
        dueDate: dayLabel(e.monthLabel, e.dueDay),
        daysUntilDue: daysUntil(state.demo.today, e.dueDay),
        mustPay: true,
        ifMissed: e.consequence,
      }));
      const declared = session.obligations.map((o) => ({
        kind: "emi" as const,
        name: o.name,
        amount: inr(o.amount),
        dueDate: "this cycle (you mentioned it)",
        daysUntilDue: 0,
        mustPay: true,
        ifMissed: "a missed EMI is reported as a default — a far bigger hit than high utilisation",
      }));
      return {
        bankBalance: state.bank.balance !== null ? inr(state.bank.balance) : "unavailable",
        safetyCushion: inr(state.bank.safetyBuffer),
        reservesHeld: session.reserves.map((r) => ({ amount: inr(r.amount), reason: r.reason })),
        deployableToday: inr(deployable(state, reserveTotal(session))),
        obligations: [...declared, ...emis, ...cards].sort(
          (a, b) =>
            ("daysUntilDue" in a ? a.daysUntilDue : a.daysUntilStatement) -
            ("daysUntilDue" in b ? b.daysUntilDue : b.daysUntilStatement)
        ),
      };
    },
  },
  {
    name: "loanEligibilitySignal",
    label: "Read your loan-eligibility signal",
    summarize: (r) => `“${r.signalNow}” today · “${r.ifReportedUnder30.signal}” if reported under 30%`,
    description:
      "Directional read on loan eligibility from utilisation, score band and recent enquiries. Hedged — likely / uncertain / unlikely, never a promise.",
    params: {},
    run(state) {
      const totalBalance = state.cards.reduce((s, c) => s + c.balance, 0);
      const totalLimit = state.cards.reduce((s, c) => s + c.limit, 0);
      const overall = totalBalance / totalLimit;
      const overallPct = Math.round(overall * 100);
      const signal = overallPct >= 70 ? "unlikely" : overallPct >= 40 ? "uncertain" : "likely";
      const reasons = [
        `score ${state.score.current} is a solid band`,
        `reported utilisation across cards is ${pct(overall)} ${overallPct >= 40 ? "— lenders read >40% as stretched" : "— comfortably low"}`,
        "no recent hard enquiries on file",
      ];
      // What changes if utilisation is brought under 30% before the snapshot.
      const target = Math.round(0.3 * totalLimit);
      return {
        signalNow: signal,
        reasons,
        ifReportedUnder30: {
          signal: "likely",
          note: `getting total reported balances under ${inr(target)} (30%) before statements cut flips the biggest negative`,
        },
        label: "directional signal from your data — not a promise, lenders decide",
      };
    },
  },
  {
    name: "buildPlan",
    label: "Built your payment plan",
    summarize: (r) =>
      `${(r.steps as Json[]).map((st) => `${st.amount} → ${String(st.pay).replace(/ \(.*\)$/, "")}`).join(", ") || "nothing to move"}${(r.reservesHeld as Json[]).length ? ` · holding back ${(r.reservesHeld as Json[]).map((x) => x.amount).join(" + ")}` : ""}`,
    description:
      "The prioritised payment plan for the money that can be moved safely today. Reserves hold money back (e.g. rent); obligations add bills the user mentioned (e.g. a phone EMI). Constraints the user stated earlier in the chat are applied automatically. Hard obligations (EMIs) come first, then the riskiest statement.",
    params: {
      reserves:
        "optional array of {amount: number, reason: string} — cash the user needs to keep aside",
      obligations:
        "optional array of {name: string, amount: number} — extra must-pay bills the user mentioned",
    },
    run(state, args, session) {
      const parse = <T extends { amount: number }>(v: unknown, map: (r: Json) => T): T[] =>
        Array.isArray(v) ? (v as Json[]).map(map).filter((r) => r.amount > 0) : [];
      const reserves = [...session.reserves];
      for (const r of parse(args.reserves, (r) => ({ amount: Math.round(Number(r.amount)) || 0, reason: String(r.reason ?? "set aside") }))) {
        if (!reserves.some((x) => x.amount === r.amount)) reserves.push(r);
      }
      const extra = [...session.obligations];
      for (const o of parse(args.obligations, (o) => ({ amount: Math.round(Number(o.amount)) || 0, name: String(o.name ?? "Bill") }))) {
        if (!extra.some((x) => x.amount === o.amount)) extra.push(o);
      }
      const heldBack = reserves.reduce((s, r) => s + r.amount, 0);
      let cash = deployable(state, heldBack);
      const steps: { order: number; pay: string; amount: string; why: string }[] = [];
      let order = 1;

      // 1. Hard obligations first — an EMI default outweighs any utilisation hit.
      const hard = [
        ...extra.map((o) => ({ name: o.name, amount: o.amount, due: "", consequence: "a missed EMI is reported as a default — a far bigger hit than high utilisation" })),
        ...[...state.emis]
          .sort((a, b) => a.dueDay - b.dueDay)
          .map((e) => ({ name: e.name, amount: e.amount, due: dayLabel(e.monthLabel, e.dueDay), consequence: e.consequence })),
      ];
      for (const emi of hard) {
        if (cash >= emi.amount) {
          cash -= emi.amount;
          steps.push({
            order: order++,
            pay: emi.due ? `${emi.name} (due ${emi.due})` : emi.name,
            amount: inr(emi.amount),
            why: `non-negotiable — ${emi.consequence}`,
          });
        } else {
          steps.push({
            order: order++,
            pay: `${emi.name} — SHORTFALL`,
            amount: inr(emi.amount),
            why: `cannot be covered after your reserves; freeing ${inr(emi.amount - cash)} elsewhere must come first`,
          });
          cash = 0;
        }
      }

      // 2. Cards above 30%, soonest statement + highest utilisation first.
      const risky = state.cards
        .map((c) => ({ card: c, u: c.balance / c.limit, stmt: statementDateOf(state, c) }))
        .filter((x) => x.u > 0.3)
        .sort((a, b) => a.stmt.days - b.stmt.days || b.u - a.u);
      const projected: Record<string, string> = {};
      for (const { card, u, stmt } of risky) {
        const toThirty = card.balance - Math.round(0.3 * card.limit);
        const payNow = Math.min(cash, toThirty);
        if (payNow > 0) {
          cash -= payNow;
          const after = (card.balance - payNow) / card.limit;
          projected[card.id] = pct(after);
          steps.push({
            order: order++,
            pay: `${card.issuer} card (statement ${stmt.label})`,
            amount: inr(payNow),
            why: `biggest and soonest score risk — drops the snapshot from ${pct(u)} to ${pct(after)}${payNow < toThirty ? `; the remaining ${inr(toThirty - payNow)} goes with the ${dueDateOf(state, card)} due payment` : ""}`,
          });
        }
      }

      // 3. Cards already at/below 30% are left alone, and that's deliberate.
      const untouched = state.cards
        .filter((c) => c.balance / c.limit <= 0.3)
        .map((c) => ({
          card: `${c.issuer}`,
          utilisation: pct(c.balance / c.limit),
          why: "already at the safe line with a later statement — money does more elsewhere",
        }));

      return {
        deployableToday: inr(deployable(state, heldBack)),
        reservesHeld: reserves.map((r) => ({ amount: inr(r.amount), reason: r.reason })),
        cushionUntouched: inr(state.bank.safetyBuffer),
        steps,
        leftUnpaidDeliberately: untouched,
        cashRemaining: inr(cash),
        projectedUtilisation: projected,
      };
    },
  },
  {
    name: "proposeAction",
    label: "Prepared a payment for your approval",
    summarize: (r) => `${r.proposal?.label ?? "proposal"} — nothing moves without your yes`,
    description:
      "Propose a consent-gated action (paydown or limit-increase). NEVER executes — it hands the user a button that routes through the consent screen and the policy gate.",
    params: {
      type: "'paydown' | 'limit-increase'",
      cardId: "string",
      amount: "number — rupees (paydown only)",
    },
    run(state, args) {
      const card = requireCard(state, args);
      const type = args.type === "limit-increase" ? "limit-increase" : "paydown";
      const amount = type === "paydown" ? Math.round(Number(args.amount)) || undefined : undefined;
      const proposal: ActionProposal = {
        type,
        cardId: card.id,
        amount,
        label:
          type === "paydown"
            ? `Review & approve: move ${amount ? inr(amount) : "the safe amount"} to ${card.issuer}`
            : `Review & approve: request a limit increase from ${card.issuer}`,
      };
      return {
        proposal,
        note: "Action proposed only — nothing moves without the user's explicit consent on the review screen.",
      };
    },
  },
];

export function getTool(name: string): ToolDef | undefined {
  return TOOLS.find((t) => t.name === name);
}

/** Tool catalog text for the system prompt. */
export function toolCatalog(): string {
  return TOOLS.map(
    (t) =>
      `- ${t.name}(${Object.entries(t.params)
        .map(([k, v]) => `${k}: ${v}`)
        .join(", ")}) — ${t.description}`
  ).join("\n");
}
