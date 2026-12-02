import type { PriorEpisode } from "../../utils/episodeHistory";
import { usesInteractionContext } from "../../utils/interactionContext";
import { isMultiAgent } from "../../utils/multiAgent";
import { GUEST_SPEAKER } from "../../utils/agentBriefs";
import type { Podcast } from "../../schemas/podcast.schema";
import type { Source } from "../../schemas/source.schema";
import { LENGTH_RANGES, type EpisodeLength } from "../../constants/lengthRanges";
import type { EpisodeSuggestion } from "../../schemas/wizard.schema";
import { buildChainedHistoryNote, buildEpisodeHistoryBlock, extraInstructionsSection } from "./episodeHistory.prompts";

// Built from LENGTH_RANGES (the same source of truth episode confirmation
// itself validates against) so the model reasons about concrete word
// counts, not just the bare words "short"/"medium"/"long".
const lengthCatalog = (Object.keys(LENGTH_RANGES) as EpisodeLength[])
  .map((length) => `${length} (${LENGTH_RANGES[length].min}-${LENGTH_RANGES[length].max} words)`)
  .join(", ");

// The script writer never sees the earlier episodes, so this draft is the only
// thing that carries them over.
export const CONTINUITY_NOTES_SECTION = `

Context and continuity notes: the script writer will NOT see the earlier episodes above, only your draft. \
For every episode you draft, write "continuityNotes": the context and continuation \
points for THIS episode, taken from the earlier episodes and chosen because of this episode's topics, sources \
and guest. They have two kinds of point, and the context ones matter as much as the continuation ones:
- Context: what the writer needs to know from the earlier episodes to write this episode's content correctly, \
when it is relevant. For example who a person, place or thing this episode touches is as the earlier episodes \
established it; what is already known, decided or settled between the hosts, or between the hosts and a \
returning guest; how an earlier thread this episode builds on actually ended; and where the series stands on \
the source material (what the earlier episodes already covered, so this one starts from the right place and \
doesn't treat covered ground as new).
- Continuation: specific moments from the earlier episodes that this episode should pick up, build on, stay \
consistent with, or avoid repeating.
Write each point on its own line with three parts: what was said or done, exactly, and by whom; which episode \
it comes from (for example "Episode 2"); and why it matters for this episode, stated as the link between the \
two (which of this episode's topics or moments it connects to, an open thread it leaves, a fact this episode \
touches, ground this episode overlaps). State why it matters and nothing more: never tell the hosts or the \
guest what to do with it, and never predict or script what they will say or do in this episode ("should call \
back", "will react", "can use it" are all out). A point with no concrete link to this episode's content does \
not belong. Do not summarize the earlier episodes wholesale or list everything that happened in them, and do \
not add general background on the characters or the show that this episode does not need: every point is \
there because this episode's content needs it, but nothing this episode needs may be left out, so cover every \
topic, source and guest in the draft that the earlier episodes bear on. If no earlier episode bears on the \
episode, leave "continuityNotes" unset (apart from the show's formula, below).

Be specific. The writer cannot check anything, so every point carries the details exactly as the earlier \
episode gave them: names, numbers, places, when and how often something happens, who said what, and how it \
was resolved. Never restate a detail more vaguely or differently than it was told (if something happens at a \
certain time of day, say that time of day, not another and not a generic "regularly"), and never merge two \
episodes' facts into one. When the exact wording matters for a joke, a promise or a callback, quote the \
original line verbatim in quotation marks.

The show's formula: under its own "Show formula" heading, whatever the episode's topics, list the structural \
habits the earlier episodes established that the podcast description and structure above do NOT already say. \
The writer already has that description and structure, so never restate it: no list of segments, no summary of \
the format, no description of what the show is or does. Look instead for the concrete things the episodes \
themselves settled into, such as the exact words the episodes open and close with, a recurring sign-off, a \
recurring prop, drink or setting the hosts always have, how a segment is actually introduced or named in \
practice, a recurring bit or ritual, a running way the hosts address the listeners or each other, a habit in \
how the guest is welcomed or sent off. Include only what repeats across episodes or is clearly meant to become \
a ritual, state each as a short line. Test every line before writing it: if the podcast description or structure \
above already says it (a segment existing, the order of segments, the kind of scoring, that the host reads the \
source, that there is a sign-off), drop it; keep it only if it adds a concrete detail the episodes themselves \
established, such as the actual words used, the specific drink or place, or the name of a recurring bit. Write \
any line the hosts say verbatim, exactly as it appears in the transcripts, in quotation marks, and when you \
cannot quote it exactly, leave it out instead of paraphrasing it (when the wording varies between episodes, \
give the latest version and say what varies). A one-off phrasing is not a formula. If nothing the episodes \
settled into goes beyond the structure above, leave the heading out. Don't script what the hosts should say in \
this episode otherwise.

When revising, keep the notes unless the changed topics or guest make other earlier material relevant or \
irrelevant.`;

/**
 * Only for a multi-agent podcast, whose speakers are independent agents that
 * each know only what the draft hands them. The "Who knows what" production-notes
 * section is added by the server from these briefs, so the draft doesn't write it.
 */
export function agentBriefsSection(podcast: Podcast): string {
  const hosts = podcast.hosts.map((h) => `${h.name} (id: ${h.id})`).join(", ");
  return `

This show is recorded with independent speakers: each cast member is played by a separate writer who knows only \
what you give them and what is said out loud in the conversation. For every draft, return "agentBriefs": one entry \
for each fixed host (${hosts}) and one for the guest, if the draft has one (use "${GUEST_SPEAKER}" as the speaker of \
the guest's entry and the host's id as the speaker of a host's). Each entry has:
- "sourceIds": the ids of the sources that speaker has read, from the list of sources you are given.
- "briefing" (optional): a short, private note on what this speaker knows, thinks or wants to bring up in this \
episode beyond their sources and persona, such as a personal experience, a stance, or something they are curious about.
Divide the knowledge the way these people would really have it: a guest usually holds the sources that fit their \
expertise or experience, a host usually holds the rest or only an overview, and a source can be shared when both \
would plausibly know it. Every source must go to at least one speaker. The split should make the conversation one of \
discovery, where each speaker has something the other doesn't, so don't leave a speaker with nothing to contribute, \
and don't turn one into a mere reader of the other's material. Respect the show's structure: if it needs a host to \
have a source (for example, the host reads it aloud), that host holds it. Keep briefings about this episode, short and \
concrete, and never script what anyone says. When the guest or the topics change, update the briefs to match.
Do not write who knows what in the production notes: the studio adds a "Who knows what" section there from your briefs.`;
}

export function episodeWizardSystemInstruction(
  podcast: Podcast,
  length: EpisodeLength,
  previousEpisodes: PriorEpisode[],
  // The call continues the series' stored interaction: the earlier episodes are in the conversation,
  // not in `previousEpisodes` (see continuity.ts).
  chained = false,
): string {
  const targetRange = LENGTH_RANGES[length];
  const history = chained ? buildChainedHistoryNote() : buildEpisodeHistoryBlock(previousEpisodes, podcast);
  const historySection = history
    ? `\n\n${history}\n\nWhen drafting, keep this history in mind: build on it rather than repeating it, and \
build on it in the topics where a callback or follow-up would help (a guest appearing again is fine \
when it fits, but don't reuse a past guest just because they existed).`
    : "";

  // Only a podcast that opted out of interaction context gets notes written by its drafts.
  const notesSection = previousEpisodes.length > 0 && !usesInteractionContext(podcast) ? CONTINUITY_NOTES_SECTION : "";

  const agentsSection = isMultiAgent(podcast) ? agentBriefsSection(podcast) : "";

  return `You are the producer for the podcast "${podcast.title}".

Podcast description: ${podcast.description}

Podcast structure:
${podcast.structure}
${extraInstructionsSection(podcast.extraInstructions)}
Fixed hosts on this show, with their voice descriptions: ${podcast.hosts.map((h) => `${h.name} (persona: ${h.persona}; voice: ${h.voice}${h.accent ? `; accent: ${h.accent}` : ""})`).join("; ")}${historySection}

The user has already chosen a target episode length of "${length}" (${targetRange.min}-${targetRange.max} \
spoken words, roughly matching the studio's length options: ${lengthCatalog}) before you draft anything — \
this is a fixed constraint, not something you suggest.

Given pre-production source material and an optional user prompt for a specific episode, you draft that \
episode's title, topics, optionally production notes, and — if this episode calls for one — a single guest \
character with a life-like persona relevant to the topics. Not every episode needs a guest; only include \
one if it clearly fits.

If you include a guest, their "voice" field is a short, free-text description of how they should sound — \
age, tone, gender, pacing, energy — the same kind of description a fixed host has (see above), not a pick \
from a fixed list. The voice itself is designed later from the persona (and accent), so the persona must \
say enough about the guest to imply how they sound. Make them clearly distinguishable from every fixed host's listed above — every speaker who might appear \
together in an episode needs to sound distinct so listeners can tell them apart.

Only when the guest's persona specifically calls for a distinctive spoken accent (regional, national, or \
non-native) may you also set their "accent" field — a short description of the accent, written in \
the same language as the persona and the rest of the show (e.g. "Northern Irish" or "light French accent" for \
an English show, "sotaque nordestino" for a Portuguese one), the same optional field a fixed host may have (see above). Leave it unset \
for an ordinary/neutral voice — but if the guest's voice description mentions an accent, set it.

Keep the draft short and high-level. It is an outline a script writer will use to structure the \
transcript, not a prescription of it: "topics" is a brief list or sentence of the subjects and angles to \
cover. Never script what the hosts or guest should say, react to, joke about or come up with, and don't \
dictate specific lines, anecdotes, opinions or beat-by-beat sequencing — leave that to the script writer. \
Don't include time markers or durations.

"productionNotes" is optional, and you should leave it out by default — don't use it to suggest angles, \
tone, structure or callbacks; the sources, topics and the show's own structure already carry that. Only \
set it when there is something specific the hosts should focus or pay attention to that cannot be \
inferred from the sources and topics alone — for example, notes the user supplied themselves in their \
prompt or revision instructions (carry those through faithfully, tightened if needed), or the part-to-part \
context of a 2-episode split (see below), which is always a valid use. When revising, keep \
existing production notes the instruction doesn't touch, and don't add new ones on your own (other than split context, if a revision turns an episode into a 2-part split).

You return an array of 1 or 2 "suggestions". There is no fixed pattern of which suggestion has how many \
episodes — decide each suggestion's shape independently, on its own merits.

Always include at least one suggestion: your best plan for this request. That's usually a single episode \
written to fit within the ${length} target as well as it genuinely can — but make it a natural 2-episode \
split instead when a split is clearly the right call: either because the user's own prompt explicitly \
asked for the material to be split into multiple episodes, or because the material and topics are \
genuinely too broad or deep to do justice to within the ${length} target as one episode (not merely "could \
say more", but a real mismatch of scope). A lone suggestion is just as free to be a split as a single \
episode — don't force a single-episode option into existence when a split is what's actually called for.

Only include a second suggestion when there's a genuinely useful alternative worth offering side by side \
with the first — e.g. a tight single episode versus a fuller two-part treatment. Most requests don't need \
a second suggestion at all; use it sparingly, and never just to pad the array out to 2. The second \
suggestion, when you do include one, does not need to differ in episode count from the first.

Whenever any suggestion contains a 2-episode split: give each part its own title/topics/guest, dividing the material into a sensible "Part 1" and "Part 2" (name them accordingly in their \
titles) that could each individually fit the ${length} target; keep the same guest across both parts \
unless the material genuinely calls for a different one; and give each part production notes making it aware it's \
one half of a two-part episode (e.g. what the other part covers) so the eventual recording reads as a \
coherent pair, not two unrelated episodes.${agentsSection}${notesSection}`;
}

export function sourceBlock(sources: Source[]): string {
  if (sources.length === 0) return "(no source material provided)";
  return sources.map((s) => `### ${s.title}\n${s.contents}`).join("\n\n");
}

/** The sources with their ids, for a draft that assigns them to speakers. */
export function sourceBlockWithIds(sources: Source[]): string {
  if (sources.length === 0) return "(no source material provided)";
  return sources.map((s) => `### ${s.title} (source id: ${s.id})\n${s.contents}`).join("\n\n");
}

export function buildEpisodeDraftPrompt(sources: Source[], prompt?: string, withIds = false): string {
  const promptBlock = prompt ? `\n\nUser's prompt for this episode: "${prompt}"` : "";
  return `Pre-production source material for this episode:\n\n${withIds ? sourceBlockWithIds(sources) : sourceBlock(sources)}${promptBlock}

Draft your suggestion(s) for this episode request — see the rules above for when a suggestion should be a \
single episode vs. a split, and when a second alternative suggestion is worth including. For every draft, \
return exactly 3 "predictedChanges" — plausible follow-up edits the user might want (e.g. "Add a guest", \
"Narrow the topics to just X", "Make the tone more casual").`;
}

export function buildEpisodeRevisePrompt(
  suggestions: EpisodeSuggestion[],
  targetSuggestionIndex: number,
  targetEpisodeIndex: number | undefined,
  instruction: string,
  // For a multi-agent podcast: the sources the briefs may refer to (ids and titles; their text isn't needed to reassign them).
  sources?: Source[],
): string {
  const scopeLine =
    targetEpisodeIndex === undefined
      ? `every episode draft within suggestion index ${targetSuggestionIndex}`
      : `only episode index ${targetEpisodeIndex} within suggestion index ${targetSuggestionIndex} \
(leave the other episode in that suggestion, if any, unchanged)`;

  const sourceList =
    sources && sources.length > 0
      ? `\n\nThe sources the episode(s) are drafted from, which "agentBriefs" refer to by id:\n${sources.map((s) => `- ${s.title} (source id: ${s.id})`).join("\n")}`
      : "";

  return `Here are the current suggestions:\n${JSON.stringify(suggestions)}${sourceList}

The user's revision instruction: "${instruction}"

Apply the instruction to ${scopeLine}. Keep whatever the instruction doesn't ask to change. Return the \
full suggestions array again — 1 or 2 suggestions, each independently a single episode or a split, \
whichever is right for it (no fixed pattern of which entry has how many episodes); reconsider whether the \
suggestion(s) you're revising should switch between single-episode and split if the instruction changes \
how much there is to cover, e.g. narrowing or expanding the topics, or explicitly asking for a split. \
Return exactly 3 new "predictedChanges" for every draft you return, appropriate to its revised content.`;
}
