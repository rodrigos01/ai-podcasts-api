import type { Podcast } from "../schemas/podcast.schema";

/**
 * Whether a podcast's calls continue the series' stored Interactions API
 * interaction (the default) instead of working from continuity notes: only an
 * explicit `useInteractionContext: false` opts out. See
 * services/episodeGeneration/continuity.ts.
 */
/** A/B test: the podcast's draft and script share one fresh catch-up call (continuity.ts's withSharedCatchUp). */
export function usesSharedCatchUp(podcast: Pick<Podcast, "useInteractionContext" | "sharedCatchUp">): boolean {
  return podcast.sharedCatchUp === true && podcast.useInteractionContext !== false;
}

export function usesInteractionContext(podcast: Pick<Podcast, "useInteractionContext">): boolean {
  return podcast.useInteractionContext !== false;
}
