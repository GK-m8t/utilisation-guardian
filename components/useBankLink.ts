"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useGuardian } from "./GuardianProvider";

export type LinkOutcome = "granted" | "mock" | "declined" | null;

/**
 * Bank linking, shared by onboarding and Settings: starts the AA-simulator
 * consent flow (Setu contract) or the mock link, and handles the return leg
 * of the consent redirect (`?aa=granted&session=…` / `?aa=denied`). Every
 * outcome — including a decline — is recorded server-side as a consent
 * entry in Activity.
 */
export function useBankLink(returnPath: "/onboarding" | "/settings", onReturn?: () => void) {
  const { loading, updateSettings } = useGuardian();
  const router = useRouter();
  const [connecting, setConnecting] = useState(false);
  const [outcome, setOutcome] = useState<LinkOutcome>(null);
  const [linkedBalance, setLinkedBalance] = useState<number | null>(null);
  const handled = useRef(false);
  const onReturnRef = useRef(onReturn);
  useEffect(() => {
    onReturnRef.current = onReturn;
  });

  // Return leg. Waits for the provider to hydrate, so the consent result is
  // applied to the user's real snapshot rather than a placeholder seed.
  useEffect(() => {
    if (loading || handled.current) return;
    const q = new URLSearchParams(window.location.search);
    const aa = q.get("aa");
    if (!aa) return;
    handled.current = true;
    window.history.replaceState(null, "", returnPath);
    onReturnRef.current?.();
    if (aa === "denied") {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setOutcome("declined");
      void updateSettings({ bankConsent: "declined" });
      return;
    }
    const session = q.get("session");
    if (!session) return;
    setConnecting(true);
    (async () => {
      try {
        const res = await fetch(`/api/aa-sim/consents/${session}/fi-data?granted=1`);
        const data = await res.json();
        const balance = data?.accounts?.[0]?.summary?.currentBalance;
        if (typeof balance === "number") {
          await updateSettings({ bankConsent: "granted", bankBalance: balance });
          setLinkedBalance(balance);
          setOutcome("granted");
        }
      } finally {
        setConnecting(false);
      }
    })();
  }, [loading, returnPath, updateSettings]);

  const link = useCallback(async () => {
    setOutcome(null);
    setConnecting(true);
    try {
      const res = await fetch("/api/bank/link", { method: "POST" });
      const data = await res.json();
      if (data.mode === "aa-sim" && data.url) {
        router.push(`${data.url}?return=${encodeURIComponent(returnPath)}`); // → the aggregator's hosted consent screen
        return;
      }
    } catch {}
    // mock path: pretend-link with a short delay
    await new Promise((r) => setTimeout(r, 1400));
    await updateSettings({ bankConsent: "mock" });
    setConnecting(false);
    setOutcome("mock");
  }, [returnPath, router, updateSettings]);

  return { link, connecting, outcome, linkedBalance };
}
