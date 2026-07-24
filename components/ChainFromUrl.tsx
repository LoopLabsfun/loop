"use client";

import { useEffect, useRef } from "react";
import { useSearchParams } from "next/navigation";
import { useChain } from "@/lib/chains/chain-context";
import { isChain } from "@/lib/chains/types";

// Adopt `?chain=` from the URL, once, on any page.
//
// The active chain is otherwise a per-browser preference (localStorage, seeded
// from NEXT_PUBLIC_DEFAULT_CHAIN — which is "solana"). That makes every shared
// link chain-blind: a Hood launch announcement pointing at looplabs.fun would
// land a first-time visitor on the Solana homepage, showing Solana projects and
// a Solana treasury for a token that lives on Hood. Only /token honoured the
// param, and only for itself.
//
// Adopting it here lets any marketing link carry its chain — looplabs.fun/?chain=hood
// or /explore?chain=hood — while leaving the header switch in charge afterwards.
// Deliberately once-per-mount: the link wins on arrival, the user wins from then
// on, so flipping the header doesn't fight a stale query string.
export function ChainFromUrl() {
  const params = useSearchParams();
  const { chain, setChain, ready } = useChain();
  const adopted = useRef(false);

  useEffect(() => {
    if (adopted.current || !ready) return;
    adopted.current = true;
    const wanted = params?.get("chain");
    if (isChain(wanted) && wanted !== chain) setChain(wanted);
  }, [ready, params, chain, setChain]);

  return null;
}
