import { buildAgentSystemInstruction } from "../../llm/prompts/agentConversation.prompts";
import type { WordTarget } from "../../llm/prompts/scriptGeneration.prompts";
import type { AgentRun } from "../../schemas/agent.schema";
import type { Episode } from "../../schemas/episode.schema";
import type { Podcast } from "../../schemas/podcast.schema";
import type { Source } from "../../schemas/source.schema";
import { GUEST_SPEAKER, knowledgeFor } from "../../utils/agentBriefs";
import { runAgentConversation, type AgentSeat, type Speak } from "./agentConversation.service";
import { speakerLabel, type Cast, type Speaker } from "./speakerSelection";
import { sealedChunksSoFar } from "./chunker";
import { buildTranscript } from "./transcriptBuilder";

export interface AgentEpisodeInput {
  podcast: Podcast;
  /** The episode, with its continuity notes (written by the draft call or the notes-only call) when the show has history. */
  episode: Episode;
  cast: Cast;
  sources: Source[];
  wordTarget: WordTarget;
  /** The checkpoint of the run this one replaces, if any. */
  resume?: AgentRun | null;
  /** Persists the checkpoint and the progress of the conversation (it must fail if the run lost its lease). */
  checkpoint: (run: AgentRun, wordCount: number) => Promise<void>;
  speak?: Speak;
}

export interface AgentEpisodeResult {
  transcript: string;
  wordCount: number;
}

/** The key an episode's briefs use for a speaker. */
export function speakerKey(speaker: Speaker): string {
  return speaker.isHost ? speaker.id : GUEST_SPEAKER;
}

/**
 * Writes an episode with one agent per speaker (agentConversation.service.ts):
 * hands each one only their own sources and briefing. A host's memory of the
 * earlier episodes is the episode's continuity notes in the brief, the same for
 * both speakers: what was said aloud in them, since the speakers only ever know
 * what was said.
 */
export async function generateAgentEpisode(input: AgentEpisodeInput): Promise<AgentEpisodeResult> {
  const { podcast, episode, cast } = input;
  const [a, b] = cast.speakers;

  // The speaker who opens goes first: they are the first seat.
  const ordered = a.id === cast.kickoffSpeakerId ? [a, b] : [b, a];
  const seats = ordered.map((speaker): AgentSeat => {
    const other = speaker === a ? b : a;
    const knowledge = knowledgeFor(episode.agentBriefs, speakerKey(speaker), input.sources);
    return {
      person: speaker,
      isHost: speaker.isHost,
      label: speakerLabel(speaker.name, other.name),
      systemInstruction: buildAgentSystemInstruction(podcast, speaker, speaker.isHost),
      sources: knowledge.sources,
      ...(knowledge.briefing ? { briefing: knowledge.briefing } : {}),
    };
  });

  const result = await runAgentConversation({
    podcast,
    episode,
    wordTarget: input.wordTarget,
    seats: seats as [AgentSeat, AgentSeat],
    resume: input.resume,
    onCheckpoint: input.checkpoint,
    ...(input.speak ? { speak: input.speak } : {}),
  });
  return { transcript: result.transcript, wordCount: result.wordCount };
}

/**
 * What to write on the episode each time a turn lands, so a listener can start
 * before the conversation ends: the checkpoint (`agentRun`), the progress, and
 * the transcript and sealed TTS chunks of the turns that are final. The latest
 * turn is not final yet: the next speaker can still slip a backchannel into it
 * (agentConversation.service.ts), so it is withheld until another turn follows.
 * Sealed chunks are every chunk but the last of the settled transcript
 * (`sealedChunksSoFar`), and only once both speakers have spoken; the first one
 * flips the episode to "streamable". The final write replaces all of this with
 * the whole transcript (orchestrator.ts).
 */
export function buildAgentProgressPatch(
  run: AgentRun,
  wordCount: number,
  wordTarget: WordTarget,
): Partial<Episode> {
  const settled = run.turns.slice(0, -1);
  const patch: Partial<Episode> = {
    agentRun: run,
    progress: { stage: "conversation", currentWordCount: wordCount, targetWordRange: wordTarget },
  };
  if (settled.length === 0) return patch;

  const transcript = buildTranscript(
    settled.map((turn) => ({ speakerName: turn.speaker, text: turn.text, style: turn.style })),
  );
  const bothSpoke = new Set(settled.map((turn) => turn.speaker)).size >= 2;
  const sealed = bothSpoke ? sealedChunksSoFar(transcript) : [];
  return {
    ...patch,
    transcript,
    ...(sealed.length > 0
      ? { ttsChunks: sealed, status: "streamable" as const, audioComplete: false, audioDurationSeconds: null }
      : {}),
  };
}
