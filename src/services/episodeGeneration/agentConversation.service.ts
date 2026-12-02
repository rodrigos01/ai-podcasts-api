import { generatePlainTextWithId, PreviousInteractionNotFoundError } from "../../llm/geminiClient";
import {
  buildAgentBriefMessage,
  buildEpisodeOverMessage,
  buildProgressNote,
  buildReactionNote,
  buildRejectionNote,
  buildTurnMessage,
  END_MARKER,
  FINAL_NOTE,
  KEEP_GOING_NOTE,
  WRAP_UP_NOTE,
} from "../../llm/prompts/agentConversation.prompts";
import type { WordTarget } from "../../llm/prompts/scriptGeneration.prompts";
import type { AgentRun } from "../../schemas/agent.schema";
import type { Episode } from "../../schemas/episode.schema";
import type { Person } from "../../schemas/person.schema";
import type { Podcast } from "../../schemas/podcast.schema";
import type { Source } from "../../schemas/source.schema";
import type { PriorEpisode } from "../../utils/episodeHistory";
import { matchLabelPrefix, parseScriptTurns, type ScriptTurn } from "../../utils/scriptText";
import { countWords } from "../../utils/wordCount";
import { cleanScriptTurns, validateTurnTags } from "./scriptGeneration.service";
import { buildTranscript } from "./transcriptBuilder";

/** How many times one turn is asked for before the episode fails. */
export const MAX_TURN_ATTEMPTS = 3;
/** A safety net against a conversation that never ends. */
export const MAX_TURNS = 900;
/**
 * A conversation that adds fewer than `STALL_MIN_WORDS` words over `STALL_WINDOW_TURNS` turns has stalled (seen live:
 * both speakers trading one-word goodbyes, which would have run to `MAX_TURNS`), and fails instead of carrying on.
 */
export const STALL_WINDOW_TURNS = 20;
export const STALL_MIN_WORDS = 60;

/**
 * Phrases that close a show, before the show may close. A speaker who signs off at a fifth of the way through
 * ends the episode in everything but name (the other one answers in kind and they trade goodbyes). Deliberately
 * only the show's own sign-off: a character in the scene saying "bye" is fine. Used as a soft check: such a reply
 * is asked again, but the last attempt is always accepted, so a false positive costs calls and never the episode.
 */
const SIGN_OFF = /\b(that'?s (our|the|a) (show|episode|wrap)|see you (all )?next (time|week|episode)|until next time|thanks (so much )?for (listening|tuning in|watching)|thank you (so much )?for (listening|tuning in|watching)|this has been \w+|signing off|that'?s all (for|from) (us|me|this))\b/i;
export function looksLikeSignOff(text: string): boolean {
  return SIGN_OFF.test(text);
}
/**
 * The conversation is checkpointed (and its progress and settled transcript
 * persisted for early playback, see agentEpisode.service.ts) after every turn.
 * Every turn, not every few: the persisted transcript must never be ahead of the
 * checkpoint a resumed run would continue from.
 */
export const CHECKPOINT_EVERY_TURNS = 1;
/** A call that hasn't answered by then is treated as a failed attempt (one was seen hanging for minutes with no timeout). */
export const SPEAK_TIMEOUT_MS = 150_000;
/**
 * An end marker is only honoured once the episode reached this share of the minimum length; before that
 * the speaker is overruled and the other one told to keep going. It has to be the whole minimum: a lower
 * bar let a guest close a live episode at 63% of it (and on a show whose structure says when it ends,
 * the speakers stop where the structure does, not where the length target does).
 */
export const EARLY_END_RATIO = 1;
/** The conversation is cut off at this multiple of the maximum if nobody closed it. */
export const HARD_STOP_RATIO = 1.1;
/**
 * Each turn is a short, line-by-line call, not a whole script: a lower thinking level than
 * the single script call keeps a conversation of a couple hundred calls tolerable. Untested
 * against "high" on this path.
 */
export const TURN_THINKING_LEVEL = "low";

export type Pacing = "continue" | "wrap" | "final" | "stop";

/** Where the conversation stands against the episode's word range. */
export function pacing(words: number, target: WordTarget): Pacing {
  if (words >= target.max * HARD_STOP_RATIO) return "stop";
  if (words >= target.max) return "final";
  if (words >= target.min) return "wrap";
  return "continue";
}

/** Removes the end marker from a speaker's reply and says whether it was there. */
export function extractEnd(raw: string): { text: string; ended: boolean } {
  const ended = raw.includes(END_MARKER);
  return { text: raw.split(END_MARKER).join("").trim(), ended };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The text with every |reaction| removed and all whitespace gone: what is left is only the original speaker's words. */
function spokenSkeleton(text: string): string {
  return text.replace(/\|[^|]*\|/g, "").replace(/\s+/g, "");
}

export interface ParsedReply {
  turn: ScriptTurn;
  ended: boolean;
  /** The other speaker's previous turn rewritten with this speaker's |reactions| injected, when they backchanneled. */
  reaction?: string;
}

/**
 * Reads a speaker's reply: their one turn, optionally preceded by the other
 * speaker's previous turn rewritten with a backchannel injected. The label of
 * their own turn is added here (they are told to write none, and one they
 * did write is dropped). A reply that starts with the other speaker's label is a
 * backchannel: it must repeat the previous turn word for word except for the
 * |reactions|, none of them at its very start or end, and be followed by the
 * speaker's own labelled turn. Anything else with another speaker's label in it,
 * i.e. lines written for the other side, is rejected instead of guessed at; the
 * caller asks again.
 */
export function parseAgentTurn(
  raw: string,
  label: string,
  previous?: { speaker: string; text: string },
): ParsedReply {
  const { text, ended } = extractEnd(raw);
  if (!text) throw new Error(`${label} replied with nothing`);
  // A producer note is for the speaker only: one echoed or discussed in the reply would be spoken aloud.
  if (/\[\s*Producer\b|\bProducer note\b/i.test(text)) {
    throw new Error(`${label}'s reply mentions or repeats a producer note`);
  }
  const ownPrefix = `${label}:`;
  const startsOwn = text.startsWith(ownPrefix);
  const lead = startsOwn ? null : matchLabelPrefix(text);

  if (lead) {
    const otherLabel = lead.replace(/:\s*$/, "");
    if (!previous || otherLabel !== previous.speaker) {
      throw new Error(`${label}'s reply starts with another speaker's label "${otherLabel}"`);
    }
    // The two parts are on consecutive lines (the stop sequence ends a reply at a blank line).
    const parts = parseScriptTurns(text.replace(new RegExp(`(?<!\\n)\\n(?=${escapeRegExp(label)}:)`), "\n\n"));
    if (parts.length !== 2 || parts[0]!.speaker !== previous.speaker || parts[1]!.speaker !== label) {
      throw new Error(`${label}'s backchannel must be ${previous.speaker}'s previous turn, then ${label}'s own labelled turn`);
    }
    const reaction = parts[0]!.text.trim();
    if (spokenSkeleton(reaction) !== spokenSkeleton(previous.text)) {
      throw new Error(`${label}'s backchannel changed ${previous.speaker}'s words instead of only injecting reactions`);
    }
    if (reaction.startsWith("|") || reaction.endsWith("|")) {
      throw new Error(`${label}'s backchannel is at the very start or end of ${previous.speaker}'s turn`);
    }
    const own = cleanScriptTurns([parts[1]!]);
    if (own.length !== 1) throw new Error(`${label} gave no spoken words after the backchannel`);
    validateTurnTags(own);
    return { turn: own[0]!, ended, ...(reaction !== previous.text.trim() ? { reaction } : {}) };
  }

  const body = startsOwn ? text.slice(ownPrefix.length).trim() : text;
  if (!body) throw new Error(`${label} replied with nothing`);
  const otherLabel = matchLabelPrefix(body);
  if (otherLabel) throw new Error(`${label}'s reply starts with another speaker's label "${otherLabel.trim()}"`);

  const turns = cleanScriptTurns(parseScriptTurns(`${label}: ${body}`));
  const wrong = turns.find((turn) => turn.speaker !== label);
  if (wrong) throw new Error(`${label}'s reply contains lines for "${wrong.speaker}"`);
  if (turns.length !== 1) throw new Error(`${label}'s reply is not exactly one turn (${turns.length})`);
  validateTurnTags(turns);
  return { turn: turns[0]!, ended };
}

/** One cast member of the conversation, with everything that is theirs alone. */
export interface AgentSeat {
  person: Person;
  isHost: boolean;
  label: string;
  systemInstruction: string;
  /** Only the sources this speaker may read. */
  sources: Source[];
  briefing?: string;
  /** Where the speaker's conversation continues from; changes with every turn they take. */
  interactionId?: string;
  /** Whether they already got the episode's brief. */
  briefed: boolean;
  /** The earlier episodes are already in `interactionId`'s conversation. */
  remembersSeries: boolean;
  /** The speaker's earlier episodes, sent in their brief when there is no conversation to continue. */
  history?: PriorEpisode[];
}

export interface SpeakRequest {
  systemInstruction: string;
  prompt: string;
  previousInteractionId?: string;
}

/** The one model call of a turn; replaceable so the loop can be tested without the API. */
export type Speak = (request: SpeakRequest) => Promise<{ text: string; interactionId: string }>;

export const speakWithGemini: Speak = ({ systemInstruction, prompt, previousInteractionId }) => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Gemini call timed out after ${SPEAK_TIMEOUT_MS / 1000}s`)), SPEAK_TIMEOUT_MS);
  });
  return Promise.race([
    generatePlainTextWithId({
      systemInstruction,
      prompt,
      thinkingLevel: TURN_THINKING_LEVEL,
      // A turn is one paragraph (a Style line and a backchannel are separated by a single newline).
      // Without a stop, a reply to a message ending in a producer note carried on by itself, writing the
      // other speaker's lines and its own further turns (and a goodbye), all stored in the speaker's own
      // conversation: 9-13 outputs per call in a probe, one with the stop.
      stopSequences: ["\n\n"],
      firstOutputOnly: true,
      // Kept server-side so the speaker's next call (and, for a host, their next episode) can continue from it.
      store: true,
      ...(previousInteractionId ? { previousInteractionId } : {}),
    }),
    timeout,
  ]).finally(() => clearTimeout(timer));
};

export interface ConversationInput {
  podcast: Podcast;
  episode: Episode;
  wordTarget: WordTarget;
  /** The two speakers, the one that opens first. */
  seats: [AgentSeat, AgentSeat];
  /** The checkpoint to continue from, when this run replaces one that was lost. */
  resume?: AgentRun | null;
  /** Called every `CHECKPOINT_EVERY_TURNS` turns, and once before the first (not on a resume). */
  onCheckpoint?: (run: AgentRun, wordCount: number) => Promise<void>;
  speak?: Speak;
}

export interface ConversationResult {
  transcript: string;
  wordCount: number;
  turnCount: number;
  /** Each speaker's last interaction, by person id. */
  interactionIds: Record<string, string>;
}

interface Turn {
  speaker: string;
  text: string;
  style?: string;
}

/**
 * Writes an episode by letting its two speakers talk: one independent
 * conversation per speaker, each only ever told what the other said aloud, and
 * what is theirs alone (their sources and private briefing) in their own brief.
 * They take strict turns. The loop brings back the mechanical length control the
 * single script call can't have: producer notes tell the speakers to close once the
 * word range is reached, and the conversation is cut off if nobody does.
 */
export async function runAgentConversation(input: ConversationInput): Promise<ConversationResult> {
  const speak = input.speak ?? speakWithGemini;
  const seats = input.seats;
  const byLabel = new Map(seats.map((seat) => [seat.label, seat]));
  const turns: Turn[] = [];
  let words = 0;
  const wordsAtTurn: number[] = []; // words after each turn, for the stall guard

  if (input.resume) {
    for (const turn of input.resume.turns) {
      turns.push(turn);
      words += countWords(turn.text);
      wordsAtTurn.push(words);
    }
    for (const seat of seats) {
      const id = input.resume.interactionIds[seat.person.id];
      if (id) {
        seat.interactionId = id;
        seat.remembersSeries = seat.isHost;
      }
      seat.briefed = input.resume.briefed.includes(seat.person.id);
    }
  }

  const checkpoint = () =>
    input.onCheckpoint?.(
      {
        turns,
        interactionIds: Object.fromEntries(
          seats.filter((seat) => seat.interactionId).map((seat) => [seat.person.id, seat.interactionId!]),
        ),
        briefed: seats.filter((seat) => seat.briefed).map((seat) => seat.person.id),
      },
      words,
    );
  if (!input.resume) await checkpoint();

  const lastTurn = () => turns[turns.length - 1];
  let current = lastTurn() ? seatAfter(seats, byLabel.get(lastTurn()!.speaker)) : seats[0];
  const wrapNotified = new Set<string>();
  let keepGoing = false;
  let ended = false;
  // What the last speaker slipped into the previous turn, for the speaker it was slipped into.
  let reactionNote: string | undefined;

  while (turns.length < MAX_TURNS) {
    const state = pacing(words, input.wordTarget);
    if (state === "stop") break;

    let note: string | undefined;
    if (keepGoing) {
      note = KEEP_GOING_NOTE;
      keepGoing = false;
    } else if (state === "final") {
      note = FINAL_NOTE;
    } else if (state === "wrap" && !wrapNotified.has(current.person.id)) {
      note = WRAP_UP_NOTE;
      wrapNotified.add(current.person.id);
    }

    // Before the closing stage every speaker is told how far along the episode is.
    const avgWords = Math.max(15, words / Math.max(1, turns.length));
    const remainingTurns = Math.max(2, Math.round((input.wordTarget.min - words) / avgWords / 2));
    const progress =
      state === "continue"
        ? buildProgressNote(
            current.isHost,
            Math.min(99, Math.floor((words / input.wordTarget.min) * 100)),
            current.isHost ? remainingTurns : undefined,
          )
        : undefined;
    const other = seatAfter(seats, current);
    const reply = await takeTurn(input, speak, current, other, lastTurn(), [note, reactionNote, progress], state === "continue");
    reactionNote = undefined;
    if (reply.reaction) {
      // The recording keeps the other speaker's turn with the reaction in it.
      const previousTurn = lastTurn()!;
      words += countWords(reply.reaction) - countWords(previousTurn.text);
      previousTurn.text = reply.reaction;
      reactionNote = buildReactionNote(current.label, reply.reaction);
    }
    turns.push(reply.turn);
    words += countWords(reply.turn.text);
    wordsAtTurn.push(words);
    if (turns.length > STALL_WINDOW_TURNS && words - wordsAtTurn[turns.length - 1 - STALL_WINDOW_TURNS]! < STALL_MIN_WORDS) {
      throw new Error(`The conversation stalled: ${STALL_WINDOW_TURNS} turns added fewer than ${STALL_MIN_WORDS} words`);
    }

    if (reply.ended) {
      if (words >= input.wordTarget.min * EARLY_END_RATIO) {
        ended = true;
        break;
      }
      keepGoing = true; // too early: the marker is dropped and the other speaker is told to go on
    }

    current = other;
    if (turns.length % CHECKPOINT_EVERY_TURNS === 0) await checkpoint();
  }

  // The speaker who did not get the last word is told it was the end, so their own
  // conversation (which for a host is their next episode's starting point) holds the whole episode.
  const closing = lastTurn();
  if (closing) {
    const listener = seatAfter(seats, byLabel.get(closing.speaker));
    if (listener.briefed && listener.interactionId) {
      await speak({
        systemInstruction: listener.systemInstruction,
        prompt: buildEpisodeOverMessage(closing.speaker, closing.text),
        previousInteractionId: listener.interactionId,
      })
        .then((result) => {
          listener.interactionId = result.interactionId;
        })
        .catch((err) => console.warn(`Could not tell ${listener.label} the episode was over:`, err));
    }
  }
  if (!ended) {
    console.warn(
      `Conversation for "${input.episode.title}" was cut off after ${turns.length} turns and ${words} words (nobody closed it).`,
    );
  }

  const transcript = buildTranscript(
    turns.map((turn) => ({ speakerName: turn.speaker, text: turn.text, style: turn.style })),
  );
  return {
    transcript,
    wordCount: countWords(transcript),
    turnCount: turns.length,
    interactionIds: Object.fromEntries(
      seats.filter((seat) => seat.interactionId).map((seat) => [seat.person.id, seat.interactionId!]),
    ),
  };
}

function seatAfter(seats: [AgentSeat, AgentSeat], seat: AgentSeat | undefined): AgentSeat {
  return seat === seats[0] ? seats[1] : seats[0];
}

/** One speaker's turn: builds what they are told, asks, and re-asks when the reply isn't a clean turn. */
async function takeTurn(
  input: ConversationInput,
  speak: Speak,
  seat: AgentSeat,
  other: AgentSeat,
  previous: Turn | undefined,
  notes: (string | undefined)[],
  /** Before the closing stage: a reply that signs the show off is asked again (except on the last attempt). */
  guardSignOff: boolean,
): Promise<ParsedReply> {
  let lastError: unknown;
  let rejection: string | undefined;
  for (let attempt = 1; attempt <= MAX_TURN_ATTEMPTS; attempt++) {
    const allNotes = [...notes, rejection ? buildRejectionNote(rejection) : undefined];
    const message = buildMessage(input, seat, other, previous, allNotes.filter(Boolean).join("\n\n") || undefined);
    try {
      // A retry continues from the same point: the failed reply was never chained on.
      const result = await speak({
        systemInstruction: seat.systemInstruction,
        prompt: message,
        ...(seat.interactionId ? { previousInteractionId: seat.interactionId } : {}),
      });
      let parsed: ParsedReply;
      try {
        parsed = parseAgentTurn(result.text, seat.label, previous);
      } catch (err) {
        // Tell the speaker why on the retry (an API failure, unlike this, says nothing about their reply).
        rejection = err instanceof Error ? err.message : String(err);
        throw err;
      }
      if (guardSignOff && attempt < MAX_TURN_ATTEMPTS && looksLikeSignOff(parsed.turn.text)) {
        rejection = "it signs the show off, but the episode is far from over: keep playing the scene, or start a new one";
        throw new Error(`${seat.label} signed the show off before the closing stage`);
      }
      seat.interactionId = result.interactionId;
      seat.briefed = true;
      return parsed;
    } catch (err) {
      if (err instanceof PreviousInteractionNotFoundError && !seat.briefed && seat.interactionId) {
        // The host's stored conversation is gone (past its retention): start theirs over with
        // their earlier episodes in the brief, if they have a way to get them.
        console.warn(`${err.message}; ${seat.label} starts over with their earlier episodes in the brief.`);
        delete seat.interactionId;
        seat.remembersSeries = false;
        continue;
      }
      lastError = err;
      console.warn(
        `Turn attempt ${attempt}/${MAX_TURN_ATTEMPTS} of ${seat.label} in "${input.episode.title}" failed: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
  throw lastError;
}

function buildMessage(
  input: ConversationInput,
  seat: AgentSeat,
  other: AgentSeat,
  previous: Turn | undefined,
  note: string | undefined,
): string {
  if (seat.briefed) {
    // A briefed speaker always has something the other one just said to answer.
    return buildTurnMessage(other.label, previous!.text, note);
  }
  const brief = buildAgentBriefMessage({
    podcast: input.podcast,
    episode: input.episode,
    wordTarget: input.wordTarget,
    you: seat.person,
    youLabel: seat.label,
    youAreHost: seat.isHost,
    other: other.person,
    otherLabel: other.label,
    otherIsHost: other.isHost,
    sources: seat.sources,
    ...(seat.briefing ? { briefing: seat.briefing } : {}),
    ...(seat.history ? { history: seat.history } : {}),
    remembersSeries: seat.remembersSeries,
    opening: previous ? { you: false, line: previous.text } : { you: true },
  });
  return note ? `${brief}\n\n${note}` : brief;
}
