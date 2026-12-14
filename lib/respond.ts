import { NextRequest, NextResponse } from "next/server";
import { evaluate } from "./rulesEngine";
import { getState, runWithState } from "./store";

/**
 * Route glue for the client-carried state (see lib/store.ts).
 *
 * `withState(req, handler)` parses the JSON body, binds getState() to the
 * snapshot in `body.state`, and runs the handler. `respond()` attaches the
 * (possibly mutated) snapshot and fresh rules-engine facts to the reply so
 * the client can persist them.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = Record<string, any>;

export async function withState(
  req: NextRequest,
  handler: (body: Body) => Promise<Response> | Response
): Promise<Response> {
  const body: Body = await req.json().catch(() => ({}));
  return runWithState(body?.state, () => handler(body ?? {}));
}

export function respond(data: Record<string, unknown>, init?: { status?: number }): NextResponse {
  const state = getState();
  return NextResponse.json({ ...data, state, facts: evaluate(state) }, init);
}
