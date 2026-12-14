import type { AutonomyLevel } from "./types";

/**
 * One vocabulary for the trust dial, everywhere it appears: onboarding,
 * Settings, the Autopay guard, and the Activity log. Each surface writes its
 * own one-line description; the names never change.
 */
export const AUTONOMY_NAME: Record<AutonomyLevel, string> = {
  off: "Warn only",
  ask: "Ask first",
  auto: "Act for me",
};

export const AUTONOMY_LEVELS: AutonomyLevel[] = ["off", "ask", "auto"];

/** What each level means for the utilisation guard (pre-statement paydowns). */
export const UTIL_GUARD_DESC: Record<AutonomyLevel, string> = {
  off: "I flag the risk. Nothing moves, ever.",
  ask: "I propose; you approve each move.",
  auto: "I act within a cap you set. Never past your cushion.",
};

/** What each level means for the autopay guard (due-date payments). */
export const AUTOPAY_GUARD_DESC: Record<AutonomyLevel, string> = {
  off: "I’ll only remind you near the due date.",
  ask: "I line it up; you approve with a tap.",
  auto: "I pay on the due date — while your cushion holds.",
};

export const AUTO_CAP_MIN = 5_000;
export const AUTO_CAP_MAX = 30_000;
