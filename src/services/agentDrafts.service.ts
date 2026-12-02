import { getSource } from "../data/source.repository";
import type { AgentBrief } from "../schemas/agent.schema";
import type { EpisodeCreateInput } from "../schemas/episode.schema";
import type { Podcast } from "../schemas/podcast.schema";
import type { EpisodeWizardSuggestionsResponse } from "../schemas/wizard.schema";
import {
  GUEST_SPEAKER,
  normalizeAgentBriefs,
  renderKnowledgeSection,
  withKnowledgeNotes,
  type KnowledgeEntry,
} from "../utils/agentBriefs";
import { isMultiAgent } from "../utils/multiAgent";

/** The "Who knows what" section for these briefs, with the people and sources named. */
async function knowledgeSection(
  podcastId: string,
  podcast: Podcast,
  briefs: AgentBrief[],
  guestName: string | undefined,
): Promise<string> {
  const titles = new Map<string, string>();
  for (const id of new Set(briefs.flatMap((brief) => brief.sourceIds))) {
    const source = await getSource(podcastId, id);
    if (source) titles.set(id, source.title);
  }
  const entries: KnowledgeEntry[] = briefs.flatMap((brief): KnowledgeEntry[] => {
    const isGuest = brief.speaker === GUEST_SPEAKER;
    const name = isGuest ? guestName : podcast.hosts.find((host) => host.id === brief.speaker)?.name;
    if (!name) return [];
    return [
      {
        name,
        role: isGuest ? "guest" : "host",
        sourceTitles: brief.sourceIds.flatMap((id) => titles.get(id) ?? []),
        ...(brief.briefing ? { briefing: brief.briefing } : {}),
      },
    ];
  });
  return renderKnowledgeSection(entries);
}

/**
 * A wizard response ready to send: for a multi-agent podcast every draft's
 * briefs are cleaned (to the people and sources that exist) and the "Who knows
 * what" section of its production notes is written from them, so a client can
 * show how the knowledge is divided; for any other podcast the briefs are dropped.
 * `sourceIds`, when known, are the only sources a brief may refer to.
 */
export async function presentAgentDrafts(
  podcastId: string,
  podcast: Podcast,
  result: EpisodeWizardSuggestionsResponse,
  sourceIds?: string[],
): Promise<EpisodeWizardSuggestionsResponse> {
  const multiAgent = isMultiAgent(podcast);
  const suggestions = [];
  for (const suggestion of result.suggestions) {
    const episodes = [];
    for (const draft of suggestion.episodes) {
      const { agentBriefs, ...rest } = draft;
      if (!multiAgent) {
        episodes.push(rest);
        continue;
      }
      const briefs = normalizeAgentBriefs(agentBriefs, {
        hostIds: podcast.hosts.map((host) => host.id),
        hasGuest: draft.guests.length > 0,
        ...(sourceIds ? { sourceIds } : {}),
      });
      const section = await knowledgeSection(podcastId, podcast, briefs, draft.guests[0]?.name);
      const productionNotes = withKnowledgeNotes(draft.productionNotes, section);
      episodes.push({ ...rest, agentBriefs: briefs, ...(productionNotes ? { productionNotes } : {}) });
    }
    suggestions.push({ episodes });
  }
  return { suggestions };
}

/**
 * What a confirmed episode stores of its knowledge split. For a multi-agent
 * podcast: briefs for exactly the cast (a speaker without one reads every source,
 * and a source nobody was given goes to everyone), and the production notes with
 * their "Who knows what" section rewritten from them, so the two never disagree.
 * For any other podcast the briefs are ignored.
 */
export async function prepareAgentEpisode(
  podcastId: string,
  podcast: Podcast,
  input: EpisodeCreateInput,
): Promise<Pick<EpisodeCreateInput, "agentBriefs" | "productionNotes">> {
  if (!isMultiAgent(podcast)) return { productionNotes: input.productionNotes };

  const hasGuest = input.guests.length > 0;
  const cast = [...input.participantHostIds, ...(hasGuest ? [GUEST_SPEAKER] : [])];
  const briefs = normalizeAgentBriefs(
    input.agentBriefs,
    { hostIds: input.participantHostIds, hasGuest, sourceIds: input.sourceIds },
    cast,
  );
  const section = await knowledgeSection(podcastId, podcast, briefs, input.guests[0]?.name);
  return { agentBriefs: briefs, productionNotes: withKnowledgeNotes(input.productionNotes, section) };
}
