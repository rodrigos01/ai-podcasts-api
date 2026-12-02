import type { Podcast } from "../schemas/podcast.schema";

/**
 * Whether a podcast writes its episodes with one independent agent per speaker
 * (services/episodeGeneration/agentConversation.service.ts) instead of a single
 * script call. Opt-in: only an explicit `multiAgent: true` turns it on.
 */
export function isMultiAgent(podcast: Pick<Podcast, "multiAgent">): boolean {
  return podcast.multiAgent === true;
}
