import { createHash } from "node:crypto";
import type { PriorEpisode } from "./episodeHistory";

/**
 * Identifies what a catch-up call was built from: the earlier episodes in the window (their ids, transcripts
 * and source ids). A catch-up interaction is only reused while the fingerprint of the episodes before the one
 * being written still equals the one it was made with, so an earlier episode that was regenerated, or one that
 * got its transcript since (the first part of a split), makes the next call catch up again.
 */
export function catchUpFingerprint(prior: PriorEpisode[]): string {
  const hash = createHash("sha256");
  for (const { episode } of prior) {
    hash.update(`${episode.id}\n${episode.transcript ?? ""}\n${episode.sourceIds.join(",")}\n--\n`);
  }
  return hash.digest("hex");
}
