import type { Metadata } from "next";
import { getProjects } from "@/lib/queries";
import { ExploreView } from "@/components/ExploreView";

// Explore — browse the projects live on the visitor's chain. Discovery, not a
// ranking. The People section was dropped: Explore is where you go to find
// something to trade, and profiles are reachable from any holder list.
// force-dynamic: live project reads.
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Explore — Loop" };

export default async function ExplorePage() {
  return <ExploreView projects={await getProjects()} />;
}
