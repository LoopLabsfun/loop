import { NextResponse } from "next/server";
import { joinWaitlist } from "@/lib/waitlist";
import { uploadWaitlistMedia } from "@/lib/waitlist-upload";
import { verifyWaitlistProof, verifyEvmWaitlistProof, type LaunchProof } from "@/lib/signature";
import { isSolanaAddress } from "@/lib/api-guards";
import { limited } from "@/lib/rate-limit";

// Pre-launch a project (the launch waitlist). The wallet signs the canonical
// `looplabs.fun — pre-launch a project` message; we verify the ed25519 signature
// is genuine + recent AND that the signer IS the wallet, then (best-effort) upload
// any banner/token image and save the draft. Multipart so the images ride along in
// ONE signed request (a single wallet popup). Service-role write happens in
// lib/waitlist; the list is never publicly readable.
export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function str(form: FormData, key: string): string | null {
  const v = form.get(key);
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function fileOf(form: FormData, key: string): File | null {
  const v = form.get(key);
  return v && typeof v === "object" && "arrayBuffer" in v ? (v as File) : null;
}

export async function POST(req: Request) {
  const rl = limited("waitlist", req, { limit: 8, windowMs: 60_000 });
  if (rl) return rl;

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: "bad request" }, { status: 400 });
  }

  const wallet = str(form, "wallet");
  let proof: LaunchProof | null = null;
  try {
    const raw = str(form, "proof");
    proof = raw ? (JSON.parse(raw) as LaunchProof) : null;
  } catch {
    proof = null;
  }
  let evmProof: { address: string; signature: string; ts: number } | null = null;
  try {
    const raw = str(form, "evmProof");
    const p = raw ? (JSON.parse(raw) as { address?: string; signature?: string; ts?: unknown }) : null;
    evmProof = p?.address && p.signature ? { address: p.address, signature: p.signature, ts: Number(p.ts) } : null;
  } catch {
    evmProof = null;
  }

  // Two identities, one endpoint. Hood founders launch from an EVM wallet, so
  // they pre-launch from it too — a `personal_sign` proof instead of an ed25519
  // one. Whichever arrives, the signature IS the login: the identity is taken
  // from the VERIFIED proof, never from the body's `wallet` field.
  let identity: string;
  if (evmProof) {
    const verified = verifyEvmWaitlistProof(evmProof);
    if (!verified) {
      return NextResponse.json(
        { error: "that signature doesn't come from this EVM address" },
        { status: 401 }
      );
    }
    identity = verified;
  } else {
    if (!isSolanaAddress(wallet)) {
      return NextResponse.json({ error: "Connect a wallet to pre-launch." }, { status: 400 });
    }
    if (!proof?.pubkey || !proof.signature || !proof.message) {
      return NextResponse.json({ error: "missing signature" }, { status: 400 });
    }
    if (proof.pubkey !== wallet || !verifyWaitlistProof(proof, wallet)) {
      return NextResponse.json({ error: "signature does not prove this wallet" }, { status: 401 });
    }
    identity = wallet;
  }

  // Upload images in parallel — best-effort: an oversized/failed image (or a
  // pre-migration missing bucket) returns null and never blocks the draft.
  const banner = fileOf(form, "banner");
  const tokenImage = fileOf(form, "tokenImage");
  const [bannerUrl, tokenImageUrl] = await Promise.all([
    banner ? uploadWaitlistMedia(identity, "banner", banner) : Promise.resolve(null),
    tokenImage ? uploadWaitlistMedia(identity, "token", tokenImage) : Promise.resolve(null),
  ]);

  const feeRaw = str(form, "feeFounderPct");
  const r = await joinWaitlist(identity, {
    name: str(form, "name"),
    ticker: str(form, "ticker"),
    prompt: str(form, "prompt"),
    repo: str(form, "repo"),
    email: str(form, "email"),
    xHandle: str(form, "xHandle"),
    idea: str(form, "idea"),
    referrer: str(form, "referrer"),
    feeFounderPct: feeRaw == null ? null : Number(feeRaw),
    bannerUrl,
    tokenImageUrl,
    chain: str(form, "chain"),
  }, {
    // Entry-gate payment sigs (the first submit pays SOL fee + 1M $LOOP). Verified
    // on-chain in joinWaitlist; ignored unless the gate is armed.
    feeSig: str(form, "gateFeeSig"),
    loopSig: str(form, "gateLoopSig"),
  });
  if (!r.ok) {
    // 402 when the entry gate needs the toll paid first (the client then pays + re-submits).
    return NextResponse.json(
      { error: r.error ?? "failed", paymentRequired: Boolean(r.paymentRequired) },
      { status: r.paymentRequired ? 402 : 400 },
    );
  }
  return NextResponse.json({
    ok: true,
    already: Boolean(r.already),
    messaged: Boolean(r.messaged),
    banner: Boolean(bannerUrl),
    tokenImage: Boolean(tokenImageUrl),
  });
}
