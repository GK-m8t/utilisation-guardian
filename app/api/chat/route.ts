import { NextRequest, NextResponse } from "next/server";
import { runChat } from "@/lib/chatAgent";
import { getState } from "@/lib/store";
import { withState } from "@/lib/respond";
import type { ChatMessage } from "@/lib/types";

export const dynamic = "force-dynamic";

/**
 * Grounded chat endpoint. The reply carries the full tool trace so the UI
 * can show "how I worked this out" — the proof the answer is grounded in
 * deterministic tools, not generated numbers.
 */
export async function POST(req: NextRequest) {
  return withState(req, (body) => handle(body));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function handle(body: Record<string, any>) {
  const raw = Array.isArray(body?.messages) ? body.messages : [];
  const messages: ChatMessage[] = raw
    .filter(
      (m: unknown): m is ChatMessage =>
        !!m &&
        typeof m === "object" &&
        ((m as ChatMessage).role === "user" || (m as ChatMessage).role === "assistant") &&
        typeof (m as ChatMessage).content === "string"
    )
    .map((m: ChatMessage) => ({
      role: m.role,
      content: m.content,
      toolsUsed: Array.isArray(m.toolsUsed)
        ? m.toolsUsed.filter((t): t is string => typeof t === "string").slice(0, 8)
        : undefined,
    }))
    .slice(-12); // session memory: recent turns only, held client-side

  if (messages.length === 0 || messages[messages.length - 1].role !== "user") {
    return NextResponse.json({ error: "messages must end with a user turn" }, { status: 400 });
  }

  const reply = await runChat(getState(), messages);
  return NextResponse.json(reply); // read-only: chat never mutates state
}
