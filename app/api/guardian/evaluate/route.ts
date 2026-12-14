import { NextRequest } from "next/server";
import { respond, withState } from "@/lib/respond";

export const dynamic = "force-dynamic";

/** Runs the deterministic rules engine. Every number the app shows comes from here. */
export async function POST(req: NextRequest) {
  return withState(req, () => respond({}));
}
