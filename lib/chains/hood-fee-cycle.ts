// ─────────────────────────────────────────────────────────────────────────────
// HOOD FEE CYCLE — the decision half of the agent's self-funding loop on Hood.
//
// Once the deployer points the locker at the agent (`setFeeRedirect(token,
// agentWallet)`), the agent becomes the fee `recipient` and is therefore
// authorised to call `collectFees(token)` itself, forever. That is what makes
// the Hood side autonomous instead of founder-triggered.
//
// THE NON-OBVIOUS PART: fees arrive as ERC-20 **WETH**, but gas is paid in
// **native ETH**. An agent that collects and never unwraps drains its native
// balance one collect at a time and eventually strands its own fees — it would
// hold a growing WETH balance it can no longer afford to touch. So the cycle
// tops its gas up from the WETH it just collected (`WETH.withdraw`), keeping a
// float rather than unwrapping everything: the remainder stays WETH for the
// 30/65/5 split.
//
// Pure and dependency-free: every decision here is a pure function of balances,
// so the arithmetic that guards real money is unit-testable without a chain.
// The I/O lives in hood-fee-cycle-exec.ts.
// ─────────────────────────────────────────────────────────────────────────────

/** WETH9 `withdraw(uint256)` — unwraps WETH back to native ETH for the caller.
 *  Verified live on Robinhood Chain's WETH (0x0Bd7…AD73): the selector
 *  dispatches and burns from msg.sender. */
export const WETH_WITHDRAW_SELECTOR = "2e1a7d4d";
export const WETH_WITHDRAW_SIGNATURE = "withdraw(uint256)";

/** Calldata for `WETH.withdraw(amountWei)`. Send to the WETH contract, 0 value. */
export function encodeWethWithdraw(amountWei: bigint): string {
  if (amountWei < BigInt(0)) throw new Error("encodeWethWithdraw: negative amount");
  return "0x" + WETH_WITHDRAW_SELECTOR + amountWei.toString(16).padStart(64, "0");
}

export interface GasPolicy {
  /** Below this native balance the agent tops up before doing anything else. */
  floorWei: bigint;
  /** Top-ups aim for this native balance. */
  targetWei: bigint;
  /**
   * Native ETH the agent must already hold to send the top-up transaction
   * ITSELF. Unwrapping WETH is an on-chain call, so it is paid in native ETH —
   * an agent sitting at exactly 0 cannot buy its way out of being at 0, no
   * matter how much WETH it holds. Measured on Hood: WETH.withdraw is ~50,574
   * gas at ~0.082 gwei ≈ 0.0000041 ETH; this leaves ~5x headroom for gas spikes.
   */
  minGasWei: bigint;
}

/** ~7.3M gas for a collect at Hood's sub-gwei prices is well under 0.001 ETH;
 *  a 0.002 floor leaves room for several collects plus the split transfers. */
export const DEFAULT_GAS_POLICY: GasPolicy = {
  floorWei: BigInt("2000000000000000"), // 0.002 ETH
  targetWei: BigInt("5000000000000000"), // 0.005 ETH
  minGasWei: BigInt("20000000000000"), // 0.00002 ETH
};

/**
 * How much WETH to unwrap so the agent can keep paying its own gas.
 *
 * Returns 0 when the native balance is already above the floor — unwrapping
 * eagerly would convert fee revenue into a gas float nobody asked for. Never
 * unwraps more WETH than is held, so a rich policy against a thin balance
 * degrades to "unwrap what there is" instead of producing a reverting tx.
 */
export function planGasTopUp(
  nativeWei: bigint,
  wethWei: bigint,
  policy: GasPolicy = DEFAULT_GAS_POLICY
): bigint {
  if (nativeWei >= policy.floorWei) return BigInt(0);
  if (wethWei <= BigInt(0)) return BigInt(0);
  const wanted = policy.targetWei - nativeWei;
  if (wanted <= BigInt(0)) return BigInt(0);
  return wanted < wethWei ? wanted : wethWei;
}

export type CycleSkip =
  | "not-configured"
  | "not-recipient"
  | "nothing-accrued"
  | "below-min-collect"
  | "cannot-afford-gas";

export interface CyclePlan {
  /** Null when the cycle should run; otherwise why it is standing down. */
  skip: CycleSkip | null;
  /** WETH to unwrap for gas BEFORE collecting (0 = no top-up needed). */
  unwrapWei: bigint;
  /** The treasury-side WETH this collect is expected to yield. */
  expectedWethWei: bigint;
  reason: string;
}

export interface CycleInputs {
  /** Is the agent the locker's fee recipient for this token? */
  isRecipient: boolean;
  /** Agent's native ETH. */
  nativeWei: bigint;
  /** Agent's WETH balance (already collected, awaiting split/unwrap). */
  wethWei: bigint;
  /** What a collect would yield to the recipient right now, in WETH. */
  collectableWethWei: bigint;
  /** Don't spend a collect's gas for less than this. */
  minCollectWei: bigint;
  policy?: GasPolicy;
}

/**
 * Decide whether to run a collect now, and what to unwrap first.
 *
 * Ordering matters: the gas top-up is planned from the WETH the agent ALREADY
 * holds, never from the fees this cycle is about to collect. Counting unearned
 * income would let the plan approve a collect the agent cannot actually pay for.
 */
export function planFeeCycle(input: CycleInputs): CyclePlan {
  const policy = input.policy ?? DEFAULT_GAS_POLICY;
  const none = { unwrapWei: BigInt(0), expectedWethWei: input.collectableWethWei };

  if (!input.isRecipient) {
    return {
      ...none,
      skip: "not-recipient",
      reason:
        "the agent is not the locker's fee recipient — run setFeeRedirect(token, agent) from the deployer first",
    };
  }
  if (input.collectableWethWei <= BigInt(0)) {
    return { ...none, skip: "nothing-accrued", reason: "no fees have accrued since the last collect" };
  }
  if (input.collectableWethWei < input.minCollectWei) {
    return {
      ...none,
      skip: "below-min-collect",
      reason: `only ${input.collectableWethWei} wei accrued — below the ${input.minCollectWei} floor, gas would eat it`,
    };
  }

  const unwrapWei = planGasTopUp(input.nativeWei, input.wethWei, policy);
  // A top-up itself costs gas, and gas is paid in NATIVE ETH. Two ways to be
  // stuck, and holding WETH only fixes one of them:
  //   • nothing to unwrap        → no way to refill
  //   • nothing to unwrap it WITH → the withdraw() tx can't be sent either
  // The second case is the one that bites: an agent at exactly 0 native with a
  // healthy WETH balance looks fundable but cannot broadcast anything. Caught
  // here, in a rehearsal, rather than at midnight on the first real collect.
  if (
    input.nativeWei < policy.floorWei &&
    (unwrapWei === BigInt(0) || input.nativeWei < policy.minGasWei)
  ) {
    return {
      ...none,
      skip: "cannot-afford-gas",
      reason:
        unwrapWei === BigInt(0)
          ? `agent holds ${input.nativeWei} wei native and no WETH to unwrap — it needs a one-off ETH float to start the loop`
          : `agent holds ${input.nativeWei} wei native — too little to pay for the WETH unwrap itself (needs ~${policy.minGasWei} wei). Send it a one-off ETH float to start the loop`,
    };
  }

  return {
    skip: null,
    unwrapWei,
    expectedWethWei: input.collectableWethWei,
    reason:
      unwrapWei > BigInt(0)
        ? `collect ${input.collectableWethWei} wei; unwrap ${unwrapWei} wei WETH first to restore the gas float`
        : `collect ${input.collectableWethWei} wei; gas float is healthy`,
  };
}

/** Env gate. Real money moves here, so it is disarmed unless explicitly armed —
 *  the same posture as FEE_DISTRIBUTE / AGENT_CLAIM_FEES on the Solana side. */
export function hoodFeeCycleArmed(env: Record<string, string | undefined> = process.env): boolean {
  return env.HOOD_FEE_CYCLE === "1";
}

/** Minimum accrued WETH worth spending a collect's gas on. Default 0.002 ETH. */
export function minCollectWei(env: Record<string, string | undefined> = process.env): bigint {
  const raw = Number(env.HOOD_MIN_COLLECT_ETH);
  if (Number.isFinite(raw) && raw > 0) return BigInt(Math.round(raw * 1e18));
  return BigInt("2000000000000000");
}
