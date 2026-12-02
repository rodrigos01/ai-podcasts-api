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
import { usesInteractionContext } from "../utils/interactionContext";
import { isMultiAgent } from "../utils/multiAgent";
import {
  episodeWizardResponseSchema,
  type episodeWizardOptionsResponseSchema,
  type EpisodeSuggestion,
  type EpisodeWizardSuggestionsResponse,
} from "../schemas/wizard.schema";

// No post-processing beyond the schema itself: unlike an earlier version of
// this file, there's no cross-entry convention left to repair (see
// wizard.schema.ts's episodeWizardOptionsResponseSchema) — each suggestion's
// shape is fully described by its own `episodes.length`, which Gemini's
// structured-output schema already grammar-constrains directly.

// A podcast on interaction context is not asked for notes, so its drafts don't
// get the field; an opted-out podcast's drafts write them. A multi-agent
// podcast's drafts also carry who gets which sources and briefing.
function draftSchemaFor(podcast: Podcast): typeof episodeWizardOptionsResponseSchema {
  return episodeWizardResponseSchema({
    notes: !usesInteractionContext(podcast),
    agents: isMultiAgent(podcast),
  }) as unknown as typeof episodeWizardOptionsResponseSchema;
}

export async function generateSuggestions(
  podcast: Podcast,
  sources: Source[],
  length: EpisodeLength,
  previousEpisodes: PriorEpisode[],
  prompt?: string,
  // Continue the series' stored interaction instead of sending the transcripts (the default; see continuity.ts).
  previousInteractionId?: string,
): Promise<EpisodeWizardSuggestionsResponse> {
  return generateText({
    systemInstruction: episodeWizardSystemInstruction(podcast, length, previousEpisodes, previousInteractionId !== undefined),
    prompt: buildEpisodeDraftPrompt(sources, prompt, isMultiAgent(podcast)),
    schema: draftSchemaFor(podcast),
    ...(previousInteractionId ? { previousInteractionId } : {}),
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
  previousInteractionId?: string,
  // The episode(s)' sources, which a multi-agent podcast's briefs refer to.
  sources: Source[] = [],
): Promise<EpisodeWizardSuggestionsResponse> {
  return generateText({
    systemInstruction: episodeWizardSystemInstruction(podcast, length, previousEpisodes, previousInteractionId !== undefined),
    prompt: buildEpisodeRevisePrompt(
      suggestions,
      targetSuggestionIndex,
      targetEpisodeIndex,
      instruction,
      isMultiAgent(podcast) ? sources : undefined,
    ),
    schema: draftSchemaFor(podcast),
    ...(previousInteractionId ? { previousInteractionId } : {}),
  });
}
