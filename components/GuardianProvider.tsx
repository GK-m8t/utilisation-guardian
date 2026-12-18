"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  ActionLogEntry,
  AppState,
  AutonomyLevel,
  ExplainKind,
  Explanation,
  GuardianFacts,
  LlmFallback,
  LlmSource,
  PolicyVerdict,
  Scenario,
  ToolTrace,
} from "@/lib/types";

const STORAGE_KEY = "guardian-state";

export type PaymentRail = "razorpay-test" | "simulated";

interface ActionResult {
  ok: boolean;
  verdict: PolicyVerdict;
  entry?: ActionLogEntry;
}

interface GuardianContextValue {
  state: AppState | null;
  facts: GuardianFacts | null;
  loading: boolean;
  /** last policy verdict of any attempted action — feeds the case-study rail */
  lastVerdict: PolicyVerdict | null;
  /** entry of the most recent successful action in this session */
  justActed: ActionLogEntry | null;
  /** which sandbox payment rail the server is on (never live money) */
  paymentRail: PaymentRail | null;
  /** provenance of the last words shown (explanation or chat answer) */
  lastSource: LlmSource | "canned" | null;
  lastModel: string | null;
  lastFallback: LlmFallback | null;
  autoActed: boolean;
  refresh: () => Promise<void>;
  explain: (kind: ExplainKind) => Promise<Explanation>;
  paydown: (
    amount: number,
    consent: boolean,
    initiator?: "user" | "agent"
  ) => Promise<ActionResult>;
  limitIncrease: (consent: boolean) => Promise<ActionResult>;
  updateSettings: (patch: {
    utilGuard?: AutonomyLevel;
    autoCap?: number;
    autopayGuard?: AutonomyLevel;
    scenario?: Scenario;
    bankBalance?: number;
    safetyBuffer?: number;
    onboarded?: boolean;
    skipped?: boolean;
    bankConsent?: "granted" | "mock" | "declined";
  }) => Promise<void>;
  autopay: (intent: "arm" | "simulate-due-date", consent: boolean) => Promise<ActionResult>;
  resetDemo: () => Promise<void>;
  /** last chat turn's tool trace — surfaced on the case-study rail */
  lastChatTrace: ToolTrace[] | null;
  reportChat: (reply: {
    trace: ToolTrace[];
    source?: LlmSource | "canned";
    model?: string;
    fallback?: LlmFallback;
  }) => void;
  /** POST to an API route with the client-held state snapshot attached */
  post: <T = Record<string, unknown>>(path: string, payload?: Record<string, unknown>) => Promise<T>;
  /** the consent bottom sheet — the only surface that moves money */
  sheet: SheetState;
  openSheet: (sheet: NonNullable<SheetState>) => void;
  closeSheet: () => void;
}

export type SheetState = { type: "paydown"; amount?: number } | { type: "limit-increase" } | null;

const GuardianContext = createContext<GuardianContextValue | null>(null);

export function useGuardian(): GuardianContextValue {
  const ctx = useContext(GuardianContext);
  if (!ctx) throw new Error("useGuardian must be used inside GuardianProvider");
  return ctx;
}

export function GuardianProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<AppState | null>(null);
  const [facts, setFacts] = useState<GuardianFacts | null>(null);
  const [loading, setLoading] = useState(true);
  const [lastVerdict, setLastVerdict] = useState<PolicyVerdict | null>(null);
  const [justActed, setJustActed] = useState<ActionLogEntry | null>(null);
  const [lastSource, setLastSource] = useState<LlmSource | "canned" | null>(null);
  const [lastModel, setLastModel] = useState<string | null>(null);
  const [paymentRail, setPaymentRail] = useState<PaymentRail | null>(null);
  const [lastFallback, setLastFallback] = useState<LlmFallback | null>(null);
  const [autoActed, setAutoActed] = useState(false);
  const [lastChatTrace, setLastChatTrace] = useState<ToolTrace[] | null>(null);
  const [sheet, setSheet] = useState<SheetState>(null);
  const explainCache = useRef(new Map<string, Explanation>());
  const autoAttempted = useRef(false);
  /** latest snapshot, readable synchronously by request helpers */
  const stateRef = useRef<AppState | null>(null);

  const openSheet = useCallback((s: NonNullable<SheetState>) => setSheet(s), []);
  const closeSheet = useCallback(() => setSheet(null), []);

  /**
   * Adopt a server echo of the state. The browser is the source of truth
   * (serverless instances share nothing), so each snapshot is persisted.
   * Only snapshots at least as new as ours are applied — a slow read can
   * never revert a write. `force` is for hydration and resets.
   */
  const apply = useCallback(
    (data: { state?: AppState; facts?: GuardianFacts; rail?: PaymentRail }, force = false) => {
      if (data?.rail) setPaymentRail(data.rail);
      if (!data?.state) return;
      const current = stateRef.current;
      if (!force && current && data.state.rev < current.rev) return;
      stateRef.current = data.state;
      setState(data.state);
      if (data.facts) setFacts(data.facts);
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data.state));
      } catch {}
    },
    []
  );

  const post = useCallback(
    async <T,>(path: string, payload: Record<string, unknown> = {}, method = "POST"): Promise<T> => {
      const res = await fetch(path, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, state: stateRef.current }),
      });
      const data = await res.json();
      apply(data);
      return data as T;
    },
    [apply]
  );

  const refresh = useCallback(async () => {
    await post("/api/guardian/evaluate");
  }, [post]);

  // Hydrate: the saved snapshot if there is one (validated server-side,
  // re-seeded if stale), else a fresh seed. Nothing renders until this lands,
  // so the onboarding gate never acts on a placeholder state.
  useEffect(() => {
    let saved: AppState | null = null;
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch {}
    (async () => {
      try {
        const res = saved
          ? await fetch("/api/guardian/evaluate", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ state: saved }),
            })
          : await fetch("/api/state");
        apply(await res.json(), true);
      } finally {
        setLoading(false);
      }
    })();
  }, [apply]);

  const explain = useCallback(
    async (kind: ExplainKind): Promise<Explanation> => {
      const cached = explainCache.current.get(kind);
      if (cached) return cached;
      const explanation = await post<Explanation>("/api/guardian/explain", { kind });
      explainCache.current.set(kind, explanation);
      setLastSource(explanation.source);
      setLastModel(explanation.model ?? null);
      setLastFallback(explanation.fallback ?? null);
      return explanation;
    },
    [post]
  );

  const paydown = useCallback(
    async (
      amount: number,
      consent: boolean,
      initiator: "user" | "agent" = "user"
    ): Promise<ActionResult> => {
      const data = await post<ActionResult>("/api/actions/paydown", { amount, consent, initiator });
      setLastVerdict(data.verdict ?? null);
      if (data.ok) {
        explainCache.current.clear();
        setJustActed(data.entry ?? null);
        if (initiator === "agent") setAutoActed(true);
      }
      return data;
    },
    [post]
  );

  const limitIncrease = useCallback(
    async (consent: boolean): Promise<ActionResult> => {
      const data = await post<ActionResult>("/api/actions/limit-increase", { consent });
      setLastVerdict(data.verdict ?? null);
      if (data.ok) setJustActed(data.entry ?? null);
      return data;
    },
    [post]
  );

  const updateSettings = useCallback(
    async (patch: {
      utilGuard?: AutonomyLevel;
      autoCap?: number;
      autopayGuard?: AutonomyLevel;
      scenario?: Scenario;
      bankBalance?: number;
      safetyBuffer?: number;
      onboarded?: boolean;
      skipped?: boolean;
      bankConsent?: "granted" | "mock" | "declined";
    }) => {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...patch, state: stateRef.current }),
      });
      const data = await res.json();
      // settings change autonomy behaviour → allow the agent to re-evaluate
      autoAttempted.current = false;
      if (patch.bankBalance !== undefined || patch.safetyBuffer !== undefined || patch.bankConsent) {
        // money inputs change every derived number → stale explanations out
        explainCache.current.clear();
      }
      if (patch.scenario) {
        // scenario switch re-seeds everything
        explainCache.current.clear();
        setJustActed(null);
        setLastVerdict(null);
        setAutoActed(false);
        setLastChatTrace(null);
        try {
          sessionStorage.removeItem("guardian-chat");
        } catch {}
      }
      apply(data, Boolean(patch.scenario));
    },
    [apply]
  );

  const autopay = useCallback(
    async (intent: "arm" | "simulate-due-date", consent: boolean): Promise<ActionResult> => {
      const data = await post<ActionResult>("/api/actions/autopay", { intent, consent });
      if (data.verdict) setLastVerdict(data.verdict);
      if (data.ok && data.entry) setJustActed(data.entry);
      return data;
    },
    [post]
  );

  const reportChat = useCallback(
    (reply: { trace: ToolTrace[]; source?: LlmSource | "canned"; model?: string; fallback?: LlmFallback }) => {
      setLastChatTrace(reply.trace.length > 0 ? reply.trace : null);
      if (reply.source) {
        setLastSource(reply.source);
        setLastModel(reply.model ?? null);
        setLastFallback(reply.fallback ?? null);
      }
    },
    []
  );

  const resetDemo = useCallback(async () => {
    const res = await fetch("/api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ state: stateRef.current }),
    });
    explainCache.current.clear();
    autoAttempted.current = false;
    setJustActed(null);
    setLastVerdict(null);
    setAutoActed(false);
    setLastChatTrace(null);
    try {
      sessionStorage.removeItem("guardian-chat");
    } catch {}
    apply(await res.json(), true);
  }, [apply]);

  // Autonomous mode: when the Guardian triggers and autonomy is granted, the
  // agent acts on its own — but only through the same policy gate as everyone
  // else, capped by the user's auto-cap and the safety buffer.
  useEffect(() => {
    if (!state || !facts) return;
    if (autoAttempted.current) return;
    if (state.settings.utilGuard !== "auto") return;
    if (!facts.triggered || !facts.bankDataAvailable) return;
    const amount = Math.min(facts.affordableNow, state.settings.autoCap);
    if (amount <= 0) return;
    autoAttempted.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    paydown(amount, false, "agent");
  }, [state, facts, paydown]);

  const value = useMemo(
    () => ({
      state,
      facts,
      loading,
      lastVerdict,
      justActed,
      lastSource,
      lastModel,
      paymentRail,
      lastFallback,
      autoActed,
      refresh,
      explain,
      paydown,
      limitIncrease,
      updateSettings,
      autopay,
      resetDemo,
      lastChatTrace,
      reportChat,
      post,
      sheet,
      openSheet,
      closeSheet,
    }),
    [
      state,
      facts,
      loading,
      lastVerdict,
      justActed,
      lastSource,
      lastModel,
      paymentRail,
      lastFallback,
      autoActed,
      refresh,
      explain,
      paydown,
      limitIncrease,
      updateSettings,
      autopay,
      resetDemo,
      lastChatTrace,
      reportChat,
      post,
      sheet,
      openSheet,
      closeSheet,
    ]
  );

  return (
    <GuardianContext.Provider value={value}>{children}</GuardianContext.Provider>
  );
}
