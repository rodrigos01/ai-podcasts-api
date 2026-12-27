import type { Podcast } from "../schemas/podcast.schema";

/**
 * Whether a podcast uses the cached Archivist Continuity Brief (the default)
 * for both the episode wizard and script generation instead of legacy
 * continuity notes: only an explicit `useInteractionContext: false` opts out.
 */
export function usesArchivist(podcast: Pick<Podcast, "useInteractionContext">): boolean {
  return podcast.useInteractionContext !== false;
}
