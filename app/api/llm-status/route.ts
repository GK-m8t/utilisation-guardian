import { NextRequest, NextResponse } from "next/server";
import { bankProvider } from "@/lib/connectors/bank";
import { paymentProviderLabel } from "@/lib/connectors/payment";
import { keyPresent, modelFor, probeProvider, resolveProviders } from "@/lib/llm";

export const dynamic = "force-dynamic";

/**
 * Deployment diagnostics for the LLM layer. Reports the provider chain the
 * runtime resolved (never a key), and with ?probe=1 makes one real call to
 * the first provider so misconfiguration shows up as an actual error message
 * instead of a silent template fallback.
 */
export async function GET(req: NextRequest) {
  const chain = resolveProviders();
  const provider = chain[0] ?? null;

  const status = {
    connectors: { bank: bankProvider(), payment: paymentProviderLabel() },
    provider,
    model: provider ? modelFor(provider) : null,
    keyPresent: provider ? keyPresent(provider) : false,
    chain: chain.map((p) => ({ provider: p, model: modelFor(p), keyPresent: keyPresent(p) })),
  };

  if (req.nextUrl.searchParams.get("probe") !== "1") {
    return NextResponse.json(status);
  }

  const probe = provider
    ? await probeProvider(provider)
    : { ok: false, detail: "no provider configured — set GROQ_API_KEY or GEMINI_API_KEY" };
  return NextResponse.json({ ...status, probe });
}
