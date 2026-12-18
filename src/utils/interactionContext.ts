import type { Podcast } from "../schemas/podcast.schema";

/**
 * Whether a podcast's draft and script calls branch from a catch-up interaction
 * that holds the series so far (the default) instead of working from continuity
 * notes: only an explicit `useInteractionContext: false` opts out. See
 * services/episodeGeneration/continuity.ts.
 */
export function usesInteractionContext(podcast: Pick<Podcast, "useInteractionContext">): boolean {
  return podcast.useInteractionContext !== false;
}
