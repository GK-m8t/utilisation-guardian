import { NextRequest } from "next/server";
import { appendLog, getState, resetState, touch } from "@/lib/store";
import { respond, withState } from "@/lib/respond";
import { dayLabel, inr } from "@/lib/format";
import { AUTONOMY_LEVELS, AUTONOMY_NAME } from "@/lib/autonomy";

export const dynamic = "force-dynamic";

/**
 * Update the trust dials, the auto-move cap, the money inputs, bank consent,
 * onboarding completion, or the demo scenario. Every user-visible change
 * lands in the Activity log in plain words.
 */
export async function PATCH(req: NextRequest) {
  return withState(req, (body) => {
    // Scenario switch re-seeds the whole demo (fresh state, fresh log),
    // keeping first-run setup done so the user isn't bounced to onboarding.
    if (body.scenario === "simple" || body.scenario === "messy") {
      if (body.scenario !== getState().scenario) {
        const wasOnboarded = getState().onboarded;
        const state = resetState(body.scenario);
        state.onboarded = wasOnboarded;
        return respond({ ok: true });
      }
    }

    const state = getState();
    const today = dayLabel(state.demo.monthLabel, state.demo.today);
    const changes: string[] = [];

    // Bank consent outcome (AA simulator grant, mock link, or a decline).
    if (body.bankConsent === "granted" || body.bankConsent === "mock") {
      const balance = Number(body.bankBalance);
      if (Number.isFinite(balance) && balance >= 0) state.bank.balance = Math.round(balance);
      else if (state.bank.balance === null) state.bank.balance = 38_000;
      state.bankLink = body.bankConsent === "granted" ? "aa" : "mock";
      appendLog({
        date: today,
        type: "consent",
        note:
          body.bankConsent === "granted"
            ? `You shared HDFC savings ··4821 once, read-only, via Account Aggregator (simulator). Consent on record; balance ${inr(state.bank.balance as number)}.`
            : `You connected HDFC savings ··4821, read-only. Balance ${inr(state.bank.balance as number)}.`,
      });
    } else if (body.bankConsent === "declined") {
      state.bank.balance = null; // missing signal → the policy gate forces propose-only
      state.bankLink = "declined";
      appendLog({
        date: today,
        type: "consent",
        note: "You declined bank sharing. Nothing was shared — without a bank signal I’ll only warn and propose, never move money.",
      });
    }

    if (AUTONOMY_LEVELS.includes(body.utilGuard) && body.utilGuard !== state.settings.utilGuard) {
      state.settings.utilGuard = body.utilGuard;
      changes.push(`utilisation guard → ${AUTONOMY_NAME[state.settings.utilGuard]}`);
    }

    if (AUTONOMY_LEVELS.includes(body.autopayGuard) && body.autopayGuard !== state.settings.autopayGuard) {
      state.settings.autopayGuard = body.autopayGuard;
      if (body.autopayGuard === "off") state.autopay = { armed: false, note: null };
      changes.push(`autopay guard → ${AUTONOMY_NAME[state.settings.autopayGuard]}`);
    }

    const cap = Number(body.autoCap);
    if (body.autoCap !== undefined && Number.isFinite(cap) && cap >= 0 && cap !== state.settings.autoCap) {
      state.settings.autoCap = Math.round(cap);
      changes.push(`auto-move cap → ${inr(state.settings.autoCap)}`);
    }

    // "Your money" inputs (demo overrides) — the rules engine re-derives everything from these.
    const bankBalance = Number(body.bankBalance);
    if (
      body.bankConsent === undefined &&
      body.bankBalance !== undefined &&
      Number.isFinite(bankBalance) &&
      bankBalance >= 0 &&
      bankBalance !== state.bank.balance
    ) {
      state.bank.balance = Math.round(bankBalance);
      changes.push(`bank balance → ${inr(state.bank.balance)}`);
    }

    const safetyBuffer = Number(body.safetyBuffer);
    if (
      body.safetyBuffer !== undefined &&
      Number.isFinite(safetyBuffer) &&
      safetyBuffer >= 0 &&
      safetyBuffer !== state.bank.safetyBuffer
    ) {
      state.bank.safetyBuffer = Math.round(safetyBuffer);
      changes.push(`essentials cushion → ${inr(state.bank.safetyBuffer)}`);
    }

    if (body.onboarded === true && !state.onboarded) {
      state.onboarded = true;
      // First-run choices are recorded as one setup entry, even when they
      // match the defaults — "what did I agree to?" must be answerable.
      const s = state.settings;
      const parts = [
        AUTONOMY_NAME[s.utilGuard],
        ...(s.utilGuard === "auto" ? [`cap ${inr(s.autoCap)}`] : []),
        `cushion ${inr(state.bank.safetyBuffer)}`,
        state.bankLink === "declined" ? "no bank linked" : state.bankLink === "aa" ? "bank linked via AA" : "bank connected",
      ];
      appendLog({
        date: today,
        type: "setup",
        note: body.skipped
          ? `You skipped setup — the Guardian runs on defaults: ${parts.join(" · ")}. Change any of it in Settings.`
          : `You set up the Guardian: ${parts.join(" · ")}.`,
      });
    } else if (changes.length > 0) {
      appendLog({ date: today, type: "settings-change", note: `You updated the Guardian: ${changes.join("; ")}.` });
    } else if (typeof body.onboarded === "boolean" && body.onboarded !== state.onboarded) {
      state.onboarded = body.onboarded;
    }

    touch();
    return respond({ ok: true, settings: state.settings, scenario: state.scenario });
  });
}
