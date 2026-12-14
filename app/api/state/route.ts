import { NextRequest } from "next/server";
import { getState, resetState, runWithState } from "@/lib/store";
import { respond, withState } from "@/lib/respond";

export const dynamic = "force-dynamic";

/** Read the client's snapshot back with fresh facts (or a fresh seed if none). */
export async function GET() {
  // No snapshot on GET → a fresh seed, scoped to this request.
  return runWithState(undefined, () => respond({}));
}

/** Reset the demo back to the seeded scenario (keeps the scenario unless given). */
export async function POST(req: NextRequest) {
  return withState(req, (body) => {
    resetState(body.scenario === "simple" || body.scenario === "messy" ? body.scenario : getState().scenario);
    return respond({ ok: true });
  });
}
