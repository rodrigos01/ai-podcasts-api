import { generateText } from "../llm/geminiClient";
import {
  buildEpisodeDraftPrompt,
  buildEpisodeRevisePrompt,
  episodeWizardSystemInstruction,
} from "../llm/prompts/episodeWizard.prompts";
import type { PriorEpisode } from "../utils/episodeHistory";
import type { EpisodeLength } from "../constants/lengthRanges";
import type { Podcast } from "../schemas/podcast.schema";
import type { Source } from "../schemas/source.schema";
import { usesArchivist } from "../utils/interactionContext";
import {
  episodeWizardOptionsResponseSchema,
  episodeWizardOptionsResponseWithoutNotesSchema,
  type EpisodeSuggestion,
  type EpisodeWizardSuggestionsResponse,
} from "../schemas/wizard.schema";

// No post-processing beyond the schema itself: unlike an earlier version of
// this file, there's no cross-entry convention left to repair (see
// wizard.schema.ts's episodeWizardOptionsResponseSchema) — each suggestion's
// shape is fully described by its own `episodes.length`, which Gemini's
// structured-output schema already grammar-constrains directly.

// A podcast on Archivist (the default) is not asked for notes, so its drafts
// don't get the field; an opted-out podcast's drafts write them.
function draftSchemaFor(podcast: Podcast): typeof episodeWizardOptionsResponseSchema {
  return usesArchivist(podcast)
    ? (episodeWizardOptionsResponseWithoutNotesSchema as unknown as typeof episodeWizardOptionsResponseSchema)
    : episodeWizardOptionsResponseSchema;
}

export async function generateSuggestions(
  podcast: Podcast,
  sources: Source[],
  length: EpisodeLength,
  previousEpisodes: PriorEpisode[],
  prompt?: string,
  archivistBrief?: string,
): Promise<EpisodeWizardSuggestionsResponse> {
  return generateText({
    systemInstruction: episodeWizardSystemInstruction(podcast, length, previousEpisodes, archivistBrief),
    prompt: buildEpisodeDraftPrompt(sources, prompt),
    schema: draftSchemaFor(podcast),
    label: "episode-wizard.draft",
  });
}

export async function reviseSuggestions(
  podcast: Podcast,
  suggestions: EpisodeSuggestion[],
  length: EpisodeLength,
  previousEpisodes: PriorEpisode[],
  targetSuggestionIndex: number,
  targetEpisodeIndex: number | undefined,
  instruction: string,
  archivistBrief?: string,
): Promise<EpisodeWizardSuggestionsResponse> {
  return generateText({
    systemInstruction: episodeWizardSystemInstruction(podcast, length, previousEpisodes, archivistBrief),
    prompt: buildEpisodeRevisePrompt(suggestions, targetSuggestionIndex, targetEpisodeIndex, instruction),
    schema: draftSchemaFor(podcast),
    label: "episode-wizard.revise",
  });
}
