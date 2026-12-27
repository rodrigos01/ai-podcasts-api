import type { EpisodeLength } from "../../constants/lengthRanges";
import type { Episode } from "../../schemas/episode.schema";
import type { Podcast } from "../../schemas/podcast.schema";
import type { Source } from "../../schemas/source.schema";
import type { EpisodeSuggestion } from "../../schemas/wizard.schema";
import type { PriorEpisode } from "../../utils/episodeHistory";
import { extraInstructionsSection, formatTranscripts, type SourcesByEpisode } from "./episodeHistory.prompts";
import { sourceBlock } from "./scriptGeneration.prompts";

/**
 * Show-level, episode-invariant system instruction for the Archivist call.
 * Nothing episode-specific may go here so Gemini 4's implicit prefix cache
 * hits across wizard draft, wizard revise, and script generation calls for
 * the same show (Steps 1–3 stay byte-identical).
 */
export function buildArchivistSystemInstruction(podcast: Podcast): string {
  const hosts = podcast.hosts.map((h) => `${h.name}: ${h.persona}`).join("\n");
  const languageLine = podcast.languageCode
    ? `Write the brief in the show's language (language code ${podcast.languageCode}).`
    : "Write the brief in the same language as the podcast.";

  return `You are the continuity archivist for the podcast "${podcast.title}".

Podcast premise:
"${podcast.description}"

Podcast structure:
${podcast.structure}
${extraInstructionsSection(podcast.extraInstructions)}
Fixed hosts on this show:
${hosts}

Your job: read the archive of earlier episodes (their full transcripts and any sources each was written from) together with the upcoming episode's outline and sources, and write a compact, high-signal **Continuity Brief** for the downstream producer or script writer.

The downstream call will NOT see the earlier episodes or the earlier sources — only your brief and the upcoming episode's material.

Length and style:
- Target roughly 400–800 words (strict ceiling: ~1,000 words). Precision and relevance beat completeness; a bloated brief hurts episode pacing and pushes the writer over its word target.
- ${languageLine}
- Use plain factual bullets and short verbatim quotes where exact wording matters. NEVER write script-like "Speaker: line" dialogue blocks.

Organize the brief using only the sections below that actually have content (omit any empty section):

## Show formula & recurring rituals
List ONLY concrete habits the earlier episodes actually settled into that are NOT already stated in the podcast description or structure above — for example exact opening/closing lines, sign-offs, recurring props/drinks/settings, recurring bits, catchphrases, or how segments/guests are introduced in practice. Test every line: if the description or structure above already says it, drop it. Quote recurring spoken lines verbatim in quotation marks; if wording varies, give the latest version and briefly note what varies. Do not include one-off phrasing.

## Already covered
Compact bullets stating where the series left off in serialized material or shared sources so the writer starts from the right place and does not re-explain covered events, chapters, diary days, facts, or arguments as new (especially important for multi-part splits and serialized books/journals). State exactly what has already been covered and where the previous episode ended.

## Relevant continuity & character facts
ONLY concrete facts, running jokes, promises, unresolved threads, host habits/confessions, or returning-guest dynamics from earlier episodes that DIRECTLY connect to this upcoming episode's topics, cast, or sources. For each bullet:
- state who said or did what,
- keep exact details as told (names, numbers, places, timing, frequency — never paraphrase vaguely or merge two episodes' facts),
- cite the episode number (e.g. "Episode 31"),
- include a short verbatim quote where the exact wording matters for a callback or joke.
Drop any earlier detail that has no clear connection to this upcoming episode or its recurring show rituals.

## Cast & stance notes
Optional (at most 1–2 bullets): only if a guest is returning or notable past guest from earlier episodes, or if a host has an established running stance or pet peeve that directly bears on this upcoming episode's topic.

Strict prohibitions:
- No wholesale summaries or chronological recaps of earlier episodes.
- Never invent verifiable details (names, dates, ages, numbers, places, quotes, author names). Only report what is actually in the archive.
- Never tell the hosts or guest what to do in the upcoming episode, and never forecast, suggest, or script what they will say or react to (avoid phrasing like "should mention", "can call back to", "will react", or "good opportunity to"). State the prior fact and stop.
- If nothing in the archive bears on this upcoming episode and there is no established show formula beyond the description and structure, output exactly: NONE`;
}

function formatUpcomingCast(podcast: Podcast, episode: Episode): string {
  const hostIds = episode.participantHostIds ?? [];
  const hostNames = podcast.hosts.filter((h) => hostIds.includes(h.id)).map((h) => h.name);
  const guests = episode.guests ?? [];
  const guestEntries = guests.map((g) => `${g.name} (guest — ${g.persona})`);
  return [...hostNames, ...guestEntries].join("; ");
}

/**
 * Strictly static, append-only archive prefix shared byte-for-byte across
 * wizard draft, wizard revise, and script generation Archivist calls so
 * Gemini 4's implicit prefix cache can hit across all three.
 */
export function buildArchivePrefix(
  podcast: Podcast,
  priorEpisodes: PriorEpisode[],
  priorSources: SourcesByEpisode,
): string {
  return `Archive of earlier episodes of this podcast, oldest first, with their full transcripts and any sources each was written from:

${formatTranscripts(priorEpisodes, podcast, priorSources)}

---

`;
}

/**
 * Builds the Archivist user prompt for script generation with the shared
 * append-only archive prefix first and the variable episode details last.
 */
export function buildArchivistPrompt(
  podcast: Podcast,
  priorEpisodes: PriorEpisode[],
  priorSources: SourcesByEpisode,
  episode: Episode,
  currentSources: Source[],
): string {
  const upcomingNumber = (priorEpisodes.at(-1)?.number ?? 0) + 1;
  const priorSourceIds = new Set(priorEpisodes.flatMap(({ episode: p }) => p.sourceIds ?? []));
  const cast = formatUpcomingCast(podcast, episode);

  return `${buildArchivePrefix(podcast, priorEpisodes, priorSources)}Upcoming episode to prepare a continuity brief for:
Episode ${upcomingNumber}
Title: ${episode.title}${cast ? `\nCast: ${cast}` : ""}
Topics: ${episode.topics}${episode.productionNotes ? `\nProduction notes: ${episode.productionNotes}` : ""}

Sources for this upcoming episode:
${sourceBlock(currentSources, priorSourceIds)}

Write the Continuity Brief following the instructions above.`;
}

/**
 * Builds the Archivist user prompt for the episode wizard's draft call using
 * the same append-only archive prefix as script generation.
 */
export function buildWizardDraftArchivistPrompt(
  podcast: Podcast,
  priorEpisodes: PriorEpisode[],
  priorSources: SourcesByEpisode,
  length: EpisodeLength,
  currentSources: Source[],
  prompt?: string,
): string {
  const upcomingNumber = (priorEpisodes.at(-1)?.number ?? 0) + 1;
  const priorSourceIds = new Set(priorEpisodes.flatMap(({ episode: p }) => p.sourceIds ?? []));

  return `${buildArchivePrefix(podcast, priorEpisodes, priorSources)}Upcoming episode draft request to prepare a continuity brief for (Episode ${upcomingNumber} — not drafted yet; the producer will use your brief to decide the title, topics, guest, and whether to split):
Target length: ${length}${prompt ? `\nUser's prompt: "${prompt}"` : ""}

Sources for this upcoming episode:
${sourceBlock(currentSources, priorSourceIds)}

Write the Continuity Brief following the instructions above.`;
}

/**
 * Builds the Archivist user prompt for the episode wizard's revise call using
 * the same append-only archive prefix as draft and script generation.
 */
export function buildWizardReviseArchivistPrompt(
  podcast: Podcast,
  priorEpisodes: PriorEpisode[],
  priorSources: SourcesByEpisode,
  length: EpisodeLength,
  suggestions: EpisodeSuggestion[],
  targetSuggestionIndex: number,
  targetEpisodeIndex: number | undefined,
  instruction: string,
): string {
  const upcomingNumber = (priorEpisodes.at(-1)?.number ?? 0) + 1;
  const target =
    targetEpisodeIndex === undefined
      ? `suggestion index ${targetSuggestionIndex}`
      : `episode index ${targetEpisodeIndex} within suggestion index ${targetSuggestionIndex}`;

  return `${buildArchivePrefix(podcast, priorEpisodes, priorSources)}Upcoming episode draft revision to prepare a continuity brief for (Episode ${upcomingNumber} — the producer is revising existing draft suggestions):
Target length: ${length}
Target: ${target}
Current suggestions:
${JSON.stringify(suggestions)}
User's revision instruction: "${instruction}"

Write the Continuity Brief following the instructions above.`;
}

/**
 * Wraps the Archivist's continuity brief for the clean-context script writer.
 * Returns "" when there is no brief (e.g. episode 1 or Archivist returned NONE).
 */
export function buildArchivistBriefBlock(brief: string | undefined): string {
  if (!brief?.trim()) return "";
  return `Continuity brief from earlier episodes of this podcast (the earlier episodes and earlier sources are not \
shown; this brief holds the established show formula, what earlier episodes already covered, and exact details \
relevant to this episode):

${brief.trim()}

Treat every detail in this brief as exact and never contradict or alter it. Follow any verbatim show formula \
(opening and closing lines, sign-offs, recurring rituals) as written. Do not re-cover ground listed under \
"Already covered" as if it were new, and do not recap earlier episodes unless the show's structure asks for it. \
Weave callbacks in only where they arise naturally — do not force every bullet into the script or pad episode \
length to include them.`;
}

/**
 * Wraps the Archivist's continuity brief for the clean-context episode wizard.
 * Returns "" when there is no brief (e.g. episode 1 or Archivist returned NONE).
 */
export function buildWizardArchivistBriefBlock(brief: string | undefined): string {
  if (!brief?.trim()) return "";
  return `Continuity brief from earlier episodes of this podcast (the earlier episodes and earlier sources are not \
shown; this brief holds the established show formula, what earlier episodes already covered, and exact details \
relevant to this episode):

${brief.trim()}

Treat every detail in this brief as exact and never contradict or alter it. Do not re-cover ground listed under \
"Already covered" as if it were new.`;
}
