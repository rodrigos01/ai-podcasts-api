import { buildAgentSystemInstruction } from "../../llm/prompts/agentConversation.prompts";
import type { WordTarget } from "../../llm/prompts/scriptGeneration.prompts";
import type { AgentRun } from "../../schemas/agent.schema";
import type { Episode } from "../../schemas/episode.schema";
import type { Podcast } from "../../schemas/podcast.schema";
import type { Source } from "../../schemas/source.schema";
import { GUEST_SPEAKER, knowledgeFor } from "../../utils/agentBriefs";
import type { PriorEpisode } from "../../utils/episodeHistory";
import { runAgentConversation, type AgentSeat, type Speak } from "./agentConversation.service";
import { defaultAgentContinuityDeps, hostEpisodes, openHostChain, type AgentContinuityDeps } from "./agentContinuity";
import { speakerLabel, type Cast, type Speaker } from "./speakerSelection";
import { sealedChunksSoFar } from "./chunker";
import { buildTranscript } from "./transcriptBuilder";

export interface AgentEpisodeInput {
  podcast: Podcast;
  episode: Episode;
  cast: Cast;
  sources: Source[];
  wordTarget: WordTarget;
  /** The earlier episodes with a transcript (utils/episodeHistory.ts), oldest first. */
  priorEpisodes: PriorEpisode[];
  /** The checkpoint of the run this one replaces, if any. */
  resume?: AgentRun | null;
  /** Persists the checkpoint and the progress of the conversation (it must fail if the run lost its lease). */
  checkpoint: (run: AgentRun, wordCount: number) => Promise<void>;
  speak?: Speak;
  deps?: AgentContinuityDeps;
}

export interface AgentEpisodeResult {
  transcript: string;
  wordCount: number;
  /** The hosts' conversations at the end of the episode, by host id; the guest's is only for this episode and is dropped. */
  hostInteractionIds: Record<string, string>;
}

/** The key an episode's briefs use for a speaker. */
export function speakerKey(speaker: Speaker): string {
  return speaker.isHost ? speaker.id : GUEST_SPEAKER;
}

/**
 * Writes an episode with one agent per speaker (agentConversation.service.ts):
 * hands each one only their own sources and briefing, and continues each host
 * from their own conversation of the episodes they were in.
 */
export async function generateAgentEpisode(input: AgentEpisodeInput): Promise<AgentEpisodeResult> {
  const { podcast, episode, cast } = input;
  const [a, b] = cast.speakers;

  // The speaker who opens goes first: they are the first seat.
  const ordered = a.id === cast.kickoffSpeakerId ? [a, b] : [b, a];
  const seats = await Promise.all(
    ordered.map(async (speaker): Promise<AgentSeat> => {
      const other = speaker === a ? b : a;
      const knowledge = knowledgeFor(episode.agentBriefs, speakerKey(speaker), input.sources);
      const seat: AgentSeat = {
        person: speaker,
        isHost: speaker.isHost,
        label: speakerLabel(speaker.name, other.name),
        systemInstruction: buildAgentSystemInstruction(podcast, speaker, speaker.isHost),
        sources: knowledge.sources,
        ...(knowledge.briefing ? { briefing: knowledge.briefing } : {}),
        briefed: false,
        remembersSeries: false,
      };
      if (speaker.isHost) {
        // On a resume the checkpoint already holds where each conversation stands.
        const chain = input.resume
          ? { history: hostEpisodes(input.priorEpisodes, speaker.id) }
          : await openHostChain(podcast, speaker, input.priorEpisodes, input.deps ?? defaultAgentContinuityDeps);
        seat.history = chain.history;
        if ("previousInteractionId" in chain && chain.previousInteractionId) {
          seat.interactionId = chain.previousInteractionId;
          seat.remembersSeries = true;
        }
      }
      return seat;
    }),
  );

  const result = await runAgentConversation({
    podcast,
    episode,
    wordTarget: input.wordTarget,
    seats: seats as [AgentSeat, AgentSeat],
    resume: input.resume,
    onCheckpoint: input.checkpoint,
    ...(input.speak ? { speak: input.speak } : {}),
  });

  const hostIds = new Set(seats.filter((seat) => seat.isHost).map((seat) => seat.person.id));
  return {
    transcript: result.transcript,
    wordCount: result.wordCount,
    hostInteractionIds: Object.fromEntries(Object.entries(result.interactionIds).filter(([id]) => hostIds.has(id))),
  };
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
