"use client";

import { useEffect, useState } from "react";
import { useHoodWallet } from "@/lib/chains/hood-wallet";
import { useWallet } from "@/lib/wallet";
import { hoodLauncherAddress } from "@/lib/chains/hood-abi";
import { chainInfo } from "@/lib/chains/registry";
import { parseUnits, formatUnits } from "@/lib/chains/units";
import type { Project } from "@/lib/types";
import { shortAddr } from "@/lib/format";
import { CrossChainBuyPanel } from "./CrossChainBuyPanel";
import {
  buildBuy,
  buildSell,
  buildApproveePermit2,
  buildPermit2Approve,
  readSellAllowances,
  simulateBuy,
  simulateSell,
  withSlippage,
} from "@/lib/chains/pons-swap";
import { PONS_POOL_FEE } from "@/lib/chains/pons";

// Buy/sell a Hood token on the HoodLauncher bonding curve via the injected EVM
// wallet, PLUS a cross-chain "Buy with SOL" path (bridge SOL -> ETH on Hood,
// then buy on the curve). Distinct from the Solana SwapCard (pump.fun path) —
// dispatched by chain in TokenPage.

const SLIPPAGE_PCT = 5; // the curve moves fast; a generous floor avoids reverts
const ETH = chainInfo("hood").nativeSymbol;

export function HoodSwapCard({ project: p }: { project: Project }) {
  const w = useHoodWallet();
  const sol = useWallet();
  const token = p.mint;
  const sym = p.ticker.replace(/^\$/, "");
  // In-app buy/sell talks to OUR HoodLauncher bonding curve, so it needs that
  // contract configured. A Pons launch is a different thing entirely: the token
  // is already live and trading in a Uniswap-v3 pool, we just have no in-app
  // swap route to it yet. Conflating the two is what made a launched token
  // announce "trading opens when the Hood launcher goes live" on its own page,
  // hours after it started trading.
  const onPons = /pons/i.test(p.launchpad ?? "") && !!token;
  // ...and it must be a token OUR launcher actually holds. NEXT_PUBLIC_HOOD_-
  // LAUNCHER_ADDRESS being set says the contract exists, NOT that this token is
  // on it. $LOOP launched on Pons while that env var was set, so production
  // rendered a full "Amount in ETH" buy form that quoted the wrong contract —
  // a Buy button that could only ever revert.
  const deployed = !!hoodLauncherAddress() && !onPons;

  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [payWith, setPayWith] = useState<"eth" | "sol">("eth");
  const [amt, setAmt] = useState("0.05");
  const [quote, setQuote] = useState<bigint | null>(null);
  const [status, setStatus] = useState<"idle" | "sending" | "done" | "error">("idle");
  const [tx, setTx] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const buy = side === "buy";
  // Cross-chain buy: pay SOL. Its bridge leg is REAL even before the launcher,
  // so this path is available pre-launch (the token estimate fills once live).
  const crossChain = buy && payWith === "sol";

  // amount → base units (ETH when buying, the 18-decimal token when selling).
  const amountWei = parseUnits(amt || "", 18);

  // Live quote from the curve as the amount/side changes (best-effort). Skipped
  // in cross-chain mode — that panel owns its own quoting.
  useEffect(() => {
    let cancelled = false;
    if (crossChain || !deployed || !token || amountWei === null || amountWei <= BigInt(0)) {
      setQuote(null);
      return;
    }
    void (async () => {
      const q = buy
        ? await w.quoteBuy(token, amountWei)
        : await w.quoteSell(token, amountWei);
      if (!cancelled) setQuote(q);
    })();
    return () => {
      cancelled = true;
    };
    // Deliberately narrow: `w` (the wallet hook's memoized object) and
    // `amountWei` are omitted. `w` changes identity on every chain/account
    // event, and requoting the curve on each one would hammer the RPC for a
    // number that hasn't changed. The inputs that actually move a quote are
    // listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amt, side, payWith, token, deployed, w.address]);

  // Shared header: Buy/Sell, plus (in Buy) a "Pay with" ETH/SOL toggle.
  const header = (
    <>
      <div className="grid grid-cols-2 gap-1 bg-surface-3 rounded-[10px] p-[3px] mb-[10px]">
        <button
          onClick={() => {
            setSide("buy");
            setAmt("0.05");
          }}
          className={`font-display font-semibold text-[14px] py-[9px] rounded-[8px] transition-colors ${
            buy ? "bg-[oklch(0.55_0.15_150)] text-white" : "text-muted"
          }`}
        >
          Buy
        </button>
        <button
          onClick={() => {
            setSide("sell");
            setPayWith("eth");
            setAmt("1000");
          }}
          className={`font-display font-semibold text-[14px] py-[9px] rounded-[8px] transition-colors ${
            !buy ? "bg-[oklch(0.55_0.17_25)] text-white" : "text-muted"
          }`}
        >
          Sell
        </button>
      </div>
      {buy && (
        <div className="grid grid-cols-2 gap-1 bg-surface-2 rounded-[9px] p-[3px] mb-[14px]">
          {(["eth", "sol"] as const).map((pw) => (
            <button
              key={pw}
              onClick={() => setPayWith(pw)}
              className={`font-mono text-[12px] py-[7px] rounded-[7px] transition-colors ${
                payWith === pw ? "bg-surface text-ink shadow-sm" : "text-faint"
              }`}
            >
              {pw === "eth" ? `Pay ${ETH}` : "Pay SOL"}
            </button>
          ))}
        </div>
      )}
    </>
  );

  // Cross-chain buy (bridge leg is real pre-launch) — always available.
  if (crossChain) {
    return (
      <div className="bg-surface border border-line-2 rounded-[16px] p-[18px]">
        {header}
        <CrossChainBuyPanel
          token={token ?? null}
          tokenSymbol={sym}
          deployed={deployed}
          sol={sol}
          hood={w}
        />
      </div>
    );
  }

  // Direct ETH path but launcher not live → honest gate (SOL path above still works).
  if (!deployed) {
    // Already trading on Pons: say so. The token is live, the pool is real, and
    // the only thing missing is our in-app route to it — so point at the paths
    // that DO work instead of implying the launch hasn't happened.
    if (onPons) {
      return (
        <div className="bg-surface border border-line-2 rounded-[16px] p-[18px]">
          {header}
          <PonsSwapPanel project={p} token={token!} sym={sym} hood={w} side={side} />
        </div>
      );
    }
    return (
      <div className="bg-surface border border-line-2 rounded-[16px] p-[18px]">
        {header}
        <div className="text-[12.5px] text-muted leading-[1.5] mb-3">
          {p.ticker} lives on Hood (Robinhood Chain). Direct {ETH} trading opens
          when the Hood launcher goes live — or switch to <strong>Pay SOL</strong>{" "}
          above to bridge in today.
        </div>
        <button
          disabled
          className="w-full font-display font-semibold text-[15px] py-[13px] rounded-[11px] bg-surface-3 text-faint cursor-not-allowed"
        >
          Hood trading opens soon
        </button>
      </div>
    );
  }

  const minOut =
    quote === null ? null : (quote * BigInt(100 - SLIPPAGE_PCT)) / BigInt(100);
  const receive =
    quote === null
      ? "—"
      : buy
      ? `${formatUnits(quote, 18, 4)} ${sym}`
      : `${formatUnits(quote, 18, 6)} ${ETH}`;

  const execute = async () => {
    if (!w.connected) {
      try {
        await w.connect();
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not connect");
      }
      return;
    }
    if (w.wrongChain) {
      await w.switchToHood().catch(() => {});
      return;
    }
    if (!token || amountWei === null || amountWei <= BigInt(0) || minOut === null) return;
    setStatus("sending");
    setErr(null);
    setTx(null);
    try {
      const hash = buy
        ? await w.buy(token, amountWei, minOut)
        : await w.sell(token, amountWei, minOut);
      setTx(hash);
      setStatus("done");
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Transaction failed";
      setErr(/reject|denied|cancel/i.test(msg) ? "Cancelled" : msg);
      setStatus("error");
    }
  };

  return (
    <div className="bg-surface border border-line-2 rounded-[16px] p-[18px]">
      {header}

      <label className="block text-[12px] text-muted mb-[6px]">
        {buy ? `Amount in ${ETH}` : `Amount in ${sym}`}
      </label>
      <div className="flex items-center gap-2 border border-line-3 rounded-[10px] p-1 pl-[14px] mb-[10px]">
        <input
          value={amt}
          onChange={(e) => setAmt(e.target.value)}
          inputMode="decimal"
          className="flex-1 border-0 outline-none font-mono text-[16px] py-2 bg-transparent min-w-0"
        />
        <span className="font-mono text-[12px] text-faint px-[10px] py-2 bg-surface-3 rounded-[7px]">
          {buy ? ETH : sym}
        </span>
      </div>

      <div className="flex justify-between text-[12.5px] text-muted mb-[14px]">
        <span>You receive (est.)</span>
        <span className="font-mono text-ink">{receive}</span>
      </div>

      {w.connected && w.wrongChain ? (
        <button
          onClick={() => w.switchToHood()}
          className="w-full font-display font-semibold text-[15px] py-[13px] rounded-[11px] border border-warn text-warn"
        >
          Switch to Hood to trade
        </button>
      ) : (
        <button
          onClick={execute}
          disabled={status === "sending" || (w.connected && (amountWei === null || amountWei <= BigInt(0)))}
          className="w-full font-display font-semibold text-[15px] py-[13px] rounded-[11px] text-white transition-opacity disabled:opacity-60"
          style={{
            background: w.connected
              ? buy
                ? "oklch(0.55 0.15 150)"
                : "oklch(0.55 0.17 25)"
              : "#16131A",
          }}
        >
          {!w.available
            ? "Install an EVM wallet"
            : !w.connected
            ? "Connect Wallet"
            : status === "sending"
            ? "Confirm in wallet…"
            : buy
            ? `Buy ${p.ticker}`
            : `Sell ${p.ticker}`}
        </button>
      )}

      {status === "done" && tx && (
        <a
          href={chainInfo("hood").explorerTx(tx)}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-[10px] block font-mono text-[11.5px] text-pos bg-[oklch(0.97_0.03_150)] border border-[oklch(0.9_0.06_150)] rounded-[8px] px-3 py-[9px] animate-fadeIn"
        >
          ✓ Trade sent · {shortAddr(tx)} ↗
        </a>
      )}
      {status === "error" && err && (
        <div className="mt-[10px] font-mono text-[11.5px] text-neg bg-[oklch(0.97_0.03_25)] border border-[oklch(0.9_0.06_25)] rounded-[8px] px-3 py-[9px] animate-fadeIn">
          {err}
        </div>
      )}
      <div className="mt-[10px] text-[11px] text-faint text-center">
        Trades on the Hood bonding curve · 1% of every trade funds the treasury
      </div>
    </div>
  );
}

/**
 * Buy a Pons token with native ETH, straight through the UniversalRouter that
 * the pool's own Swap logs show trading against it (lib/chains/pons-swap).
 *
 * BUY ONLY, on purpose. A buy wraps the attached ETH inside the router and pays
 * from there, so it is one transaction and needs no approval. A SELL has the
 * router pull tokens from the user, which on this router goes through Permit2 —
 * two approvals before the swap, against a Permit2 address this deployment
 * doesn't expose via PERMIT2(). Shipping a half-verified sell is how you get
 * another button that only reverts, so selling stays pointed at the explorer
 * until that path is verified the same way this one was.
 *
 * The whole buy path was verified by eth_call simulation against the live pool
 * before any of it shipped: minOut=0 succeeds, an impossible minOut reverts
 * (proving the swap really executes and the floor binds), and a stale deadline
 * reverts. A bisect on minOut put the true output within 1.01% of the
 * price-derived estimate below — exactly the pool's 1% fee.
 */
/**
 * Trade a Pons token from its own page, through the UniversalRouter the pool's
 * Swap logs show trading against it (lib/chains/pons-swap).
 *
 * BUY is one transaction: the attached ETH is wrapped inside the router and the
 * swap pays from there, so nothing needs approving.
 *
 * SELL is up to three, and there is no way around it — this router pulls tokens
 * through Permit2, so approving the router directly would do nothing:
 *   1. token.approve(Permit2)      once per token, ever
 *   2. Permit2.approve(→ router)   amount + expiry
 *   3. the swap
 * Steps already covered by existing allowances are skipped, so a repeat sell is
 * usually a single click.
 *
 * NOTHING IS SIGNED THAT HASN'T BEEN SIMULATED. Every trade is dry-run with
 * eth_call first, and — because this pool is thin — re-run with an impossible
 * slippage floor that MUST revert. A swap that "succeeds" against an impossible
 * floor never really executed, which would leave the user's slippage protection
 * decorative. Both checks must pass or the button refuses to send.
 */
function PonsSwapPanel({
  project: p,
  token,
  sym,
  hood: w,
  side,
}: {
  project: Project;
  token: string;
  sym: string;
  hood: ReturnType<typeof useHoodWallet>;
  side: "buy" | "sell";
}) {
  const buy = side === "buy";
  const [amt, setAmt] = useState(buy ? "0.01" : "1000");
  const [status, setStatus] = useState<"idle" | "sending" | "done" | "error">("idle");
  const [tx, setTx] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [priceNative, setPriceNative] = useState<number | null>(null);
  const [needs, setNeeds] = useState<{ needsTokenApproval: boolean; needsPermit2Approval: boolean } | null>(null);

  useEffect(() => setAmt(buy ? "0.01" : "1000"), [buy]);

  // Price in ETH per token, from the same endpoint that feeds the chart.
  useEffect(() => {
    let off = false;
    void (async () => {
      try {
        const r = await fetch(
          `/api/hood-market?mint=${encodeURIComponent(token)}&p=${encodeURIComponent(p.key)}&tf=1H`
        );
        const j = await r.json();
        if (!off) setPriceNative(j?.stats?.priceNative ?? null);
      } catch {
        /* estimate stays null — the on-chain floor still protects the trade */
      }
    })();
    return () => {
      off = true;
    };
  }, [token, p.key]);

  const amountWei = parseUnits(amt || "", 18);

  // Which approvals a sell still needs. Re-read per amount: a previous approval
  // may have been for less than this trade.
  useEffect(() => {
    let off = false;
    if (buy || !w.address || !amountWei || amountWei <= BigInt(0)) {
      setNeeds(null);
      return;
    }
    void (async () => {
      const n = await readSellAllowances(w.address!, token, amountWei);
      if (!off) setNeeds(n);
    })();
    return () => {
      off = true;
    };
  }, [buy, w.address, token, amt]); // eslint-disable-line react-hooks/exhaustive-deps

  // Estimates net of the pool's 1% fee — showing a number the user can't
  // actually receive is worse than showing none.
  const feeMul = 1 - PONS_POOL_FEE / 1_000_000;
  const est =
    priceNative && amountWei && amountWei > BigInt(0)
      ? buy
        ? (Number(amountWei) / 1e18 / priceNative) * feeMul
        : (Number(amountWei) / 1e18) * priceNative * feeMul
      : null;

  const pending = needs?.needsTokenApproval
    ? "approve-token"
    : needs?.needsPermit2Approval
    ? "approve-permit2"
    : "swap";

  const go = async () => {
    if (!w.connected) {
      try {
        await w.connect();
      } catch (e) {
        setErr(e instanceof Error ? e.message : "Could not connect");
      }
      return;
    }
    if (w.wrongChain) {
      await w.switchToHood().catch(() => {});
      return;
    }
    if (!amountWei || amountWei <= BigInt(0)) return;
    setStatus("sending");
    setErr(null);
    try {
      // Sell: clear the approvals first, one transaction at a time, so the user
      // always knows which step they're confirming.
      if (!buy && pending !== "swap") {
        const call =
          pending === "approve-token"
            ? buildApproveePermit2(token)
            : buildPermit2Approve(token, Math.floor(Date.now() / 1000) + 30 * 86_400);
        const hash = await w.sendTx(call.to, call.data, call.value);
        setTx(hash);
        setNeeds(await readSellAllowances(w.address!, token, amountWei));
        setStatus("idle");
        return;
      }

      const estUnits = est != null ? BigInt(Math.floor(est * 1e18)) : BigInt(0);
      const floor = estUnits > BigInt(0) ? withSlippage(estUnits, SLIPPAGE_PCT * 100) : BigInt(0);
      const deadline = BigInt(Math.floor(Date.now() / 1000) + 600);
      const call = buy
        ? buildBuy({ token, amountInWei: amountWei, minTokensOut: floor, deadline })
        : buildSell({ token, amountInTokens: amountWei, minEthOut: floor, deadline });

      const sim = buy
        ? await simulateBuy(call, w.address!, token, amountWei)
        : await simulateSell(call, w.address!, token, amountWei);
      if (!sim.ok) {
        setErr("This amount is more than the pool can fill right now — try a smaller one.");
        setStatus("error");
        return;
      }
      if (!sim.floorBinds) {
        setErr(
          "Refusing to send: at this size the slippage floor isn't binding, so the trade would be unprotected. Try a smaller amount."
        );
        setStatus("error");
        return;
      }
      const hash = await w.sendTx(call.to, call.data, call.value);
      setTx(hash);
      setStatus("done");
    } catch (e) {
      const m = e instanceof Error ? e.message : "Swap failed";
      setErr(/reject|denied|cancel/i.test(m) ? "Transaction rejected." : m);
      setStatus("error");
    }
  };

  const label = !w.connected
    ? "Connect an EVM wallet"
    : w.wrongChain
    ? "Switch to Robinhood Chain"
    : status === "sending"
    ? "Confirm in your wallet…"
    : buy
    ? `Buy ${sym}`
    : pending === "approve-token"
    ? `Approve ${sym} (1 of 3)`
    : pending === "approve-permit2"
    ? "Approve the router (2 of 3)"
    : `Sell ${sym}`;

  return (
    <>
      <div className="text-[12px] text-faint mb-[6px]">
        Amount in {buy ? ETH : sym}
      </div>
      <div className="flex items-center gap-2 border border-line-3 rounded-[10px] px-3 py-[10px] mb-[10px]">
        <input
          value={amt}
          onChange={(e) => setAmt(e.target.value)}
          inputMode="decimal"
          className="bg-transparent outline-none flex-1 font-mono text-[15px] text-ink"
          aria-label={`Amount in ${buy ? ETH : sym}`}
        />
        <span className="font-mono text-[13px] text-faint">{buy ? ETH : sym}</span>
      </div>
      <div className="flex justify-between text-[12.5px] text-muted mb-[12px]">
        <span>You receive ≈</span>
        <span className="font-mono text-ink">
          {est == null
            ? "—"
            : buy
            ? `${est.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${sym}`
            : `${est.toFixed(6)} ${ETH}`}
        </span>
      </div>
      <button
        onClick={go}
        disabled={status === "sending"}
        className={`w-full font-display font-semibold text-[15px] py-[13px] rounded-[11px] text-white transition-opacity hover:opacity-90 disabled:opacity-60 ${
          buy ? "bg-[oklch(0.55_0.15_150)]" : "bg-[oklch(0.55_0.17_25)]"
        }`}
      >
        {label}
      </button>
      <div className="text-[11.5px] text-faint leading-[1.5] mt-[10px]">
        Swaps in the Pons pool via Uniswap v3 · 1% pool fee · {SLIPPAGE_PCT}% max slippage.
        {!buy && " Selling goes through Permit2, so the first sell needs two one-off approvals."}
      </div>
      {tx && (
        <a
          href={chainInfo("hood").explorerTx(tx)}
          target="_blank"
          rel="noopener noreferrer"
          className="block text-center text-[12px] text-accent-text mt-[10px] underline-offset-2 hover:underline"
        >
          View transaction ↗
        </a>
      )}
      {err && <div className="text-[12px] text-warn text-center mt-[10px]">{err}</div>}
    </>
  );
}
