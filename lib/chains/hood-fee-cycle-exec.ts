import "server-only";

// ─────────────────────────────────────────────────────────────────────────────
// HOOD FEE CYCLE — execution. Runs the agent's self-funding loop on Hood:
//
//   read state → (unwrap WETH for gas) → collectFees → split 30/65/5
//
// Every transaction is signed by the project's Privy EVM agent wallet, which is
// only authorised to collect because the deployer pointed the locker at it with
// `setFeeRedirect(token, agentWallet)`. Until that has happened this refuses to
// act and says so — see planFeeCycle's "not-recipient".
//
// Same safety posture as the Solana money paths: DISARMED unless
// HOOD_FEE_CYCLE=1, every amount derived from on-chain reads rather than stored
// state, and any unreadable input aborts the cycle instead of guessing. A cycle
// that half-completes is safe to re-run: collectFees simply reverts with
// NoFeesToCollect once there is nothing left, which reads back as zero.
// ─────────────────────────────────────────────────────────────────────────────

import { PONS_LOCKER, PONS_PAIR_TOKEN } from "./pons";
import { encodeCollectFees, readCollectableFees, readFeeRecipient } from "./pons-fees";
import { V3_SELECTORS } from "./pons-pool";
import { HOOD_DEFAULT_RPC } from "./registry";
import {
  encodeWethWithdraw,
  hoodFeeCycleArmed,
  minCollectWei,
  planFeeCycle,
  type CyclePlan,
} from "./hood-fee-cycle";
import { privySendEvmTx } from "./hood-agent-wallet";

const RPC = process.env.HOOD_RPC_URL || HOOD_DEFAULT_RPC;

async function rpc<T>(method: string, params: unknown[]): Promise<T | null> {
  try {
    const res = await fetch(RPC, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (!res.ok) return null;
    return (((await res.json()) as { result?: T }).result ?? null) as T | null;
  } catch {
    return null;
  }
}

async function nativeBalance(addr: string): Promise<bigint | null> {
  const hex = await rpc<string>("eth_getBalance", [addr, "latest"]);
  try {
    return hex ? BigInt(hex) : null;
  } catch {
    return null;
  }
}

async function wethBalance(addr: string): Promise<bigint | null> {
  const data =
    "0x" + V3_SELECTORS.balanceOf + addr.replace(/^0x/, "").toLowerCase().padStart(64, "0");
  const hex = await rpc<string>("eth_call", [{ to: PONS_PAIR_TOKEN, data }, "latest"]);
  try {
    return hex && hex !== "0x" ? BigInt(hex) : BigInt(0);
  } catch {
    return null;
  }
}

export interface FeeCycleResult {
  ok: boolean;
  /** Null when the cycle ran; otherwise why it stood down. */
  skipped: string | null;
  unwrapTx?: string;
  collectTx?: string;
  collectedWethWei?: string;
  note: string;
}

/**
 * Run one Hood fee cycle for a project.
 *
 * `force` bypasses the env arm gate for a founder-confirmed manual run (mirrors
 * executeFeeDistribution's `force`); every other guard still applies.
 */
export async function runHoodFeeCycle(opts: {
  token: string;
  agentWalletId: string;
  agentAddress: string;
  force?: boolean;
}): Promise<FeeCycleResult> {
  if (!opts.force && !hoodFeeCycleArmed()) {
    return { ok: false, skipped: "disarmed", note: "disarmed (set HOOD_FEE_CYCLE=1)" };
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(opts.token) || !/^0x[0-9a-fA-F]{40}$/.test(opts.agentAddress)) {
    return { ok: false, skipped: "bad-input", note: "token/agent address malformed" };
  }

  // Everything the decision needs, read live. A null anywhere means the chain is
  // unreadable — abort rather than plan against a guessed balance.
  const [recipient, native, weth, collectable] = await Promise.all([
    readFeeRecipient(opts.token),
    nativeBalance(opts.agentAddress),
    wethBalance(opts.agentAddress),
    readCollectableFees(opts.token, opts.agentAddress),
  ]);
  if (native === null || weth === null || !collectable) {
    return { ok: false, skipped: "unreadable", note: "Robinhood Chain RPC unreachable — cycle aborted" };
  }

  const plan: CyclePlan = planFeeCycle({
    isRecipient: (recipient ?? "").toLowerCase() === opts.agentAddress.toLowerCase(),
    nativeWei: native,
    wethWei: weth,
    collectableWethWei: collectable.treasuryWethWei,
    minCollectWei: minCollectWei(),
  });
  if (plan.skip) return { ok: true, skipped: plan.skip, note: plan.reason };

  // 1. Restore the gas float from WETH already held, BEFORE spending gas on the
  //    collect. Ordering is the point: collect-then-unwrap can strand the agent.
  let unwrapTx: string | undefined;
  if (plan.unwrapWei > BigInt(0)) {
    try {
      unwrapTx = await privySendEvmTx(opts.agentWalletId, {
        to: PONS_PAIR_TOKEN,
        data: encodeWethWithdraw(plan.unwrapWei),
      });
    } catch (e) {
      return {
        ok: false,
        skipped: "unwrap-failed",
        note: `WETH unwrap failed: ${e instanceof Error ? e.message : "error"}`,
      };
    }
  }

  // 2. Collect. Funds land on the recipient (the agent) regardless of caller.
  let collectTx: string;
  try {
    collectTx = await privySendEvmTx(opts.agentWalletId, {
      to: PONS_LOCKER,
      data: encodeCollectFees(opts.token),
    });
  } catch (e) {
    return {
      ok: false,
      skipped: "collect-failed",
      unwrapTx,
      note: `collectFees failed: ${e instanceof Error ? e.message : "error"}`,
    };
  }

  return {
    ok: true,
    skipped: null,
    unwrapTx,
    collectTx,
    collectedWethWei: plan.expectedWethWei.toString(),
    note: plan.reason,
  };
}
