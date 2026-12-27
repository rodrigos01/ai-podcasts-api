import { generatePlainTextWithId, PreviousInteractionNotFoundError } from "../../llm/geminiClient";
import { buildCatchUpPrompt, type SourcesByEpisode } from "../../llm/prompts/episodeHistory.prompts";
import { getSource } from "../../data/source.repository";
import type { Episode } from "../../schemas/episode.schema";
import { catchUpFingerprint } from "../../utils/catchUpFingerprint";
import type { Podcast } from "../../schemas/podcast.schema";
import type { PriorEpisode } from "../../utils/episodeHistory";
import { usesInteractionContext } from "../../utils/interactionContext";
import { sortSources } from "../../utils/sourceOrder";

export { usesInteractionContext };

/**
 * How a call (an episode's script, or a draft of the next episode) learns the
 * series so far. Exactly one of the two is ever set:
 *  - `previousEpisodes`: the earlier transcripts go in the prompt (a first
 *    episode has none; otherwise the last resort, when no catch-up can be made);
 *  - `previousInteractionId`: the call branches from a stored catch-up
 *    interaction that already holds the series so far, so nothing is sent a
 *    second time.
 */
export interface Continuity {
  previousEpisodes: PriorEpisode[];
  previousInteractionId?: string;
}

/** The catch-up interaction a draft was written from, and what it was built from (see catchUpFingerprint). */
export type CatchUp = NonNullable<Episode["catchUp"]>;

export interface CatchUpDeps {
  /** Sends the earlier transcripts and the sources they were written from, returns the id of that interaction. */
  catchUp(podcast: Podcast, prior: PriorEpisode[]): Promise<string>;
}

const CATCH_UP_SYSTEM_INSTRUCTION = (title: string) =>
  `You keep the record of the podcast "${title}". You are given its earlier episodes so that later requests can build on them. Acknowledge them and nothing more.`;

/** The sources each earlier episode was written from, sorted deterministically for cache stability. */
export async function loadPriorSources(podcastId: string, prior: PriorEpisode[]): Promise<SourcesByEpisode> {
  const ids = [...new Set(prior.flatMap(({ episode }) => episode.sourceIds))];
  const loaded = new Map((await Promise.all(ids.map((id) => getSource(podcastId, id)))).filter((s) => s !== null).map((s) => [s.id, s]));
  return new Map(
    prior.map(({ episode }) => [
      episode.id,
      sortSources(episode.sourceIds.map((id) => loaded.get(id)).filter((s) => s !== undefined)),
    ]),
  );
}

export const defaultCatchUpDeps: CatchUpDeps = {
  async catchUp(podcast, prior) {
    const { interactionId } = await generatePlainTextWithId({
      systemInstruction: CATCH_UP_SYSTEM_INSTRUCTION(podcast.title),
      prompt: buildCatchUpPrompt(prior, podcast, await loadPriorSources(podcast.id, prior)),
      store: true,
      thinkingLevel: "low",
      label: "catch-up",
    });
    return interactionId;
  },
};

/**
 * Runs `run` with the continuity for this podcast.
 *
 * Nothing is chained from one episode's script to the next (chaining let the
 * markdown and long turns of earlier scripts accumulate in later ones). Each
 * call branches from one catch-up interaction that carries the earlier
 * transcripts and the sources they were written from, and the draft and the
 * script of an episode branch from the same one (never from each other).
 * `stored` is the catch-up the episode's draft was written from; it is reused
 * while the earlier episodes are still what it was built from and the API still
 * has it, and otherwise (no draft catch-up, an earlier episode changed or the
 * first part of a split got its transcript, expired) a fresh one is made. The
 * catch-up the call actually used is returned so the caller can keep it; null
 * when the call ran without one. If the catch-up call fails, the call carries
 * the transcripts in its prompt instead of failing.
 *
 * A podcast that opted out (`useInteractionContext: false`), and a first
 * episode, run with the transcripts in the prompt (the opted-out one never
 * sends them: see the continuity-notes path in the orchestrator).
 */
export async function withContinuity<T>(
  podcast: Podcast,
  prior: PriorEpisode[],
  stored: CatchUp | null | undefined,
  run: (continuity: Continuity) => Promise<T>,
  deps: CatchUpDeps = defaultCatchUpDeps,
): Promise<{ result: T; catchUp: CatchUp | null }> {
  if (!usesInteractionContext(podcast) || prior.length === 0) {
    return { result: await run({ previousEpisodes: prior }), catchUp: null };
  }

  const fingerprint = catchUpFingerprint(prior);
  if (stored && stored.fingerprint === fingerprint) {
    try {
      return { result: await run({ previousEpisodes: [], previousInteractionId: stored.interactionId }), catchUp: stored };
    } catch (err) {
      if (!(err instanceof PreviousInteractionNotFoundError)) throw err;
      console.warn(`${err.message}; catching the series up again.`);
    }
  }

  let interactionId: string;
  try {
    interactionId = await deps.catchUp(podcast, prior);
  } catch (err) {
    console.warn("Catching the series state up failed; sending the transcripts in the prompt instead.", err);
    return { result: await run({ previousEpisodes: prior }), catchUp: null };
  }
  const catchUp: CatchUp = { interactionId, fingerprint };
  try {
    return { result: await run({ previousEpisodes: [], previousInteractionId: interactionId }), catchUp };
  } catch (err) {
    if (!(err instanceof PreviousInteractionNotFoundError)) throw err;
    return { result: await run({ previousEpisodes: prior }), catchUp: null };
  }
}
