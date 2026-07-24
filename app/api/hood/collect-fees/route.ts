import { NextResponse } from "next/server";
import { getProject } from "@/lib/queries";
import { projectOnChain } from "@/lib/chains/deployments";
import { verifyCollectTx, readCollectableFees, readFeeRecipient } from "@/lib/chains/pons-fees";
import { recordSweepToLedger, getFeeLedger } from "@/lib/fee-ledger-store";
import { makeSplit } from "@/lib/fees";
import { supabaseAdmin } from "@/lib/supabase";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * The Hood half of the self-funding loop.
 *
 * GET  — how much is collectable right now for a Hood project, and where the
 *        creator share is routed. Read-only; powers the treasury card's
 *        "Collect fees" button (amount + a proof of the recipient).
 * POST — record a collect the founder ALREADY signed. The browser sends only a
 *        tx hash: the amount is re-derived from the chain's FeesClaimed log
 *        (verifyCollectTx), never trusted from the client, then split 30/65/5
 *        into the same fee_ledger the Solana side writes to.
 *
 * No signing happens here — the founder's own wallet sends the collect. This
 * route only verifies and accounts for it.
 */

/**
 * The project as it exists ON HOOD. A project's flat fields describe its HOME
 * chain — `loop`'s row is chain=solana with the Hood launch living in
 * project_chains — so reading them directly returned chain="solana" and this
 * route 404'd for the one project it exists for (and would have read fees for
 * the Solana mint if it hadn't). projectOnChain flattens the Hood deployment;
 * a project whose home already is Hood passes through unchanged.
 */
async function hoodProject(key: string) {
  const base = await getProject(key);
  if (!base) return null;
  const p = projectOnChain(base, "hood");
  if ((p.chain ?? "solana") !== "hood" || !p.mint) return null;
  return p;
}

/**
 * Insert the collect tx; true only if it's newly seen. Without a store we must
 * NOT credit the ledger — an un-dedupable write is exactly the replay this
 * guards against — so a missing table/config fails closed.
 */
async function claimCollect(txHash: string, projectKey: string, eth: number): Promise<boolean> {
  if (!supabaseAdmin) return false;
  const { error } = await supabaseAdmin
    .from("hood_fee_collects")
    .insert({ tx_hash: txHash.toLowerCase(), project_key: projectKey, eth });
  return !error;
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const key = (searchParams.get("project") || "loop").slice(0, 64);
  const p = await hoodProject(key);
  if (!p) return NextResponse.json({ error: "not a live Hood project" }, { status: 404 });

  const treasury = p.treasuryWallet ?? "";
  const [fees, recipient, ledger] = await Promise.all([
    treasury ? readCollectableFees(p.mint as string, treasury) : Promise.resolve(null),
    readFeeRecipient(p.mint as string),
    getFeeLedger(key),
  ]);
  // A zero redirect means the locker pays the launch deployer — which IS our
  // treasury, since the treasury sent the launch. Surface the effective one.
  const zero = "0x0000000000000000000000000000000000000000";
  const effectiveRecipient = !recipient || recipient === zero ? treasury : recipient;
  // Two destinations are legitimate. Launch sets the recipient to the treasury,
  // then the autonomy step (setFeeRedirect) points it at the AGENT wallet so the
  // agent funds itself — the intended end state. Reporting only "is it the
  // treasury" made that success look like a misconfiguration, and the token page
  // showed a permanent "fees are not going to the treasury" warning to everyone.
  const agent = p.agentWallet ?? "";
  const same = (a: string, b: string) => Boolean(a && b) && a.toLowerCase() === b.toLowerCase();
  const isTreasury = same(effectiveRecipient, treasury);
  const isAgent = same(effectiveRecipient, agent);
  return NextResponse.json(
    {
      projectKey: key,
      token: p.mint,
      treasury,
      agentWallet: agent || null,
      feeRecipient: effectiveRecipient,
      /** Where the creator share lands: ours (treasury/agent) or a stranger. */
      recipientRole: isTreasury ? "treasury" : isAgent ? "agent" : "other",
      routedToTreasury: isTreasury,
      protocolPct: fees?.protocolPct ?? null,
      collectableWei: fees ? fees.wethWei.toString() : "0",
      treasuryEth: fees ? Number(fees.treasuryWethWei) / 1e18 : 0,
      ledger,
    },
    { headers: { "Cache-Control": "no-store" } }
  );
}

export async function POST(req: Request) {
  let body: { txHash?: string; project?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }
  const key = (body.project || "loop").slice(0, 64);
  const txHash = (body.txHash || "").trim();
  const p = await hoodProject(key);
  if (!p) return NextResponse.json({ error: "not a live Hood project" }, { status: 404 });

  const claimed = await verifyCollectTx(txHash);
  if (!claimed) {
    return NextResponse.json(
      { error: "no verified collect in that transaction" },
      { status: 422 }
    );
  }
  // The log must be for THIS project's token — otherwise a collect on some
  // other Pons launch would credit our ledger.
  if (claimed.token.toLowerCase() !== (p.mint as string).toLowerCase()) {
    return NextResponse.json({ error: "collect is for a different token" }, { status: 422 });
  }

  const eth = Number(claimed.recipientWethWei) / 1e18;
  if (!(eth > 0)) {
    return NextResponse.json({ ok: true, recordedEth: 0, note: "nothing landed on the recipient" });
  }
  // Claim the tx BEFORE crediting. The amount can't be faked (it's re-derived
  // from the chain), but the same real hash could be POSTed repeatedly and each
  // replay added the same ETH to the ledger again — and this route is
  // unauthenticated, the hash being public on-chain. The unique tx_hash makes
  // recording idempotent.
  const fresh = await claimCollect(txHash, key, eth);
  if (!fresh) {
    return NextResponse.json(
      { ok: true, recordedEth: 0, note: "already recorded", ledger: await getFeeLedger(key) },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
  // Same split the Solana sweep uses — the ledger's native-unit columns hold
  // ETH for a Hood project, exactly as treasury_sol does.
  const ledger = await recordSweepToLedger(key, eth, makeSplit(p.feeFounderPct ?? 30));
  return NextResponse.json(
    { ok: true, recordedEth: eth, token: claimed.token, ledger },
    { headers: { "Cache-Control": "no-store" } }
  );
}
