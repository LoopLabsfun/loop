import { describe, expect, it } from "vitest";
import { keccak_256 } from "@noble/hashes/sha3";
import {
  DEFAULT_GAS_POLICY,
  encodeWethWithdraw,
  hoodFeeCycleArmed,
  minCollectWei,
  planFeeCycle,
  planGasTopUp,
  WETH_WITHDRAW_SELECTOR,
  WETH_WITHDRAW_SIGNATURE,
  type CycleInputs,
} from "./hood-fee-cycle";

const eth = (n: number) => BigInt(Math.round(n * 1e18));

describe("WETH withdraw encoding", () => {
  it("the selector is the keccak of its signature, not a typed constant", () => {
    const sel = Buffer.from(keccak_256(new TextEncoder().encode(WETH_WITHDRAW_SIGNATURE)))
      .toString("hex")
      .slice(0, 8);
    expect(sel).toBe(WETH_WITHDRAW_SELECTOR);
  });

  it("encodes the amount as one 32-byte word", () => {
    const data = encodeWethWithdraw(eth(1));
    expect(data.slice(0, 10)).toBe("0x" + WETH_WITHDRAW_SELECTOR);
    expect(data.length).toBe(10 + 64);
    expect(BigInt("0x" + data.slice(10))).toBe(eth(1));
  });

  it("refuses a negative amount", () => {
    expect(() => encodeWethWithdraw(BigInt(-1))).toThrow();
  });
});

describe("planGasTopUp", () => {
  it("does nothing while the gas float is healthy — fees stay fees", () => {
    expect(planGasTopUp(eth(0.01), eth(1))).toBe(BigInt(0));
  });

  it("tops up to target when below the floor", () => {
    // 0.001 native, floor 0.002, target 0.005 ⇒ unwrap 0.004
    expect(planGasTopUp(eth(0.001), eth(1))).toBe(eth(0.004));
  });

  it("never unwraps more WETH than it holds", () => {
    expect(planGasTopUp(BigInt(0), eth(0.0005))).toBe(eth(0.0005));
  });

  it("is a no-op with no WETH at all", () => {
    expect(planGasTopUp(BigInt(0), BigInt(0))).toBe(BigInt(0));
  });

  it("respects a custom policy", () => {
    const p = { floorWei: eth(0.5), targetWei: eth(2), minGasWei: eth(0.00002) };
    expect(planGasTopUp(eth(0.1), eth(10), p)).toBe(eth(1.9));
  });
});

const base: CycleInputs = {
  isRecipient: true,
  nativeWei: eth(0.01),
  wethWei: eth(0.05),
  collectableWethWei: eth(0.01),
  minCollectWei: eth(0.002),
};

describe("planFeeCycle", () => {
  it("runs when the agent is the recipient, fees accrued, gas healthy", () => {
    const p = planFeeCycle(base);
    expect(p.skip).toBeNull();
    expect(p.unwrapWei).toBe(BigInt(0));
  });

  it("stands down when the agent is NOT the recipient — the setFeeRedirect step", () => {
    const p = planFeeCycle({ ...base, isRecipient: false });
    expect(p.skip).toBe("not-recipient");
    expect(p.reason).toMatch(/setFeeRedirect/);
  });

  it("stands down when nothing has accrued", () => {
    expect(planFeeCycle({ ...base, collectableWethWei: BigInt(0) }).skip).toBe("nothing-accrued");
  });

  it("refuses to burn gas on dust", () => {
    const p = planFeeCycle({ ...base, collectableWethWei: eth(0.0001) });
    expect(p.skip).toBe("below-min-collect");
  });

  it("unwraps first when the gas float ran low", () => {
    const p = planFeeCycle({ ...base, nativeWei: eth(0.0005) });
    expect(p.skip).toBeNull();
    expect(p.unwrapWei).toBe(eth(0.0045));
    expect(p.reason).toMatch(/unwrap/);
  });

  it("reports the bootstrap deadlock instead of sending a doomed tx", () => {
    // No native ETH and no WETH held: the agent cannot pay for the very first
    // collect, and no amount of accrued fees changes that until someone funds it.
    const p = planFeeCycle({ ...base, nativeWei: BigInt(0), wethWei: BigInt(0) });
    expect(p.skip).toBe("cannot-afford-gas");
    expect(p.reason).toMatch(/one-off ETH float/);
  });

  it("plans the top-up from WETH ALREADY HELD, never from the pending collect", () => {
    // 1 ETH is about to be collected, but the agent holds no WETH yet. Counting
    // that unearned income would approve a collect it cannot pay gas for.
    const p = planFeeCycle({
      ...base,
      nativeWei: BigInt(0),
      wethWei: BigInt(0),
      collectableWethWei: eth(1),
    });
    expect(p.skip).toBe("cannot-afford-gas");
  });

  it("checks recipient status before anything else", () => {
    const p = planFeeCycle({ ...base, isRecipient: false, collectableWethWei: BigInt(0) });
    expect(p.skip).toBe("not-recipient");
  });
});

describe("env gates", () => {
  it("is disarmed unless HOOD_FEE_CYCLE=1", () => {
    expect(hoodFeeCycleArmed({})).toBe(false);
    expect(hoodFeeCycleArmed({ HOOD_FEE_CYCLE: "0" })).toBe(false);
    expect(hoodFeeCycleArmed({ HOOD_FEE_CYCLE: "true" })).toBe(false);
    expect(hoodFeeCycleArmed({ HOOD_FEE_CYCLE: "1" })).toBe(true);
  });

  it("min collect defaults to 0.002 ETH and honours an override", () => {
    expect(minCollectWei({})).toBe(eth(0.002));
    expect(minCollectWei({ HOOD_MIN_COLLECT_ETH: "0.01" })).toBe(eth(0.01));
    expect(minCollectWei({ HOOD_MIN_COLLECT_ETH: "junk" })).toBe(eth(0.002));
    expect(minCollectWei({ HOOD_MIN_COLLECT_ETH: "-1" })).toBe(eth(0.002));
  });

  it("the default policy leaves real headroom over a ~7.3M-gas collect", () => {
    // At 0.12 gwei a collect is ~0.0009 ETH; the floor must clear it comfortably.
    expect(DEFAULT_GAS_POLICY.floorWei).toBeGreaterThan(eth(0.0009));
    expect(DEFAULT_GAS_POLICY.targetWei).toBeGreaterThan(DEFAULT_GAS_POLICY.floorWei);
  });
});

describe("planFeeCycle — bootstrap gas (found in the 2026-07-25 rehearsal)", () => {
  // The live agent sat at EXACTLY 0 native ETH holding 0.00055 WETH. The old
  // guard only fired when there was no WETH at all, so this planned a
  // WETH.withdraw the agent could never pay for — gas is native, and 0 native
  // means no transaction can be broadcast at all.
  const accrued = {
    isRecipient: true,
    collectableWethWei: eth(0.05),
    minCollectWei: eth(0.002),
  };

  it("stands down at zero native even when it holds WETH", () => {
    const plan = planFeeCycle({ ...accrued, nativeWei: BigInt(0), wethWei: eth(0.00055) });
    expect(plan.skip).toBe("cannot-afford-gas");
    expect(plan.reason).toMatch(/unwrap itself|one-off ETH float/);
  });

  it("still reports the no-WETH case distinctly", () => {
    const plan = planFeeCycle({ ...accrued, nativeWei: BigInt(0), wethWei: BigInt(0) });
    expect(plan.skip).toBe("cannot-afford-gas");
    expect(plan.reason).toMatch(/no WETH to unwrap/);
  });

  it("proceeds once it holds enough native to pay for the unwrap", () => {
    const plan = planFeeCycle({ ...accrued, nativeWei: eth(0.0005), wethWei: eth(0.00055) });
    expect(plan.skip).toBeNull();
    expect(plan.unwrapWei > BigInt(0)).toBe(true);
  });

  it("needs no unwrap at all once the float is healthy", () => {
    const plan = planFeeCycle({ ...accrued, nativeWei: eth(0.005), wethWei: eth(0.00055) });
    expect(plan.skip).toBeNull();
    expect(plan.unwrapWei).toBe(BigInt(0));
  });
});
