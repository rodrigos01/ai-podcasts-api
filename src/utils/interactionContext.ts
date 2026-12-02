import type { Podcast } from "../schemas/podcast.schema";
import { isMultiAgent } from "./multiAgent";

/**
 * Whether a podcast's calls continue the series' stored Interactions API
 * interaction (the default) instead of working from continuity notes: only an
 * explicit `useInteractionContext: false` opts out, and a multi-agent podcast never uses it. See
 * services/episodeGeneration/continuity.ts.
 */
export function usesInteractionContext(podcast: Pick<Podcast, "useInteractionContext" | "multiAgent">): boolean {
  // A multi-agent podcast never chains: its speakers' calls are stateless, so the episode wizard's draft writes the
  // continuity notes the speakers' brief carries (episodeGeneration/agentConversation.service.ts).
  if (isMultiAgent(podcast)) return false;
  return podcast.useInteractionContext !== false;
}
