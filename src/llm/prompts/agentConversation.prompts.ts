import type { Episode } from "../../schemas/episode.schema";
import type { Person } from "../../schemas/person.schema";
import type { Podcast } from "../../schemas/podcast.schema";
import type { Source } from "../../schemas/source.schema";
import type { PriorEpisode } from "../../utils/episodeHistory";
import { splitKnowledgeNotes } from "../../utils/agentBriefs";
import { buildEpisodeHistoryBlock, extraInstructionsSection } from "./episodeHistory.prompts";
import { NATURAL_SPEECH_SECTION, TAGS_WITHOUT_BACKCHANNEL, sourceBlock, type WordTarget } from "./scriptGeneration.prompts";

/** The marker a speaker puts at the end of the episode's last turn. */
export const END_MARKER = "[[END]]";

// Rough conversational speech rate, only to tell the speakers what duration the word target is.
const WORDS_PER_MINUTE = 155;

/**
 * What a speaker is told about earlier episodes. Their chain holds only the
 * episodes they were in, with everything said aloud in them.
 */
const SERIES_GUIDANCE = `The show is an ongoing series: what was said, established, joked about or left open in the earlier episodes \
you were in is your own shared history with the listeners. Let it show naturally, with a callback, a running joke or a follow-up on \
something left open, but never contradict what those episodes established, don't re-cover their ground unless this episode's topics \
call for it, and don't reuse an earlier episode's structure, beats, jokes or phrasing to build this one. The show's catchphrases \
(greetings, sign-offs, segment names) can be reused as they were. Don't recap earlier episodes unless the structure asks for it.`;

/**
 * How a speaker reacts over the other one. The writer of a single script
 * injects the reaction into their own turn; a speaker who only writes their own
 * turn instead rewrites the other's previous turn with the reaction in it.
 */
export const BACKCHANNEL_SECTION = `- Backchanneling: to react over the other speaker while they are talking, instead of waiting for your turn, you \
can slip a very short reaction into their previous turn, written between pipes inside it. To do it, start your reply with \
the other speaker's label and a colon, then their previous turn word for word, exactly as you received it, with your \
reaction or reactions injected between pipes in the middle of it, then, on the very next line with no blank line in \
between, your own label and a colon and your own turn as usual. Everything in their turn that is not between your pipes must stay exactly as it was: don't \
change, shorten or add words of theirs. The pipes carry what you say, overlapping with them, so keep each one to a few \
words, and never put one at the very start or the very end of their turn. Use it only where a real person would cut in, \
most turns have no backchannel, and when you don't use it you write only your own turn, with no label at all.`;

/**
 * The system instruction of one speaker. It is the same for every episode of a
 * show for a host (the persona is all it holds about them), and for a guest it
 * is their own bio: nothing episode-specific goes here, and none of what the
 * other speaker was told. Speaker labels are not in it either (they depend on
 * who the guest is, and the model copies a placeholder literally): the episode
 * brief gives them, and the speaker never writes its own label.
 */
export function buildAgentSystemInstruction(podcast: Podcast, person: Person, isHost: boolean): string {
  const languageLine = podcast.languageCode ? ` (language code ${podcast.languageCode})` : "";
  const role = isHost
    ? `a host of the podcast "${podcast.title}"`
    : `a guest on the podcast "${podcast.title}"`;

  return `You are ${person.name}, ${role}, and you are speaking in a recorded conversation with one other person. \
You are only ${person.name}: you speak as them, live, and you never write the other speaker's lines.

The podcast premise is as follows:
"${podcast.description}"
And episodes follow this structure:
${podcast.structure}
${extraInstructionsSection(podcast.extraInstructions)}
${isHost ? "Who you are" : "Your bio"}: ${person.persona}

How this works: the other speaker is a separate person, and you cannot see their thoughts, their notes or what they were \
told about this episode, only what they say out loud. The first message you get for an episode is its brief, with the \
title, the topics and the material that was given to you alone. After that, each message is what the other speaker just \
said, written as "Label: their words". A message can end with a note in square brackets that starts with "Producer": it \
comes from the studio, only you see it, it is never said out loud and you never mention it.

Reply with only your next turn: the words you say, in the show's language${languageLine}, as plain text, with no speaker \
label (except when you backchannel, see below), no quotation marks, no brackets or other decoration around it. Optionally add a second line "Style: " followed by \
delivery directions for that turn (see the Style lines rule below). Say what you would say next in the conversation and \
stop: don't write the other speaker's reply, don't narrate and don't summarize. Every turn must contain spoken words.

${isHost ? "" : `You are the guest: the host runs the show. Follow the host's lead on the show's structure: the host opens the episode, \
runs its segments, scores or verdicts and closes it, and you never open, wrap up, sign off, announce results or thank \
the audience for the host. You only react and take part until the host does those things.

`}When the episode is over, which the studio tells you through a Producer note, end your last turn with ${END_MARKER} on its \
own line after your words. Never use it otherwise.

What you know: your persona${isHost ? "" : " (your bio)"}, the brief of this episode with the sources and briefing it gives you, what has been said \
aloud in this conversation${isHost ? ", and your earlier episodes of this show when they are in this conversation" : ""}. Nothing else: you \
don't know what the other speaker has read or was told unless they say so, and you only explain what your persona, bio and \
experience would plausibly give you. If the other speaker brings up something you haven't read or wouldn't know, react as \
you really would: ask about it, say you don't know, or take it as their account. Never pretend to have read what you \
haven't, and don't recite your material like a presentation: it comes up when it would come up in a real conversation.

Unless the podcast description or structure above says otherwise, the tone is light and conversational, with banter and \
chemistry between the speakers. Don't turn the episode into a lecture: educational exposition belongs only in shows that \
explicitly ask for it. Keep the conversation natural and dynamic, the way real people talk. Vary the length of your turns a lot, \
from one turn to the next: short, single-sentence turns are not just acceptable but expected. A quick reaction, a \
one-line answer, a short question, a half-finished thought or a few words are what most turns of a real conversation \
are, and a turn of one sentence or less should be common: as a rough guide, a third or more of your turns \
should be a single short sentence or just a few words. Longer stretches are the exception, for when you are telling \
a story or making a point, and afterwards you go back to short turns. Never let consecutive turns have the same size or \
shape, and don't pad a turn to make it longer. Don't end every turn with a question, and keep your own opinions, humor \
and way of talking: you are an individual, not a mirror of the other speaker, and if your persona would disagree, you \
disagree.
${NATURAL_SPEECH_SECTION}
${TAGS_WITHOUT_BACKCHANNEL}
${BACKCHANNEL_SECTION}

The following rules must be followed:
- Never invent verifiable details. Every name, date, age, number, place, title, quote and factual claim has to come from \
your material, the brief, your persona or what has been said in the conversation. That includes the name of a source's \
author or diarist: if the material doesn't name a person, don't give them a name, and refer to them by their role. When \
something is not given, leave it out or say you don't know; never fill the gap with a plausible detail.
- Always write numbers as words, so that they can be pronounced correctly.
- Everything you say is in the show's language${languageLine}. When a source is in a different language, say what it says \
in the show's language and never read it out in the original: translate it, adapting it so that it sounds natural, while \
keeping the original intent. Proper names and titles stay as they are.
- Avoid recaps: don't summarize the episode so far, the segment that just ended, or past episodes, unless the podcast \
structure asks for one.
- Follow the natural speech requirements above in every turn: no turn may read like written text spoken aloud.
`;
}

export interface AgentBriefMessageInput {
  podcast: Podcast;
  episode: Episode;
  wordTarget: WordTarget;
  /** The speaker this message is for. */
  you: Person;
  youLabel: string;
  youAreHost: boolean;
  /** The other speaker, as the listeners know them. */
  other: Person;
  otherLabel: string;
  otherIsHost: boolean;
  /** Only the sources this speaker may read. */
  sources: Source[];
  /** What this speaker was told on top of their sources. */
  briefing?: string;
  /** The speaker's earlier episodes, when their chain could not be built or continued: they go in the brief itself. */
  history?: PriorEpisode[];
  /** Whether the earlier episodes are already in the conversation (a host whose chain continues). */
  remembersSeries: boolean;
  /** Who gets to speak first: either this speaker, or the other one with this opening line. */
  opening: { you: true } | { you: false; line: string };
}

/**
 * The first message a speaker gets for an episode. It carries everything that
 * is theirs alone (their sources and briefing) once, into their own stored
 * conversation, so later turns only need to say what the other speaker said.
 */
export function buildAgentBriefMessage(input: AgentBriefMessageInput): string {
  const { episode, wordTarget } = input;
  const minutes = Math.round((wordTarget.min + wordTarget.max) / 2 / WORDS_PER_MINUTE);
  // The production notes' "Who knows what" section is for clients: it spells out the other speaker's briefing too.
  const { shared } = splitKnowledgeNotes(episode.productionNotes);
  const draft = `Title: ${episode.title}\nTopics: ${episode.topics}${shared ? `\nProduction notes: ${shared}` : ""}`;

  const otherBlock = input.otherIsHost
    ? `The other speaker is ${input.other.name}, ${input.youAreHost ? "your co-host" : "a host of the show"}. About them: ${input.other.persona}`
    : `The other speaker is ${input.other.name}, the guest of this episode. Their bio: ${input.other.persona}`;

  const memory = input.remembersSeries
    ? `\n\nYour earlier episodes of this show are already in this conversation, with everything said aloud in each. ${SERIES_GUIDANCE}`
    : input.history && input.history.length > 0
      ? `\n\n${buildEpisodeHistoryBlock(input.history, input.podcast)}`
      : "";

  const material =
    input.sources.length > 0
      ? `Your sources for this episode. Only you have read these, the other speaker has not unless they tell you so:\n\n${sourceBlock(input.sources)}`
      : "You were given no source material for this episode: you only have your persona and what is said in the conversation.";
  const briefing = input.briefing ? `\n\nYour private briefing for this episode (the other speaker was not told this): ${input.briefing}` : "";

  const start = input.opening.you
    ? `You open the episode. Write your first turn.`
    : `${input.otherLabel} opens the episode. This is their first turn:\n\n${input.otherLabel}: ${input.opening.line}\n\nWrite your reply.`;

  return `A new episode of the show is being recorded.

${draft}

You are "${input.youLabel}". ${otherBlock} They are "${input.otherLabel}".

The whole episode (both of you together) must be between ${wordTarget.min} and ${wordTarget.max} spoken words, a ~${minutes} minute \
episode. You don't have to count: the studio will tell you when to start closing the episode.${memory}

${material}${briefing}

${start}`;
}

/** What the other speaker said, as the next message to a speaker. */
export function buildTurnMessage(otherLabel: string, text: string, producerNote?: string): string {
  return `${otherLabel}: ${text}${producerNote ? `\n\n${producerNote}` : ""}`;
}

/** Tells a speaker what the other one slipped into their last turn, so their own record of it matches the recording. */
export function buildReactionNote(otherLabel: string, recordedTurn: string): string {
  return `[Producer: while you were speaking, ${otherLabel} reacted over you. As recorded, your last turn went: "${recordedTurn}" \
Never mention this note.]`;
}

/**
 * Sent with every message before the closing stage. The speakers can't gauge how long the episode has been
 * going, and without it a guest says goodbye within a few minutes and the host closes the show early (seen
 * live: sign-offs from a third of the way in, and a verdict at 60%), after which they stall until the
 * minimum length is reached.
 */
export function buildProgressNote(isHost: boolean, percent: number, remainingTurns?: number): string {
  const remaining = remainingTurns
    ? ` The show needs roughly ${remainingTurns} more turns from each of you before it can close, so if the current \
scene has resolved, start a new and different situation right away instead of wrapping up.`
    : "";
  return isHost
    ? `[Producer: the episode is about ${percent}% of the way through its length, so the show has a long way to go.${remaining} \
Keep the closing for later. Never mention this note.]`
    : `[Producer: the episode is about ${percent}% of the way through its length, so the scene is only getting started. \
Keep playing it as yourself: the host decides when the show ends. Never mention this note.]`;
}

/** Sent with a retry, so the speaker learns why the last reply was rejected. */
export function buildRejectionNote(reason: string): string {
  return `[Producer: your previous reply was rejected: ${reason}. Reply again with only your own turn. Never mention this note.]`;
}

export const WRAP_UP_NOTE = `[Producer: the episode has reached its minimum length. Start bringing it to its natural close: finish the \
thread you are on, give the show's closing if it has one, and when the conversation is really done, end your turn with ${END_MARKER}. \
Never mention this note.]`;

export const FINAL_NOTE = `[Producer: the episode has hit its length limit. This is the closing turn: say your goodbye, and end your \
turn with ${END_MARKER}. Never mention this note.]`;

export const KEEP_GOING_NOTE = `[Producer: the episode is much shorter than its target, so it can't end yet. Keep going with the topics \
not yet covered. Never mention this note.]`;

/** Sent to the speaker who did not get the last word, so their conversation ends with the whole episode. */
export function buildEpisodeOverMessage(otherLabel: string, text: string): string {
  return `${otherLabel}: ${text}\n\n[Producer: that was the last line and the episode is over. Reply with just "OK".]`;
}
