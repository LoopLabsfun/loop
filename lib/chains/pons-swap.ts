// PONS SWAP — UniversalRouter calldata for buying/selling a Pons token.
//
// Pons tokens trade in a Uniswap V3 pool, so swapping them means going through
// a router. WHICH router is not a detail: Robinhood Chain hosts several
// independent v3 deployments, and the SwapRouter02s / QuoterV2s the explorer
// surfaces by name all report a DIFFERENT factory than Pons pools belong to.
// A v3 pool address is derived CREATE2-style from factory + tokens + fee, so
// routing through one of those silently addresses a pool that isn't ours. The
// router used here (PONS_UNIVERSAL_ROUTER) was taken from the $LOOP pool's own
// Swap logs — a contract observed trading against it. See pons.ts.
//
// EVERY SHAPE BELOW WAS READ FROM THE ROUTER'S VERIFIED SOURCE, not from the
// canonical Uniswap docs — because this deployment is a FORK and they differ:
// its V3_SWAP_EXACT_IN takes SIX inputs, not Uniswap's five. The extra trailing
// `uint256[] minHopPriceX36` is a per-hop price guard; an empty array means "no
// guard", which is what the live swaps on this pool pass. Encoding the
// canonical 5-param version produces calldata this router cannot decode.
//
// Pure encoder — no I/O — so the calldata is asserted byte-for-byte in tests
// and simulated with eth_call before anything is signed. Sending lives in the
// caller (the wallet), exactly like pons.ts.

import { PONS_PAIR_TOKEN, PONS_PERMIT2, PONS_POOL_FEE, PONS_UNIVERSAL_ROUTER } from "./pons";
import { HOOD_DEFAULT_RPC } from "./registry";

/** `execute(bytes commands, bytes[] inputs, uint256 deadline)` — the payable
 *  3-arg overload (the 2-arg one omits the deadline). */
export const EXECUTE_SELECTOR = "0x3593564c";

/** Command bytes, read from this router's Commands library. */
export const COMMAND = {
  V3_SWAP_EXACT_IN: 0x00,
  SWEEP: 0x04,
  WRAP_ETH: 0x0b,
  UNWRAP_WETH: 0x0c,
} as const;

/** Router address sentinels (Constants.sol): the router maps these to a real
 *  address at execution time, so we never have to name the user's wallet. */
export const MSG_SENDER = "0x0000000000000000000000000000000000000001";
export const ADDRESS_THIS = "0x0000000000000000000000000000000000000002";

const word = (hex: string) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
const uint = (v: bigint | number) => word(BigInt(v).toString(16));
const addr = (a: string) => word(a.replace(/^0x/, ""));
const bool = (b: boolean) => uint(b ? 1 : 0);

/** A v3 path: token ‖ fee(uint24) ‖ token. Single hop is all a Pons token needs
 *  (it is always paired directly against WETH). */
export function encodePath(tokenIn: string, tokenOut: string, fee = PONS_POOL_FEE): string {
  const f = fee.toString(16).padStart(6, "0");
  return (
    tokenIn.replace(/^0x/, "").toLowerCase() + f + tokenOut.replace(/^0x/, "").toLowerCase()
  );
}

/** Left-pad a byte string to a whole number of 32-byte words. */
function tail(hexNoPrefix: string): string {
  const bytes = hexNoPrefix.length / 2;
  const padded = hexNoPrefix.padEnd(Math.ceil(bytes / 32) * 64, "0");
  return uint(bytes) + padded;
}

/**
 * inputs[i] for V3_SWAP_EXACT_IN.
 *
 * Layout (6 params, head = 6 words):
 *   recipient, amountIn, amountOutMin, <offset to path>, payerIsUser,
 *   <offset to minHopPriceX36>
 * then the two dynamic tails. minHopPriceX36 is always empty here — we enforce
 * slippage with amountOutMin, which is a single end-to-end bound rather than a
 * per-hop one, and there is only ever one hop.
 */
export function encodeV3ExactIn(args: {
  recipient: string;
  amountIn: bigint;
  amountOutMin: bigint;
  path: string;
  payerIsUser: boolean;
}): string {
  const HEAD = 6 * 32;
  const pathTail = tail(args.path);
  const head =
    addr(args.recipient) +
    uint(args.amountIn) +
    uint(args.amountOutMin) +
    uint(HEAD) +
    bool(args.payerIsUser) +
    uint(HEAD + pathTail.length / 2);
  // Empty uint256[]: just a zero length word.
  return "0x" + head + pathTail + uint(0);
}

/** inputs[i] for WRAP_ETH / UNWRAP_WETH — (recipient, amount). */
export function encodeWrapUnwrap(recipient: string, amount: bigint): string {
  return "0x" + addr(recipient) + uint(amount);
}

/** ABI-encode execute(bytes,bytes[],uint256). */
export function encodeExecute(commands: number[], inputs: string[], deadline: bigint): string {
  const cmdBytes = commands.map((c) => c.toString(16).padStart(2, "0")).join("");
  // head: offset(commands), offset(inputs), deadline
  const HEAD = 3 * 32;
  const cmdTail = tail(cmdBytes);
  // bytes[]: length, then one offset per element, then each element's tail.
  const elems = inputs.map((i) => tail(i.replace(/^0x/, "")));
  let cursor = inputs.length * 32;
  const offsets = elems.map((e) => {
    const at = cursor;
    cursor += e.length / 2;
    return uint(at);
  });
  const inputsTail = uint(inputs.length) + offsets.join("") + elems.join("");
  return (
    EXECUTE_SELECTOR +
    uint(HEAD) +
    uint(HEAD + cmdTail.length / 2) +
    uint(deadline) +
    cmdTail +
    inputsTail
  );
}

export interface SwapCall {
  to: string;
  data: string;
  /** wei to attach; "0x0" for a sell. */
  value: bigint;
}

/**
 * BUY: native ETH → token.
 *
 * WRAP_ETH deposits the attached ETH into the router itself (ADDRESS_THIS),
 * then the swap pays from the router's own balance (payerIsUser = false) and
 * sends the token straight to the user. No approval is involved, which is why
 * a buy is a single transaction and a sell is not.
 */
export function buildBuy(args: {
  token: string;
  amountInWei: bigint;
  minTokensOut: bigint;
  deadline: bigint;
}): SwapCall {
  const data = encodeExecute(
    [COMMAND.WRAP_ETH, COMMAND.V3_SWAP_EXACT_IN],
    [
      encodeWrapUnwrap(ADDRESS_THIS, args.amountInWei),
      encodeV3ExactIn({
        recipient: MSG_SENDER,
        amountIn: args.amountInWei,
        amountOutMin: args.minTokensOut,
        path: encodePath(PONS_PAIR_TOKEN, args.token),
        payerIsUser: false,
      }),
    ],
    args.deadline
  );
  return { to: PONS_UNIVERSAL_ROUTER, data, value: args.amountInWei };
}

/**
 * SELL: token → native ETH.
 *
 * The router pulls the token from the user (payerIsUser = true), which goes
 * through Permit2 — so a sell needs the two approvals in `sellApprovals` FIRST.
 * The swap lands WETH on the router (ADDRESS_THIS) and UNWRAP_WETH converts it
 * and forwards ETH to the user.
 */
export function buildSell(args: {
  token: string;
  amountInTokens: bigint;
  minEthOut: bigint;
  deadline: bigint;
}): SwapCall {
  const data = encodeExecute(
    [COMMAND.V3_SWAP_EXACT_IN, COMMAND.UNWRAP_WETH],
    [
      encodeV3ExactIn({
        recipient: ADDRESS_THIS,
        amountIn: args.amountInTokens,
        amountOutMin: args.minEthOut,
        path: encodePath(args.token, PONS_PAIR_TOKEN),
        payerIsUser: true,
      }),
      encodeWrapUnwrap(MSG_SENDER, args.minEthOut),
    ],
    args.deadline
  );
  return { to: PONS_UNIVERSAL_ROUTER, data, value: BigInt(0) };
}

/** Apply a slippage floor in basis points (100 = 1%). */
export function withSlippage(amount: bigint, bps: number): bigint {
  return (amount * BigInt(10_000 - bps)) / BigInt(10_000);
}

/**
 * Dry-run a buy with eth_call before anything is signed.
 *
 * WHY BOTH CHECKS. A Pons pool can be very thin — $LOOP's held ~$78 of
 * liquidity the day it launched — so a buy that looks ordinary can simply be
 * more than the pool can fill. `ok` catches that before the user signs.
 *
 * `floorBinds` is the second, stricter question: does `amountOutMin` actually
 * bind? It re-runs the same trade with a floor nothing could satisfy and
 * requires a revert. A swap that "succeeds" with an impossible floor did not
 * really execute, and the slippage protection the user is relying on would be
 * decorative. Cheap to check, and the failure it rules out is the expensive
 * kind.
 *
 * The control MUST be larger than any achievable output or it proves nothing:
 * 2^128-1 is used because a plausible output here is already ~7e24 base units,
 * which a 2^80 "impossible" floor would quietly satisfy — a false alarm that
 * cost an afternoon.
 *
 * Best-effort by design: an RPC failure returns ok:false, which blocks the
 * trade. Refusing to trade is the safe direction when we cannot verify.
 */
export async function simulateBuy(
  call: SwapCall,
  from: string,
  token: string,
  amountInWei: bigint,
  rpcUrl = HOOD_DEFAULT_RPC
): Promise<{ ok: boolean; floorBinds: boolean }> {
  const ethCall = async (data: string): Promise<{ reverted: boolean }> => {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_call",
        params: [
          { from, to: call.to, data, value: "0x" + amountInWei.toString(16) },
          "latest",
        ],
      }),
    });
    const j = await res.json();
    return { reverted: Boolean(j?.error) };
  };

  try {
    const real = await ethCall(call.data);
    if (real.reverted) return { ok: false, floorBinds: false };
    // Same trade, a floor nothing could satisfy. This MUST revert.
    const control = buildBuy({
      token,
      amountInWei,
      minTokensOut: BigInt("0xffffffffffffffffffffffffffffffff"),
      deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
    });
    const guard = await ethCall(control.data);
    return { ok: true, floorBinds: guard.reverted };
  } catch {
    return { ok: false, floorBinds: false };
  }
}

// ── SELL: the Permit2 path ───────────────────────────────────────────────────
//
// A sell has the router PULL tokens from the user, and this router pulls through
// Permit2 rather than a direct allowance. That makes selling a 3-step flow, and
// there is no way around it: approving the router directly does nothing, because
// the router never calls transferFrom itself.
//
//   1. token.approve(PERMIT2, max)          — once per token, ever
//   2. PERMIT2.approve(token, router, ...)  — amount + expiry, per allowance
//   3. router.execute(...)                  — the swap
//
// Steps 1 and 2 are skipped when the existing allowances already cover the
// trade, so a repeat sell is usually a single transaction.

export const ERC20_APPROVE_SELECTOR = "0x095ea7b3";
export const PERMIT2_APPROVE_SELECTOR = "0x87517c45"; // approve(address,address,uint160,uint48)
export const PERMIT2_ALLOWANCE_SELECTOR = "0x927da105"; // allowance(address,address,address)
export const ERC20_ALLOWANCE_SELECTOR = "0xdd62ed3e";

const MAX_UINT256 = (BigInt(1) << BigInt(256)) - BigInt(1);
const MAX_UINT160 = (BigInt(1) << BigInt(160)) - BigInt(1);

/** Step 1 — let Permit2 move this token on the user's behalf. */
export function buildApproveePermit2(token: string): SwapCall {
  return {
    to: token,
    data: ERC20_APPROVE_SELECTOR + addr(PONS_PERMIT2) + uint(MAX_UINT256),
    value: BigInt(0),
  };
}

/** Step 2 — inside Permit2, let the router spend `amount` until `expiration`. */
export function buildPermit2Approve(token: string, expiration: number): SwapCall {
  return {
    to: PONS_PERMIT2,
    data:
      PERMIT2_APPROVE_SELECTOR +
      addr(token) +
      addr(PONS_UNIVERSAL_ROUTER) +
      uint(MAX_UINT160) +
      uint(expiration),
    value: BigInt(0),
  };
}

/** Which of the two approvals this sell still needs. */
export async function readSellAllowances(
  owner: string,
  token: string,
  amount: bigint,
  rpcUrl = HOOD_DEFAULT_RPC
): Promise<{ needsTokenApproval: boolean; needsPermit2Approval: boolean }> {
  const call = async (to: string, data: string): Promise<string | null> => {
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }),
      });
      const j = await res.json();
      return typeof j?.result === "string" ? j.result : null;
    } catch {
      return null;
    }
  };
  const erc20 = await call(token, ERC20_ALLOWANCE_SELECTOR + addr(owner) + addr(PONS_PERMIT2));
  const p2 = await call(
    PONS_PERMIT2,
    PERMIT2_ALLOWANCE_SELECTOR + addr(owner) + addr(token) + addr(PONS_UNIVERSAL_ROUTER)
  );
  // Unreadable ⇒ assume the approval is needed. Asking for an approval that
  // turns out to be redundant costs a click; skipping a needed one reverts.
  const erc20Ok = erc20 ? BigInt(erc20) >= amount : false;
  // Permit2 packs (amount uint160, expiration uint48, nonce uint48) — amount is
  // the low word, expiration the next.
  let p2Ok = false;
  if (p2 && p2.length >= 2 + 64 * 2) {
    const allowed = BigInt("0x" + p2.slice(2, 66));
    const expiry = BigInt("0x" + p2.slice(66, 130));
    p2Ok = allowed >= amount && expiry > BigInt(Math.floor(Date.now() / 1000));
  }
  return { needsTokenApproval: !erc20Ok, needsPermit2Approval: !p2Ok };
}

/** The same two-sided dry run the buy path uses, for a sell. */
export async function simulateSell(
  call: SwapCall,
  from: string,
  token: string,
  amountInTokens: bigint,
  rpcUrl = HOOD_DEFAULT_RPC
): Promise<{ ok: boolean; floorBinds: boolean }> {
  const ethCall = async (data: string): Promise<boolean> => {
    const res = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "eth_call",
        params: [{ from, to: call.to, data, value: "0x0" }, "latest"],
      }),
    });
    return Boolean((await res.json())?.error);
  };
  try {
    if (await ethCall(call.data)) return { ok: false, floorBinds: false };
    const control = buildSell({
      token,
      amountInTokens,
      minEthOut: BigInt("0xffffffffffffffffffffffffffffffff"),
      deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
    });
    return { ok: true, floorBinds: await ethCall(control.data) };
  } catch {
    return { ok: false, floorBinds: false };
  }
}
