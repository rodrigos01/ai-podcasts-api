import { setAgentInteractionIdIfCurrent } from "../../data/episode.repository";
import type { Person } from "../../schemas/person.schema";
import type { Podcast } from "../../schemas/podcast.schema";
import type { PriorEpisode } from "../../utils/episodeHistory";
import { defaultContinuityDeps } from "./continuity";

/** What `openHostChain` needs from the outside world, so tests can stand in for it. */
export interface AgentContinuityDeps {
  /** Sends the transcripts to the model as conversation and returns the id of that interaction. */
  catchUp(podcast: Podcast, prior: PriorEpisode[]): Promise<string>;
  /** Records the id as this person's conversation through `episode`. */
  remember(podcastId: string, episode: PriorEpisode["episode"], personId: string, interactionId: string): Promise<void>;
}

export const defaultAgentContinuityDeps: AgentContinuityDeps = {
  catchUp: defaultContinuityDeps.catchUp,
  async remember(podcastId, episode, personId, interactionId) {
    if (episode.transcript) {
      await setAgentInteractionIdIfCurrent(podcastId, episode.id, episode.transcript, personId, interactionId);
    }
  },
};

/** The earlier episodes a host was in: all they have lived through, and so all their conversation may hold. */
export function hostEpisodes(prior: PriorEpisode[], hostId: string): PriorEpisode[] {
  return prior.filter(({ episode }) => episode.participantHostIds.includes(hostId));
}

export interface HostChain {
  /** The stored conversation the host's episode continues, if there is one. */
  previousInteractionId?: string;
  /** The host's earlier episodes, for their brief when no conversation could be continued. */
  history: PriorEpisode[];
}

/**
 * Where a host's conversation for the next episode starts. Each host carries
 * their own conversation from episode to episode (`Episode.agentInteractionIds`),
 * so it holds what they and their guests said, and what they were told, in the
 * episodes they were in, and nothing from the ones they were not. It continues
 * from the last episode the host was in. If that episode has no id for them (it
 * was written another way, or the ids after a regenerated or deleted episode were
 * forgotten) the conversation is rebuilt with a catch-up call carrying the host's
 * own earlier transcripts, and saved on that episode so it is reused. If even that
 * fails the transcripts go in the brief instead.
 */
export async function openHostChain(
  podcast: Podcast,
  host: Person,
  prior: PriorEpisode[],
  deps: AgentContinuityDeps = defaultAgentContinuityDeps,
): Promise<HostChain> {
  const mine = hostEpisodes(prior, host.id);
  const last = mine[mine.length - 1];
  if (!last) return { history: [] };

  const head = last.episode.agentInteractionIds?.[host.id];
  if (head) return { previousInteractionId: head, history: mine };

  try {
    const rebuilt = await deps.catchUp(podcast, mine);
    await deps.remember(podcast.id, last.episode, host.id, rebuilt).catch((err) => {
      console.warn(`Could not save ${host.name}'s rebuilt conversation; it will be rebuilt again next time.`, err);
    });
    return { previousInteractionId: rebuilt, history: mine };
  } catch (err) {
    console.warn(`Catching ${host.name} up on their earlier episodes failed; sending them in the brief instead.`, err);
    return { history: mine };
  }
}
