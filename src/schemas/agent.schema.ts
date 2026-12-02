import { z } from "zod";
import { optionalText } from "./common.schema";

/**
 * What one cast member of a multi-agent episode may know: which of the
 * episode's sources they can read, and an optional private briefing (what they
 * know, believe or want to bring up beyond their sources and persona). Decided
 * by the episode wizard's draft, stored on the episode.
 *
 * `speaker` is a host's id, or the literal "guest": a guest has no id until
 * the episode is created, and an episode has at most one.
 */
export const agentBriefSchema = z.object({
  speaker: z.string().min(1),
  sourceIds: z.array(z.string().min(1)),
  briefing: optionalText,
});

/**
 * The checkpoint of a multi-agent conversation that is being written, so a run
 * lost with its instance resumes where it was instead of starting over (the
 * conversation is dozens of calls long). Cleared when the episode is
 * regenerated and when it finishes.
 */
export const agentRunSchema = z.object({
  turns: z.array(z.object({ speaker: z.string().min(1), text: z.string(), style: z.string().optional() })),
  /** The latest stored interaction of each agent, by person id. */
  interactionIds: z.record(z.string(), z.string()),
  /** The people who already received the episode's opening brief. */
  briefed: z.array(z.string()),
});

export type AgentBrief = z.infer<typeof agentBriefSchema>;
export type AgentRun = z.infer<typeof agentRunSchema>;
