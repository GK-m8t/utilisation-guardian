import { NextRequest, NextResponse } from "next/server";
import { bankProvider } from "@/lib/connectors/bank";
import { paymentProviderLabel } from "@/lib/connectors/payment";
import { cooldownRemainingSec, probeEntry, resolveChain } from "@/lib/llm";

export const dynamic = "force-dynamic";

/**
 * Deployment diagnostics for the LLM layer. Reports the resolved fallback
 * chain (never a key) and any cooldowns. With ?probe=1 it makes one real
 * call to EVERY entry, so you can see side by side which models your keys
 * can actually use.
 */
export async function GET(req: NextRequest) {
  const chain = resolveChain({ includeCooling: true });
  const first = resolveChain()[0] ?? chain[0] ?? null;

  const status = {
    connectors: { bank: bankProvider(), payment: paymentProviderLabel() },
    provider: first?.provider ?? null,
    model: first?.model ?? null,
    keyPresent: chain.length > 0,
    chain: chain.map((e) => ({ ...e, coolingDownSec: cooldownRemainingSec(e) })),
  };

  if (req.nextUrl.searchParams.get("probe") !== "1") {
    return NextResponse.json(status);
  }

  if (chain.length === 0) {
    return NextResponse.json({
      ...status,
      probe: { ok: false, detail: "no provider configured — set GEMINI_API_KEY and/or GROQ_API_KEY" },
      probes: [],
    });
  }

  const probes = await Promise.all(chain.map(async (e) => ({ ...e, ...(await probeEntry(e)) })));
  const firstOk = probes.find((p) => p.ok);
  return NextResponse.json({
    ...status,
    // the model that would answer right now, after this probe's results
    provider: firstOk?.provider ?? null,
    model: firstOk?.model ?? null,
    probe: firstOk
      ? { ok: true, detail: `${firstOk.provider}:${firstOk.model} answering` }
      : { ok: false, detail: probes.map((p) => `${p.provider}:${p.model} → ${p.detail}`).join(" | ") },
    probes,
  });
}
