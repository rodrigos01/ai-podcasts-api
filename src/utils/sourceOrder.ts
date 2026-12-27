import type { Source } from "../schemas/source.schema";

/**
 * Deterministic ordering for sources (`createdAt`, then ASCII `id` tiebreak),
 * matching `compareBySeriesOrder` in `episodeHistory.ts`. Guards missing fields
 * so minimal mock sources in tests still sort cleanly.
 */
export function compareSources(
  a: Partial<Pick<Source, "id" | "createdAt">>,
  b: Partial<Pick<Source, "id" | "createdAt">>,
): number {
  const createdDiff = (a.createdAt ?? 0) - (b.createdAt ?? 0);
  if (createdDiff !== 0) return createdDiff;
  const idA = a.id ?? "";
  const idB = b.id ?? "";
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

/** Returns a new array sorted deterministically by `(createdAt, id)`. */
export function sortSources(sources: readonly Source[]): Source[] {
  return [...sources].sort(compareSources);
}
