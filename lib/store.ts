import { AsyncLocalStorage } from "node:async_hooks";
import type { ActionLogEntry, AppState, Card, Scenario } from "./types";

/**
 * State store, seeded with the mock scenario from the spec.
 * Two seeds: "simple" (the original one-card story) and "messy" (the
 * addendum's multi-obligation profile that forces prioritisation).
 *
 * CLIENT-CARRIED, REQUEST-SCOPED. On serverless hosts consecutive requests
 * land on different instances (and every visitor would share one instance's
 * memory), so server memory can't be the source of truth. The browser holds
 * the snapshot (localStorage) and sends it with every API call; each route
 * runs inside `runWithState()`, which scopes getState() to that request via
 * AsyncLocalStorage. The mutated snapshot goes back in the response.
 *
 * Outside a request scope (scripts, a route that didn't opt in) getState()
 * falls back to a process-global seed, kept on globalThis to survive HMR.
 */

/** Bump when the seed shape changes — stale browser snapshots get re-seeded. */
export const STATE_VERSION = 2;
const MAX_LOG = 50;

const CARD_A: Card = {
  id: "hdfc",
  issuer: "HDFC",
  limit: 60_000,
  balance: 49_200, // 82% utilisation
  statementDay: 30,
  dueDay: 22, // falls after the statement → next month (Oct 22)
};

function base(): Omit<AppState, "scenario" | "cards" | "emis"> {
  return {
    version: STATE_VERSION,
    rev: 0,
    user: { name: "George", age: 24, incomeBand: "₹55k/month", city: "Bengaluru" },
    onboarded: false,
    bankLink: "seeded",
    primaryCardId: "hdfc",
    bank: {
      balance: 38_000, // salary landed on the 1st
      salaryDay: 1,
      safetyBuffer: 15_000, // essentials until salary
    },
    score: { current: 761, impactBandEstimate: "~20–40 pts" },
    settings: { utilGuard: "ask", autoCap: 20_000, autopayGuard: "off" },
    autopay: { armed: false, note: null },
    actionLog: [],
    scheduled: [],
    demo: { today: 20, monthLabel: "Sep", nudgedThisCycle: false },
  };
}

export function seed(scenario: Scenario): AppState {
  if (scenario === "messy") {
    return {
      ...base(),
      scenario,
      cards: [
        { ...CARD_A },
        {
          id: "icici",
          issuer: "ICICI",
          limit: 40_000,
          balance: 12_000, // exactly 30% — already at the safe line
          statementDay: 8, // next month (Oct 8)
          dueDay: 26,
        },
      ],
      emis: [
        {
          id: "personal-loan",
          name: "Personal-loan EMI",
          amount: 6_500,
          dueDay: 25,
          monthLabel: "Sep",
          consequence:
            "a missed EMI is reported as a default — roughly a 50–100 point hit (directional) and a flag lenders see for years",
        },
      ],
    };
  }
  return { ...base(), scenario: "simple", cards: [{ ...CARD_A }], emis: [] };
}

// ---------------------------------------------------------------------------
// Request scope
// ---------------------------------------------------------------------------

const scope = new AsyncLocalStorage<{ state: AppState }>();
const globalStore = globalThis as unknown as { __guardianState?: AppState };

/**
 * Loose shape check on a client snapshot. Money here is mocked and the demo
 * drawer already lets anyone override balances, so this guards against stale
 * or corrupt snapshots, not adversaries. Consent is still checked per request
 * by the policy gate, never read from the snapshot.
 */
export function parseClientState(raw: unknown): AppState | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Partial<AppState>;
  if (s.version !== STATE_VERSION) return null;
  if (s.scenario !== "simple" && s.scenario !== "messy") return null;
  if (!Array.isArray(s.cards) || s.cards.length === 0) return null;
  if (!Array.isArray(s.emis) || !Array.isArray(s.actionLog) || !Array.isArray(s.scheduled)) return null;
  if (!s.bank || !s.settings || !s.demo || !s.score || !s.user || !s.autopay) return null;
  if (typeof s.onboarded !== "boolean" || typeof s.rev !== "number") return null;
  const okCard = (c: unknown) => {
    const k = c as Card;
    return !!k && typeof k.id === "string" && Number.isFinite(k.limit) && k.limit > 0 && Number.isFinite(k.balance);
  };
  if (!s.cards.every(okCard)) return null;
  return structuredClone(s as AppState);
}

/** Run `fn` with getState() bound to the client's snapshot (or a fresh seed). */
export function runWithState<T>(raw: unknown, fn: () => T): T {
  const state = parseClientState(raw) ?? seed("simple");
  return scope.run({ state }, fn);
}

export function getState(): AppState {
  const scoped = scope.getStore();
  if (scoped) return scoped.state;
  if (!globalStore.__guardianState) {
    globalStore.__guardianState = seed("simple");
  }
  return globalStore.__guardianState;
}

/** Re-seed, keeping the current scenario unless one is given. */
export function resetState(scenario?: Scenario): AppState {
  const next = seed(scenario ?? getState().scenario);
  next.rev = getState().rev + 1; // a reset is a write: it must win over stale reads
  const scoped = scope.getStore();
  if (scoped) scoped.state = next;
  else globalStore.__guardianState = next;
  return next;
}

/** Mark the current state as written, so the client prefers it over older reads. */
export function touch(): void {
  getState().rev += 1;
}

export function primaryCard(state: AppState): Card {
  return state.cards.find((c) => c.id === state.primaryCardId) ?? state.cards[0];
}

export function getCard(state: AppState, cardId: string): Card | undefined {
  return state.cards.find((c) => c.id === cardId);
}

let logCounter = 0;

export function appendLog(entry: Omit<ActionLogEntry, "id">): ActionLogEntry {
  const state = getState();
  const full: ActionLogEntry = { id: `log-${Date.now()}-${logCounter++}`, ...entry };
  state.actionLog.unshift(full); // newest first
  if (state.actionLog.length > MAX_LOG) state.actionLog.length = MAX_LOG;
  state.rev += 1;
  return full;
}
