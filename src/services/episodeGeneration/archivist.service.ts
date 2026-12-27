import type { EpisodeLength } from "../../constants/lengthRanges";
import { getSource } from "../../data/source.repository";
import { generatePlainText } from "../../llm/geminiClient";
import {
  buildArchivistPrompt,
  buildArchivistSystemInstruction,
  buildWizardDraftArchivistPrompt,
  buildWizardReviseArchivistPrompt,
} from "../../llm/prompts/archivist.prompts";
import type { SourcesByEpisode } from "../../llm/prompts/episodeHistory.prompts";
import type { Episode } from "../../schemas/episode.schema";
import type { Podcast } from "../../schemas/podcast.schema";
import type { Source } from "../../schemas/source.schema";
import type { EpisodeSuggestion } from "../../schemas/wizard.schema";
import type { PriorEpisode } from "../../utils/episodeHistory";
import { sortSources } from "../../utils/sourceOrder";

/** The sources each earlier episode was written from, sorted deterministically for cache stability. */
export async function loadPriorSources(podcastId: string, prior: PriorEpisode[]): Promise<SourcesByEpisode> {
  const ids = [...new Set(prior.flatMap(({ episode }) => episode.sourceIds))];
  const loaded = new Map(
    (await Promise.all(ids.map((id) => getSource(podcastId, id))))
      .filter((s) => s !== null)
      .map((s) => [s.id, s]),
  );
  return new Map(
    prior.map(({ episode }) => [
      episode.id,
      sortSources(episode.sourceIds.map((id) => loaded.get(id)).filter((s) => s !== undefined)),
    ]),
  );
}

async function runArchivist(podcast: Podcast, prompt: string, label: string): Promise<string | undefined> {
  const raw = await generatePlainText({
    systemInstruction: buildArchivistSystemInstruction(podcast),
    prompt,
    thinkingLevel: "medium",
    store: false,
    label,
  });
  const trimmed = raw.trim();
  if (!trimmed || /^none\.?$/i.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Calls the cached Archivist over prior transcripts and prior sources to write
 * a compact, tailored Continuity Brief for a clean-context script writer.
 * Returns undefined when there is no prior history or the Archivist found
 * nothing relevant ("NONE").
 */
export async function writeArchivistBrief(
  podcast: Podcast,
  episode: Episode,
  sources: Source[],
  priorEpisodes: PriorEpisode[],
): Promise<string | undefined> {
  if (priorEpisodes.length === 0) return undefined;
  const priorSources = await loadPriorSources(podcast.id, priorEpisodes);
  return runArchivist(
    podcast,
    buildArchivistPrompt(podcast, priorEpisodes, priorSources, episode, sources),
    "archivist",
  );
}

/**
 * Calls the cached Archivist for the episode wizard's draft call using the
 * same append-only archive prefix as script generation.
 */
export async function writeWizardDraftArchivistBrief(
  podcast: Podcast,
  sources: Source[],
  length: EpisodeLength,
  priorEpisodes: PriorEpisode[],
  prompt?: string,
): Promise<string | undefined> {
  if (priorEpisodes.length === 0) return undefined;
  const priorSources = await loadPriorSources(podcast.id, priorEpisodes);
  return runArchivist(
    podcast,
    buildWizardDraftArchivistPrompt(podcast, priorEpisodes, priorSources, length, sources, prompt),
    "archivist.wizard-draft",
  );
}

/**
 * Calls the cached Archivist for the episode wizard's revise call using the
 * same append-only archive prefix as draft and script generation.
 */
export async function writeWizardReviseArchivistBrief(
  podcast: Podcast,
  suggestions: EpisodeSuggestion[],
  length: EpisodeLength,
  targetSuggestionIndex: number,
  targetEpisodeIndex: number | undefined,
  instruction: string,
  priorEpisodes: PriorEpisode[],
): Promise<string | undefined> {
  if (priorEpisodes.length === 0) return undefined;
  const priorSources = await loadPriorSources(podcast.id, priorEpisodes);
  return runArchivist(
    podcast,
    buildWizardReviseArchivistPrompt(
      podcast,
      priorEpisodes,
      priorSources,
      length,
      suggestions,
      targetSuggestionIndex,
      targetEpisodeIndex,
      instruction,
    ),
    "archivist.wizard-revise",
  );
}
