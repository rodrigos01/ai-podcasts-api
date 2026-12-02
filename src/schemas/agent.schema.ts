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
 * conversation is dozens of calls long). Just the turns as recorded: every call
 * resends the conversation, so nothing else is needed to continue. Cleared when
 * the episode is regenerated and when it finishes.
 */
export const agentRunSchema = z.object({
  turns: z.array(z.object({ speaker: z.string().min(1), text: z.string(), style: z.string().optional() })),
});

export type AgentBrief = z.infer<typeof agentBriefSchema>;
export type AgentRun = z.infer<typeof agentRunSchema>;
