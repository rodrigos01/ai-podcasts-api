import type { AgentBrief } from "../schemas/agent.schema";

/** The `speaker` of the brief that belongs to the episode's guest (a guest has no id until the episode exists). */
export const GUEST_SPEAKER = "guest";

/** The heading of the production-notes section that spells out who knows what. */
export const KNOWLEDGE_HEADING = "Who knows what";

const KNOWLEDGE_HEADING_RE = /^[ \t]*Who knows what:?[ \t]*$/im;

/**
 * Splits production notes into the notes everyone gets and the "Who knows
 * what" section at their end. The section is written for the client (and the
 * user) to see how the episode's knowledge is divided; it is never shown to the
 * speakers, since it would hand each one the other's private briefing.
 */
export function splitKnowledgeNotes(notes: string | undefined): { shared: string | undefined; knowledge: string | undefined } {
  if (!notes) return { shared: undefined, knowledge: undefined };
  const match = KNOWLEDGE_HEADING_RE.exec(notes);
  if (!match) return { shared: notes.trim() || undefined, knowledge: undefined };
  const shared = notes.slice(0, match.index).trim();
  const knowledge = notes.slice(match.index).trim();
  return { shared: shared || undefined, knowledge: knowledge || undefined };
}

/** `notes` with its "Who knows what" section replaced by `section` (or removed, when `section` is empty). */
export function withKnowledgeNotes(notes: string | undefined, section: string | undefined): string | undefined {
  const { shared } = splitKnowledgeNotes(notes);
  return [shared, section?.trim()].filter(Boolean).join("\n\n") || undefined;
}

export interface KnowledgeEntry {
  name: string;
  role: "host" | "guest";
  sourceTitles: string[];
  briefing?: string;
}

/** The "Who knows what" section of the production notes, rendered from the structured briefs. */
export function renderKnowledgeSection(entries: KnowledgeEntry[]): string {
  if (entries.length === 0) return "";
  const lines = entries.map((entry) => {
    const sources =
      entry.sourceTitles.length > 0
        ? `has read ${entry.sourceTitles.map((title) => `"${title}"`).join(", ")}`
        : "has read none of the sources";
    const briefing = entry.briefing?.trim() ? ` Briefing: ${entry.briefing.trim()}` : "";
    return `- ${entry.name} (${entry.role}): ${sources}.${briefing}`;
  });
  return `${KNOWLEDGE_HEADING}:\n${lines.join("\n")}`;
}

export interface BriefContext {
  /** The ids of the hosts that can appear (every host of the podcast, or the episode's cast). */
  hostIds: string[];
  hasGuest: boolean;
  /** When known, the only sources a brief may refer to (the episode's). */
  sourceIds?: string[];
}

/**
 * Cleans briefs coming from the draft call or a client: drops those for people
 * who are not in the cast, repeated ones and unknown sources, and trims the
 * briefing. With `fillCast`, every listed speaker ends up with a brief, and a
 * source no brief gives to anyone goes to all of them: a source nobody can read
 * would silently vanish from the episode.
 */
export function normalizeAgentBriefs(
  briefs: AgentBrief[] | undefined,
  ctx: BriefContext,
  fillCast?: string[],
): AgentBrief[] {
  const allowed = new Set([...ctx.hostIds, ...(ctx.hasGuest ? [GUEST_SPEAKER] : [])]);
  const sourceIds = ctx.sourceIds ? new Set(ctx.sourceIds) : null;
  const seen = new Set<string>();
  const out: AgentBrief[] = [];
  for (const brief of briefs ?? []) {
    if (!allowed.has(brief.speaker) || seen.has(brief.speaker)) continue;
    seen.add(brief.speaker);
    const briefing = brief.briefing?.trim();
    out.push({
      speaker: brief.speaker,
      sourceIds: [...new Set(brief.sourceIds)].filter((id) => !sourceIds || sourceIds.has(id)),
      ...(briefing ? { briefing } : {}),
    });
  }
  if (!fillCast) return out;

  const everySource = ctx.sourceIds ?? [];
  const cast = fillCast.filter((speaker) => allowed.has(speaker));
  const completed = cast.map(
    (speaker) => out.find((brief) => brief.speaker === speaker) ?? { speaker, sourceIds: everySource },
  );
  const assigned = new Set(completed.flatMap((brief) => brief.sourceIds));
  const orphans = everySource.filter((id) => !assigned.has(id));
  return orphans.length === 0
    ? completed
    : completed.map((brief) => ({ ...brief, sourceIds: [...brief.sourceIds, ...orphans] }));
}

/** What one speaker is allowed to know: their sources and briefing. No brief means every source and no briefing. */
export function knowledgeFor<S extends { id: string }>(
  briefs: AgentBrief[] | undefined,
  speakerKey: string,
  sources: S[],
): { sources: S[]; briefing?: string } {
  const brief = briefs?.find((b) => b.speaker === speakerKey);
  if (!brief) return { sources };
  const allowed = new Set(brief.sourceIds);
  return { sources: sources.filter((source) => allowed.has(source.id)), ...(brief.briefing ? { briefing: brief.briefing } : {}) };
}
