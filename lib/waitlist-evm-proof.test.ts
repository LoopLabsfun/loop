import { describe, it, expect } from "vitest";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { verifyEvmWaitlistProof } from "./signature";
import { buildEvmWaitlistMessage, buildWaitlistMessage } from "./waitlist-message";

// Real EIP-191 signing with a known key, so this exercises the actual recover
// path rather than a mock — the point of testing an auth boundary at all.
function signPersonal(message: string, privateKey: Uint8Array): string {
  const msgBytes = new TextEncoder().encode(message);
  const prefix = new TextEncoder().encode(`\x19Ethereum Signed Message:\n${msgBytes.length}`);
  const full = new Uint8Array(prefix.length + msgBytes.length);
  full.set(prefix, 0);
  full.set(msgBytes, prefix.length);
  const sig = secp256k1.sign(keccak_256(full), privateKey);
  const bytes = sig.toBytes("recovered"); // @noble: recoveryBit‖r‖s
  const wire = new Uint8Array(65); // wallets emit r‖s‖v (v ∈ {27,28})
  wire.set(bytes.subarray(1, 65), 0);
  wire[64] = bytes[0] + 27;
  return "0x" + Buffer.from(wire).toString("hex");
}

function addressOf(privateKey: Uint8Array): string {
  const pub = secp256k1.getPublicKey(privateKey, false);
  return "0x" + Buffer.from(keccak_256(pub.slice(1)).slice(-20)).toString("hex");
}

const PRIV_A = new Uint8Array(32).fill(7);
const PRIV_B = new Uint8Array(32).fill(9);
const ADDR_A = addressOf(PRIV_A);

function proofFor(priv: Uint8Array, address: string, ts: number) {
  return { address, signature: signPersonal(buildEvmWaitlistMessage(address, ts), priv), ts };
}

describe("verifyEvmWaitlistProof", () => {
  it("accepts a genuine proof and returns the normalized address", () => {
    const ts = Date.now();
    expect(verifyEvmWaitlistProof(proofFor(PRIV_A, ADDR_A, ts))).toBe(ADDR_A.toLowerCase());
  });

  it("accepts a checksummed address and still stores one canonical spelling", () => {
    const ts = Date.now();
    // The signer signs the lowercase text (what buildEvmWaitlistMessage emits)
    // but presents a mixed-case address, exactly as a wallet would.
    const mixed = "0x" + ADDR_A.slice(2).toUpperCase();
    const p = { address: mixed, signature: signPersonal(buildEvmWaitlistMessage(mixed, ts), PRIV_A), ts };
    expect(verifyEvmWaitlistProof(p)).toBe(ADDR_A.toLowerCase());
  });

  it("rejects a signature from a different key", () => {
    const ts = Date.now();
    const p = { address: ADDR_A, signature: signPersonal(buildEvmWaitlistMessage(ADDR_A, ts), PRIV_B), ts };
    expect(verifyEvmWaitlistProof(p)).toBeNull();
  });

  it("rejects a stale proof (replay window)", () => {
    const ts = Date.now() - 6 * 60 * 1000;
    expect(verifyEvmWaitlistProof(proofFor(PRIV_A, ADDR_A, ts))).toBeNull();
  });

  it("rejects a proof whose ts was tampered with after signing", () => {
    const ts = Date.now();
    const p = proofFor(PRIV_A, ADDR_A, ts);
    expect(verifyEvmWaitlistProof({ ...p, ts: ts - 1000 })).toBeNull();
  });

  it("rejects a malformed address", () => {
    const ts = Date.now();
    const p = proofFor(PRIV_A, ADDR_A, ts);
    expect(verifyEvmWaitlistProof({ ...p, address: ADDR_A.slice(0, -1) })).toBeNull();
    expect(verifyEvmWaitlistProof({ ...p, address: "" })).toBeNull();
  });

  it("rejects a signature over the SOLANA waitlist text — the namespaces can't cross", () => {
    // Both messages start with the same first line; only the wallet/evm line and
    // the curve differ. A signature harvested for one must not authorize the other.
    const ts = Date.now();
    const solanaText = buildWaitlistMessage(ADDR_A, ts);
    expect(solanaText).not.toBe(buildEvmWaitlistMessage(ADDR_A, ts));
    const p = { address: ADDR_A, signature: signPersonal(solanaText, PRIV_A), ts };
    expect(verifyEvmWaitlistProof(p)).toBeNull();
  });
});
