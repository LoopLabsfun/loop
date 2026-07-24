"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { SiteHeader } from "./SiteHeader";
import { useChain } from "@/lib/chains/chain-context";
import { chainsOf } from "@/lib/chains/deployments";
import { chainInfo } from "@/lib/chains/registry";
import type { Chain } from "@/lib/chains/types";
import { agentRunState } from "@/lib/budget";
import type { Project } from "@/lib/types";

type ProjectLite = {
  key: string; name: string; ticker: string; marketCap: string; official: boolean;
  /** Chains this project is deployed on — a project live on both appears under both. */
  chains: Chain[];
};

// Explore — a discovery surface (not a ranking): search projects, or browse every
// project live on the chain the header is set to. Chain-scoped like the landing
// grid: a Hood visitor browsing "Explore" should see what they can actually
// trade on Hood, not a mixed list where half the results lead to another chain.
export function ExploreView({ projects }: { projects: Project[] }) {
  const { chain } = useChain();
  const [q, setQ] = useState("");
  const [results, setResults] = useState<{ projects: ProjectLite[] } | null>(null);
  const [searching, setSearching] = useState(false);

  // Debounced search — under 2 chars falls back to the browse view.
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      setResults(null);
      return;
    }
    setSearching(true);
    const t = setTimeout(async () => {
      try {
        const r = await fetch(`/api/search?q=${encodeURIComponent(term)}`);
        setResults(await r.json());
      } catch {
        setResults({ projects: [] });
      } finally {
        setSearching(false);
      }
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  const browseProjects: ProjectLite[] = projects.map((p) => ({
    key: p.key, name: p.name, ticker: p.ticker, marketCap: p.marketCap, official: p.official,
    chains: chainsOf(p),
  }));
  // Agent state is per PROJECT, not per chain (one agent, N chains), so it is
  // keyed off the unfiltered list and stays correct on either chain.
  const stateOf = new Map<string, ReturnType<typeof agentRunState>>(projects.map((p) => [p.key, agentRunState(p)]));
  const showProjects = (results ? results.projects : browseProjects).filter((p) =>
    p.chains.includes(chain)
  );

  return (
    <div className="min-h-screen">
      <SiteHeader context="explore" />

      <main className="max-w-[1080px] mx-auto px-6 sm:px-8 py-7 flex flex-col gap-6">
        <div>
          <h1 className="font-display font-bold text-[24px] tracking-[-0.02em] m-0">Explore</h1>
          <p className="text-[13px] text-muted mt-1 mb-3">Search by name or ticker — or browse every project live on this chain.</p>
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search by project name or ticker…"
            className="loop-input"
          />
        </div>

        {/* Projects */}
        {(showProjects.length > 0 || !results) && (
          <section>
            <div className="flex items-baseline justify-between mb-3">
              <h2 className="font-display font-semibold text-[16px] m-0">Projects</h2>
              <span className="font-mono text-[11px] text-faint">{showProjects.length}</span>
            </div>
            {showProjects.length === 0 ? (
              <Muted>
                {searching
                  ? "Searching…"
                  : results
                  ? "No matching projects."
                  : `No projects on ${chainInfo(chain).label} yet — switch the chain in the nav.`}
              </Muted>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {showProjects.map((p) => (
                  <ProjectCard key={p.key} p={p} state={stateOf.get(p.key)} />
                ))}
              </div>
            )}
          </section>
        )}

      </main>
    </div>
  );
}

function Muted({ children }: { children: React.ReactNode }) {
  return <div className="text-[12.5px] text-faint">{children}</div>;
}

function ProjectCard({ p, state }: { p: ProjectLite; state?: "pre-launch" | "asleep" | "active" }) {
  return (
    <Link href={`/token?p=${p.key}`} className="bg-surface border border-line-2 rounded-[16px] p-4 hover:border-line-hover transition-colors flex flex-col">
      <div className="flex items-center gap-[9px]">
        <span className="w-[34px] h-[34px] rounded-[10px] bg-accent-tint border border-accent-tint-border flex items-center justify-center font-display font-bold text-[13px] text-accent-text flex-none">
          {p.ticker.replace(/^\$/, "").slice(0, 2).toUpperCase()}
        </span>
        <div className="min-w-0">
          <div className="text-[14px] font-medium truncate">
            {p.name} {p.official && <span className="font-mono text-[9px] px-[5px] py-[1px] rounded-[5px] bg-accent text-white align-middle">OFFICIAL</span>}
          </div>
          <div className="font-mono text-[11px] text-accent-text">{p.ticker}</div>
        </div>
      </div>
      <div className="flex items-center justify-between mt-3 pt-3 border-t border-line-4 font-mono text-[11px]">
        <span className="text-muted">mcap {p.marketCap}</span>
        {state && <StateDot state={state} />}
      </div>
    </Link>
  );
}

function StateDot({ state }: { state: "pre-launch" | "asleep" | "active" }) {
  const map = {
    active: { c: "var(--pos)", t: "building" },
    asleep: { c: "var(--faint)", t: "asleep" },
    "pre-launch": { c: "var(--faint)", t: "pre-launch" },
  } as const;
  const s = map[state];
  return (
    <span className="inline-flex items-center gap-[5px]" style={{ color: s.c }}>
      <span className="w-[6px] h-[6px] rounded-full" style={{ background: s.c }} />
      {s.t}
    </span>
  );
}
