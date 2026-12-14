import { rawChat, type ProviderMessage } from "./llm";
import { extractNumericTokens, screenChatMessage, verifyChatAnswer } from "./policy";
import { getTool, toolCatalog, TOOLS } from "./tools";
import { extractConstraints, hasConstraints, type Constraints } from "./constraints";
import { dayLabel, inr } from "./format";
import type {
  ActionProposal,
  AppState,
  ChatMessage,
  ChatReply,
  LlmFallback,
  ToolTrace,
} from "./types";

/**
 * THE GROUNDED CHAT AGENT.
 *
 * The model orchestrates and explains; it computes nothing. Every numeric
 * claim must come from a tool in lib/tools.ts, enforced two ways:
 *  1. The system prompt gives the model NO numbers — it must call tools.
 *  2. verifyChatAnswer() rejects any answer containing a number that no
 *     tool returned this turn (one corrective retry, then canned fallback).
 *
 * Protocol: provider-agnostic manual JSON tool-calling — each model turn
 * must be exactly one JSON object: {"tool": name, "args": {...}} or
 * {"answer": "..."}. Works on any chat model, no native function-calling
 * needed. With no provider configured, a canned intent engine answers the
 * seeded questions — still via real tool calls, so still grounded/traced.
 */

const MAX_TOOL_CALLS = 6;
/** Whole-turn budget: past this, serve the grounded canned answer. */
const TURN_DEADLINE_MS = 25_000;

function constraintsLine(c: Constraints): string {
  if (!hasConstraints(c) && !c.missingAmountFor) return "";
  const parts: string[] = [];
  if (c.reserves.length)
    parts.push(`money held back: ${c.reserves.map((r) => `${inr(r.amount)} (${r.reason})`).join(", ")}`);
  if (c.obligations.length)
    parts.push(`extra bills they mentioned: ${c.obligations.map((o) => `${o.name} ${inr(o.amount)}`).join(", ")}`);
  if (c.missingAmountFor) parts.push(`they just mentioned a ${c.missingAmountFor} but gave no amount`);
  return `CONSTRAINTS THE USER STATED IN THIS CHAT (still in force; the tools already apply them): ${parts.join("; ")}.`;
}

function systemPrompt(state: AppState, constraints: Constraints): string {
  // Deliberately number-free: the model must fetch every figure via tools.
  const cards = state.cards.map((c) => `${c.id} (${c.issuer})`).join(", ");
  const emis = state.emis.length
    ? state.emis.map((e) => e.name).join(", ")
    : "none";
  return [
    `You are Utilisation Guardian, a warm, plain-English credit copilot for ${state.user.name}, a first-time cardholder in ${state.user.city}. Today is ${dayLabel(state.demo.monthLabel, state.demo.today)}.`,
    `Their cards: ${cards}. EMIs: ${emis}. Primary card: ${state.primaryCardId}.`,
    constraintsLine(constraints),
    "",
    "HARD RULES:",
    "- You know NO numbers. For ANY numeric or factual claim (balances, dates, utilisation, score impact, plans), call a tool first and repeat its figures verbatim.",
    "- Figures must come from THIS turn's tool results. Even when confirming an earlier check ('did you check X?'), re-call the tool (it's free, data may have changed) before quoting the number.",
    "- NEVER say you will check, look at, or plan something. The user cannot see tools. If an answer needs a check, make the tool call NOW and answer with the result in the same turn. \"Let's check X\" is a failed answer.",
    "- Answer the user's actual question in your FIRST sentence, with specifics. Never restate a previous answer — every reply must add new information.",
    "- Weave the key results you fetched into the answer — the DATES as much as the amounts. Fetching getStatementTiming and then answering without a date is a failed answer.",
    "- When explaining the statement-snapshot problem, fetch the real dates with getStatementTiming first — never explain it dateless.",
    "- Score/eligibility statements are directional estimates — say so, never promise.",
    "- A credit-limit increase is never 'more money to spend'.",
    "- You cannot move money. If the user wants to act, call proposeAction — it gives them a review button; never claim you executed anything.",
    "- Only credit/card/payment topics. Refuse anything else in one polite line.",
    "- Constraints the user stated earlier (money to hold back, new bills like a phone EMI) still apply on every turn. For plans, call buildPlan — it applies them — and say how they changed the plan.",
    "- If the user mentions a new bill without an amount, ask for the amount and due date in one line instead of planning around a guess.",
    "",
    "TOOLS:",
    toolCatalog(),
    "",
    "PROTOCOL — reply with EXACTLY ONE JSON object and nothing else:",
    '  {"tool": "<name>", "args": {...}}   to call a tool (results come back as TOOL RESULT messages)',
    '  {"answer": "<plain-English answer, under 130 words>"}   when ready to answer',
    "Chain tools as needed (max 6 per turn). Answer conversationally; do not mention tools or JSON in the answer text.",
    "",
    "EXAMPLE of a good turn:",
    'user: "When should I pay to be safe?"',
    'you: {"tool": "getStatementTiming", "args": {}}',
    '(TOOL RESULT arrives: statement date, days left, due date)',
    'you: {"tool": "getObligations", "args": {}}',
    '(TOOL RESULT arrives: deployable amount)',
    'you: {"answer": "Before <statement date from the result> — that\'s <days> days away, when the bureau takes its snapshot. You can safely move <deployable amount> today; paying by the <due date> alone won\'t help the snapshot."}',
  ].join("\n");
}

function parseModelTurn(
  raw: string
): { tool?: string; args?: Record<string, unknown>; answer?: string } | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [fenced?.[1], raw, raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)];
  for (const c of candidates) {
    if (!c) continue;
    try {
      const obj = JSON.parse(c.trim());
      if (obj && typeof obj === "object" && ("tool" in obj || "answer" in obj)) return obj;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

function summarizeResult(name: string, result: unknown): string {
  try {
    const s = getTool(name)?.summarize(result as Record<string, unknown>);
    if (s) return s;
  } catch {
    // fall through to the raw summary
  }
  const raw = JSON.stringify(result);
  return raw.length > 140 ? `${raw.slice(0, 137)}…` : raw;
}

interface TurnContext {
  trace: ToolTrace[];
  allowed: Set<string>;
  proposal?: ActionProposal;
  constraints: Constraints;
}

function execTool(
  state: AppState,
  name: string,
  args: Record<string, unknown>,
  ctx: TurnContext
): { result?: unknown; error?: string } {
  const tool = getTool(name);
  if (!tool) return { error: `unknown tool "${name}" — valid: ${TOOLS.map((t) => t.name).join(", ")}` };
  try {
    const result = tool.run(state, args ?? {}, ctx.constraints);
    ctx.trace.push({ tool: name, label: tool.label, args: args ?? {}, resultSummary: summarizeResult(name, result) });
    for (const n of extractNumericTokens(JSON.stringify(result))) ctx.allowed.add(n);
    const maybe = result as { proposal?: ActionProposal };
    if (name === "proposeAction" && maybe.proposal) ctx.proposal = maybe.proposal;
    return { result };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** Drop user-declared bills that are really ones we already track (e.g. "my loan EMI"). */
function conversationConstraints(state: AppState, messages: ChatMessage[]): Constraints {
  const c = extractConstraints(messages);
  const known = state.emis.map((e) => e.name.toLowerCase());
  const isKnown = (name: string) => {
    const word = name.toLowerCase().replace(/ emi$/, "");
    return known.some((k) => k.includes(word));
  };
  return {
    ...c,
    obligations: c.obligations.filter((o) => !isKnown(o.name)),
    missingAmountFor: c.missingAmountFor && !isKnown(c.missingAmountFor) ? c.missingAmountFor : undefined,
  };
}

export async function runChat(state: AppState, messages: ChatMessage[]): Promise<ChatReply> {
  const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
  const constraints = conversationConstraints(state, messages);
  // Did THIS turn add or change a constraint? (drives the "re-planned" answer)
  const lastUserIdx = messages.map((m) => m.role).lastIndexOf("user");
  const before = conversationConstraints(state, messages.slice(0, lastUserIdx));
  const key = (c: Constraints) => JSON.stringify([c.reserves, c.obligations]);
  const changed = key(constraints) !== key(before);
  const canned = (fallback: LlmFallback) =>
    cannedAnswer(state, lastUser, constraints, changed, fallback);

  // Guardrail 1: cheap scope screen — no tokens spent on out-of-scope asks.
  const scope = screenChatMessage(lastUser);
  if (!scope.allowed) {
    return { text: scope.refusal!, source: "canned", trace: [] };
  }

  const ctx: TurnContext = { trace: [], allowed: new Set(), constraints };
  // Quoting the conversation back is always safe: the user's own numbers,
  // and figures the assistant already stated (those passed the guard when
  // first produced, i.e. they trace to a tool result transitively).
  for (const m of messages) {
    for (const n of extractNumericTokens(m.content)) ctx.allowed.add(n);
  }

  const convo: ProviderMessage[] = [
    { role: "system", content: systemPrompt(state, constraints) },
    // Tool memory: replay what the assistant checked on earlier turns, so
    // "did you check X?" gets a real answer instead of a re-statement.
    ...messages.map((m) => ({
      role: m.role,
      content:
        m.role === "assistant" && m.toolsUsed?.length
          ? `${m.content}\n[on that turn you checked: ${m.toolsUsed.join(", ")}]`
          : m.content,
    })),
  ];

  const startedAt = Date.now();
  try {
    let guardRetries = 0;
    let retriedDeferral = false;
    for (let step = 0; step <= MAX_TOOL_CALLS + 2; step++) {
      if (Date.now() - startedAt > TURN_DEADLINE_MS) {
        console.warn("[chat] turn deadline passed — serving canned answer");
        return canned("timeout");
      }
      const result = await rawChat(convo, 700, 0.3, true);
      if (result === null) return canned("no-provider");

      const turn = parseModelTurn(result.text);
      if (!turn) {
        convo.push(
          { role: "assistant", content: result.text },
          { role: "user", content: 'FORMAT ERROR: reply with exactly one JSON object — {"tool":...} or {"answer":...}.' }
        );
        continue;
      }

      if (turn.tool && ctx.trace.length < MAX_TOOL_CALLS) {
        const { result: toolResult, error } = execTool(state, turn.tool, turn.args ?? {}, ctx);
        convo.push(
          { role: "assistant", content: JSON.stringify(turn) },
          {
            role: "user",
            content: error
              ? `TOOL ERROR (${turn.tool}): ${error}`
              : `TOOL RESULT (${turn.tool}): ${JSON.stringify(toolResult)}`,
          }
        );
        continue;
      }

      const answer = String(turn.answer ?? "").trim();
      if (!answer) {
        convo.push(
          { role: "assistant", content: JSON.stringify(turn) },
          { role: "user", content: 'Tool budget reached — give your {"answer": ...} now, using only figures from tool results.' }
        );
        continue;
      }

      // Quality guard: an answer that promises to check something is a
      // failed answer — the user never sees tools. Make it do the work now.
      const DEFERRAL =
        /let'?s (check|look|review|plan|see)|let me (check|look|pull|see)|i(['’]| wi)ll (check|look|pull|review)|we (can|should|['’]ll) (check|look|review)/i;
      if (DEFERRAL.test(answer) && !retriedDeferral && ctx.trace.length < MAX_TOOL_CALLS) {
        retriedDeferral = true;
        console.warn("[chat] deferral guard tripped — forcing the tool call now");
        convo.push(
          { role: "assistant", content: JSON.stringify(turn) },
          {
            role: "user",
            content:
              "You deferred ('let's check…'). The user never sees tool calls — call the tool NOW and give the answer with its actual results, no promises of future checks.",
          }
        );
        continue;
      }

      // Guardrail 2: every number must trace to a tool result from THIS turn.
      const verdict = verifyChatAnswer(answer, ctx.allowed);
      if (!verdict.ok) {
        if (guardRetries < 2) {
          guardRetries++;
          convo.push(
            { role: "assistant", content: JSON.stringify(turn) },
            {
              role: "user",
              content:
                guardRetries === 1
                  ? `NUMBER GUARD: your answer contains figures no tool returned this turn (${verdict.offending.join(", ")}). Call the tool that produces them (e.g. getUtilisation, getObligations), then answer with its fresh results.`
                  : `NUMBER GUARD again (${verdict.offending.join(", ")}). Reply with a {"tool": ...} call FIRST — do not answer until a tool has returned these figures.`,
            }
          );
          continue;
        }
        console.warn(`[chat] number guard tripped ${guardRetries + 1}x (${verdict.offending.join(", ")}) — serving canned answer`);
        return canned("guard");
      }

      return {
        text: answer,
        source: result.source,
        model: result.model,
        trace: ctx.trace,
        actionProposal: ctx.proposal,
      };
    }
    console.warn("[chat] turn budget exhausted — serving canned answer");
    return canned("guard");
  } catch (err) {
    console.warn("[chat] provider failed — serving canned answer:", err instanceof Error ? err.message : err);
    return canned("provider-error");
  }
}

// ---------------------------------------------------------------------------
// Canned fallback: keyword intents for the seeded questions. Answers are
// still built from REAL tool calls — grounded and traced, just templated
// wording. This is what runs with zero LLM configuration.
// ---------------------------------------------------------------------------

// Canned answers read dynamic tool JSON — a typed escape hatch is cleaner
// than casting every field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolJson = Record<string, any>;

function cannedAnswer(
  state: AppState,
  question: string,
  constraints: Constraints,
  constraintsChanged: boolean,
  fallback: LlmFallback
): ChatReply {
  const ctx: TurnContext = { trace: [], allowed: new Set(), constraints };
  const q = question.toLowerCase();
  const call = (name: string, args: Record<string, unknown> = {}) =>
    execTool(state, name, args, ctx).result as ToolJson;

  const reply = (text: string): ChatReply => ({
    text,
    source: "canned",
    fallback,
    trace: ctx.trace,
    actionProposal: ctx.proposal,
  });

  const held = constraints.reserves;
  const heldNote = held.length
    ? ` I’m still holding back ${held.map((r) => `${inr(r.amount)} for ${r.reason}`).join(" and ")}.`
    : "";

  // A new bill with no amount: ask, don't plan around a guess.
  if (constraints.missingAmountFor) {
    const obligations = call("getObligations");
    return reply(
      `Got it — a ${constraints.missingAmountFor} goes ahead of the card, because a missed EMI hurts far more than high utilisation. How much is it, and when is it due? Right now ${obligations.deployableToday} is safe to move.${heldNote}`
    );
  }

  const planAnswer = (lead: (plan: ToolJson) => string) => {
    const plan = call("buildPlan", {});
    const untouched = plan.leftUnpaidDeliberately?.length
      ? ` ${plan.leftUnpaidDeliberately.map((u: ToolJson) => `${u.card} stays untouched at ${u.utilisation} — ${u.why}.`).join(" ")}`
      : "";
    return reply(`${lead(plan)} ${formatSteps(plan)}${untouched}${heldNote}`.trim());
  };

  // "I need ₹10k for rent" / "phone EMI of ₹3,000" → re-plan with everything stated so far.
  if (constraintsChanged) {
    return planAnswer(
      (plan) =>
        `Understood — I’ve re-planned with that. ${plan.deployableToday} is left to work with, and your ${plan.cushionUntouched} cushion stays untouched. Here’s the plan:`
    );
  }

  if (/pay (it|this|that) down|go ahead|do it|yes.*pay|pay now/.test(q)) {
    // Propose the card step of the constrained plan — not the raw deployable.
    const plan = call("buildPlan", {});
    const cardStep = (plan.steps as ToolJson[]).find((st) => String(st.pay).includes(state.cards.find((c) => c.id === state.primaryCardId)?.issuer ?? "@@"));
    const amountStr = String(cardStep?.amount ?? "₹0");
    const amount = Number(amountStr.replace(/[₹,]/g, ""));
    if (amount <= 0) {
      return reply(
        `Right now there’s nothing I can safely move to the card once your cushion${held.length ? " and what you’re holding back" : ""} are protected — so I won’t propose a payment.${heldNote}`
      );
    }
    call("proposeAction", { type: "paydown", cardId: state.primaryCardId, amount });
    return reply(
      `Happy to — but money only moves with your explicit yes. I’ve prepared the ${amountStr} paydown for review; approve it on the consent screen and I’ll do the rest.${heldNote}`
    );
  }

  // "I can only spare/pay ₹10,000" → simulate that exact paydown.
  const spareMatch = q.match(/(?:spare|only (?:have|pay|manage|afford)|can (?:pay|do|manage))\D{0,12}?₹?\s?(\d[\d,]*)\s*(k)?/);
  if (spareMatch) {
    const amount = Number(spareMatch[1].replaceAll(",", "")) * (spareMatch[2] ? 1000 : 1);
    if (amount > 0) {
      const sim = call("simulatePaydown", { cardId: state.primaryCardId, amount });
      return reply(
        `${sim.amount} today takes you from ${sim.utilisationBefore} to ${sim.utilisationAfter} at the snapshot — ${
          sim.affordableWithoutBreachingCushion
            ? `safely within your means (${sim.maxSafeToday} is the most you could move without touching your ${sim.cushionProtected} cushion)`
            : `though that would dip into your ${sim.cushionProtected} cushion — ${sim.maxSafeToday} is the most I'd move`
        }. Every bit under the snapshot helps, even if you don't reach 30%.${heldNote}`
      );
    }
  }

  if (/did you (check|look|verify)|have you (checked|looked)/.test(q)) {
    const util = call("getUtilisation", {});
    return reply(
      `Yes — just now: your ${String(util.issuer)} card is at ${util.utilisation} (${util.balance} of ${util.limit}).`
    );
  }

  if (/when (exactly )?(should|do|can) i pay|by when|what date|pay by|best (time|date)/.test(q)) {
    const timing = call("getStatementTiming", {});
    const obligations = call("getObligations");
    return reply(
      `Before ${timing.statementDate} — that's ${timing.daysUntilStatement} days away, when the bureau takes its snapshot. You can safely move ${obligations.deployableToday} today. Paying only by the ${timing.dueDate} due date avoids fees, but it's after the snapshot, so it won't protect your score.${heldNote}`
    );
  }

  if (/pay in full|full every month|why does this matter|already pay/.test(q)) {
    const timing = call("getStatementTiming", {});
    const util = call("getUtilisation", {});
    const impact = call("projectScoreImpact", { utilisationPct: parseInt(String(util.utilisation)) });
    return reply(
      `Paying in full protects you from interest — but not from the snapshot. ${timing.snapshotFact} Yours cuts on ${timing.statementDate}, and right now it would record ${util.utilisation} of your ${util.limit} limit. That puts ${impact.impactBand}. Getting the balance down before ${timing.statementDate} is what changes the story.`
    );
  }

  if (/loan|eligib|borrow/.test(q) && !/\bemi\b/.test(q)) {
    const signal = call("loanEligibilitySignal");
    return reply(
      `Honest answer: it's "${signal.signalNow}" right now — ${signal.reasons.join("; ")}. ${signal.ifReportedUnder30.note}. That's a directional read from your data, not a promise — the lender decides.`
    );
  }

  if (/minimum|min due|min-due/.test(q)) {
    const obligations = call("getObligations");
    const card = obligations.obligations.find((o: ToolJson) => o.kind === "card");
    return reply(
      `Paying the minimum (${card.minimumDue}) keeps you out of "late" territory, but it doesn't help the snapshot: on ${card.statementDate} the bureau still sees ${card.utilisation}, and interest starts compounding on the rest. Minimum due is a floor for emergencies, not a strategy.`
    );
  }

  if (/which card|first|priorit|plan|emi|skip|re-?plan|everything/.test(q) || hasConstraints(constraints)) {
    return planAnswer((plan) =>
      (plan.steps as ToolJson[]).length > 1
        ? `Here's the order that protects you most with the ${plan.deployableToday} you can safely move:`
        : `With the ${plan.deployableToday} you can safely move,`
    );
  }

  // Default: a grounded overview.
  const obligations = call("getObligations");
  return reply(
    `Here's where you stand: ${obligations.deployableToday} can move safely today (bank ${obligations.bankBalance}, cushion ${obligations.safetyCushion} protected). Ask me things like "why does this matter if I pay in full?", "which card should I pay first?", or "will this help me get a loan?" — I'll work it out from your actual data.${heldNote}`
  );
}

function formatSteps(plan: ToolJson): string {
  const steps = plan.steps as ToolJson[];
  if (steps.length === 0) {
    return "there’s nothing I can safely move right now without touching your cushion or what you’re holding back.";
  }
  if (steps.length === 1) {
    const st = steps[0];
    return `put ${st.amount} on the ${st.pay} — ${st.why}.`;
  }
  return steps.map((st) => `${st.order}) ${st.amount} to ${st.pay} — ${st.why}.`).join(" ");
}
