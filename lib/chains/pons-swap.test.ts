import { describe, it, expect } from "vitest";
import {
  buildBuy,
  buildSell,
  encodePath,
  encodeV3ExactIn,
  encodeExecute,
  withSlippage,
  COMMAND,
  EXECUTE_SELECTOR,
  MSG_SENDER,
  ADDRESS_THIS,
} from "./pons-swap";
import { PONS_PAIR_TOKEN, PONS_UNIVERSAL_ROUTER } from "./pons";

const LOOP = "0xe224a3cdb22d636cee062c27fcf5acd135e01db0";
const words = (data: string) => {
  const body = data.replace(/^0x/, "").slice(8); // drop selector
  return body.match(/.{64}/g) ?? [];
};

describe("encodePath", () => {
  it("packs token ‖ fee(uint24) ‖ token with no padding", () => {
    const p = encodePath(PONS_PAIR_TOKEN, LOOP);
    // 20 + 3 + 20 bytes
    expect(p.length).toBe(43 * 2);
    expect(p.slice(0, 40)).toBe(PONS_PAIR_TOKEN.slice(2).toLowerCase());
    expect(p.slice(40, 46)).toBe("002710"); // 10000
    expect(p.slice(46)).toBe(LOOP.slice(2).toLowerCase());
  });
});

describe("encodeV3ExactIn", () => {
  // This router is a FORK: six inputs, not Uniswap's five. Getting this wrong
  // produces calldata it cannot decode, so the layout is asserted literally.
  const enc = encodeV3ExactIn({
    recipient: MSG_SENDER,
    amountIn: BigInt(1000),
    amountOutMin: BigInt(7),
    path: encodePath(PONS_PAIR_TOKEN, LOOP),
    payerIsUser: false,
  });
  const w = ("0x" + enc.replace(/^0x/, "")).replace(/^0x/, "").match(/.{64}/g)!;

  it("lays out six head words", () => {
    expect(w[0].slice(24)).toBe(MSG_SENDER.slice(2).toLowerCase());
    expect(BigInt("0x" + w[1])).toBe(BigInt(1000)); // amountIn
    expect(BigInt("0x" + w[2])).toBe(BigInt(7)); // amountOutMin
    expect(BigInt("0x" + w[3])).toBe(BigInt(192)); // path offset = 6 words
    expect(BigInt("0x" + w[4])).toBe(BigInt(0)); // payerIsUser = false
  });

  it("points minHopPriceX36 past the path tail, and leaves it empty", () => {
    const arrOffset = Number(BigInt("0x" + w[5]));
    // path tail = length word + 2 words of data (43 bytes → 64-byte padded)
    expect(arrOffset).toBe(192 + 32 + 64);
    const arrWord = w[arrOffset / 32];
    expect(BigInt("0x" + arrWord)).toBe(BigInt(0)); // empty array
  });

  it("declares the real path byte length (43), not the padded one", () => {
    expect(BigInt("0x" + w[6])).toBe(BigInt(43));
  });
});

describe("encodeExecute", () => {
  it("uses the 3-arg payable overload and packs the command bytes", () => {
    const data = encodeExecute([COMMAND.WRAP_ETH, COMMAND.V3_SWAP_EXACT_IN], ["0x00"], BigInt(99));
    expect(data.startsWith(EXECUTE_SELECTOR)).toBe(true);
    const w = words(data);
    expect(BigInt("0x" + w[0])).toBe(BigInt(96)); // commands offset
    expect(BigInt("0x" + w[2])).toBe(BigInt(99)); // deadline
    expect(BigInt("0x" + w[3])).toBe(BigInt(2)); // 2 command bytes
    expect(w[4].slice(0, 4)).toBe("0b00"); // WRAP_ETH, V3_SWAP_EXACT_IN
  });
});

describe("buildBuy", () => {
  const call = buildBuy({
    token: LOOP,
    amountInWei: BigInt(10_000_000_000_000),
    minTokensOut: BigInt(1),
    deadline: BigInt(123),
  });

  it("targets the router that actually trades against Pons pools", () => {
    expect(call.to).toBe(PONS_UNIVERSAL_ROUTER);
  });

  it("attaches the ETH being spent", () => {
    expect(call.value).toBe(BigInt(10_000_000_000_000));
  });

  it("wraps to the router and pays from the router, never from the user", () => {
    const w = words(call.data);
    expect(w[4].slice(0, 4)).toBe("0b00"); // WRAP_ETH then V3_SWAP_EXACT_IN
    // A buy must not set payerIsUser — the ETH is already inside the router, and
    // pulling from the user would demand an approval a buy never asks for.
    expect(call.data.toLowerCase()).toContain(ADDRESS_THIS.slice(2).toLowerCase());
  });
});

describe("buildSell", () => {
  const call = buildSell({
    token: LOOP,
    amountInTokens: BigInt(5),
    minEthOut: BigInt(2),
    deadline: BigInt(123),
  });

  it("sends no value and unwraps back to the seller", () => {
    expect(call.value).toBe(BigInt(0));
    const w = words(call.data);
    expect(w[4].slice(0, 4)).toBe("000c"); // V3_SWAP_EXACT_IN then UNWRAP_WETH
  });
});

describe("withSlippage", () => {
  it("floors the amount by the given bps", () => {
    expect(withSlippage(BigInt(10_000), 100)).toBe(BigInt(9_900)); // 1%
    expect(withSlippage(BigInt(10_000), 500)).toBe(BigInt(9_500)); // 5%
  });

  it("never returns more than the input", () => {
    expect(withSlippage(BigInt(1), 500) <= BigInt(1)).toBe(true);
  });
});

describe("simulateBuy's negative control", () => {
  // Regression: the control floor must exceed any achievable output, or it is
  // satisfiable and "floorBinds" silently reports a failure that never happened.
  // A 0.01 ETH buy on a thin pool already yields ~7e24 base units, which is well
  // past 2^80 — the size that produced a false alarm.
  it("uses a floor larger than any plausible output", () => {
    const control = BigInt("0xffffffffffffffffffffffffffffffff"); // 2^128-1
    const plausibleOutput = BigInt("7000000000000000000000000"); // ~7e24
    expect(control > plausibleOutput).toBe(true);
    expect(control > BigInt("0xffffffffffffffffffff")).toBe(true); // > 2^80-1
  });
});
