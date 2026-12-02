import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import {
  createEpisode,
  deleteEpisode,
  getEpisode,
  getPriorEpisodes,
  listEpisodes,
  patchEpisodeState,
  updateEpisode,
} from "../data/episode.repository";
import { MAX_HISTORY_EPISODES } from "../constants/episodeHistory";
import { getSource } from "../data/source.repository";
import { isMultiAgent } from "../utils/multiAgent";
import { requireUserId } from "../middleware/requireAuth";
import { type Episode, episodeCreateRequestSchema, episodeUpdateSchema } from "../schemas/episode.schema";
import {
  type EpisodeWizardSuggestionsResponse,
  episodeWizardOptionsRequestSchema,
  episodeWizardReviseRequestSchema,
} from "../schemas/wizard.schema";
import { ensureGenerationRunning, runEpisodeGeneration } from "../services/episodeGeneration/orchestrator";
import { withContinuity } from "../services/episodeGeneration/continuity";
import * as episodeWizardService from "../services/episodeWizard.service";
import { prepareHostsForUpdate, withVoicePrompt } from "../utils/voicePrompt";
import { requireOwnedPodcast } from "../services/podcastAccess";
import { HttpError } from "../utils/HttpError";
import { requireParam } from "../utils/params";
import { presentEpisode, publicOrigin } from "../utils/voicePreview";
import { decideVoice } from "../utils/voiceDecision";
import { createVoicePicker, deletePeopleVoices } from "../services/voiceSelection.service";
import { prepareAgentEpisode, presentAgentDrafts } from "../services/agentDrafts.service";
import { splitKnowledgeNotes, withKnowledgeNotes } from "../utils/agentBriefs";

// The wizard's own output has no voicePrompt (the model never writes it); the
// server adds it so the client can hand it to POST /voices/design.
function withGuestVoicePrompts(result: EpisodeWizardSuggestionsResponse) {
  return {
    suggestions: result.suggestions.map((suggestion) => ({
      episodes: suggestion.episodes.map((episode) => ({
        ...episode,
        guests: episode.guests.map(withVoicePrompt),
      })),
    })),
  };
}

export async function wizardOptions(req: Request, res: Response) {
  const podcastId = requireParam(req.params, "podcastId");
  const podcast = await requireOwnedPodcast(podcastId, requireUserId(req));
  const input = episodeWizardOptionsRequestSchema.parse(req.body);

  const sources = (
    await Promise.all(input.sourceIds.map((sourceId) => getSource(podcastId, sourceId)))
  ).filter((s): s is NonNullable<typeof s> => s !== null);

  const priorEpisodes = await getPriorEpisodes(podcastId, undefined, MAX_HISTORY_EPISODES);
  const result = await withContinuity(podcast, priorEpisodes, ({ previousEpisodes, previousInteractionId }) =>
    episodeWizardService.generateSuggestions(
      podcast,
      sources,
      input.length,
      previousEpisodes,
      input.prompt,
      previousInteractionId,
    ),
  );
  // Voice-design session for this wizard run — see voiceDesign.service.ts.
  res.json({
    sessionId: randomUUID(),
    ...(podcast.languageCode ? { languageCode: podcast.languageCode } : {}),
    ...withGuestVoicePrompts(await presentAgentDrafts(podcastId, podcast, result, input.sourceIds)),
  });
}

export async function wizardRevise(req: Request, res: Response) {
  const podcastId = requireParam(req.params, "podcastId");
  const podcast = await requireOwnedPodcast(podcastId, requireUserId(req));
  const input = episodeWizardReviseRequestSchema.parse(req.body);
  // The sources the briefs of a multi-agent podcast refer to (ids and titles are what the revision needs).
  const sources = isMultiAgent(podcast)
    ? (await Promise.all((input.sourceIds ?? []).map((sourceId) => getSource(podcastId, sourceId)))).filter(
        (s): s is NonNullable<typeof s> => s !== null,
      )
    : [];
  const priorEpisodes = await getPriorEpisodes(podcastId, undefined, MAX_HISTORY_EPISODES);
  const result = await withContinuity(podcast, priorEpisodes, ({ previousEpisodes, previousInteractionId }) =>
    episodeWizardService.reviseSuggestions(
      podcast,
      input.suggestions,
      input.length,
      previousEpisodes,
      input.targetSuggestionIndex,
      input.targetEpisodeIndex,
      input.instruction,
      previousInteractionId,
      sources,
    ),
  );
  res.json({
    sessionId: input.sessionId ?? randomUUID(),
    ...(podcast.languageCode ? { languageCode: podcast.languageCode } : {}),
    ...withGuestVoicePrompts(await presentAgentDrafts(podcastId, podcast, result, input.sourceIds)),
  });
}

export async function create(req: Request, res: Response) {
  const podcastId = requireParam(req.params, "podcastId");
  const ownerId = requireUserId(req);
  const podcast = await requireOwnedPodcast(podcastId, ownerId);
  const input = episodeCreateRequestSchema.parse(req.body);
  const picker = await createVoicePicker(ownerId, input.sessionId);

  const episodes: Episode[] = [];
  const decisions = [];
  for (const episodeInput of input.episodes) {
    const prepared = episodeInput.guests.map(withVoicePrompt);
    // A picked voice (validated against this wizard session) starts the guest
    // with it; anything else is designed at generation as before.
    const guestDecisions = prepared.map((guest) => decideVoice(undefined, guest, picker.pick(guest.resolvedVoiceId)));
    const guests = prepared.map((guest, i) => ({
      ...guest,
      ...(guestDecisions[i]?.voicePrompt ? { voicePrompt: guestDecisions[i].voicePrompt } : {}),
    }));
    decisions.push(...guestDecisions);
    episodes.push(
      await createEpisode(
        podcastId,
        { ...episodeInput, guests, ...(await prepareAgentEpisode(podcastId, podcast, episodeInput)) },
        guestDecisions.map((d) => d.fields),
        // Each later part starts after the one before it — see below.
        episodes.at(-1)?.id,
      ),
    );
  }

  // Every episode is created and returned immediately, but only the first
  // starts generating now. Each part starts the next when it finishes (part 2
  // continues from part 1's transcript, which only exists once part 1 is
  // done) — see orchestrator.ts's startDependents. The caller doesn't do
  // anything differently for a split vs. a single episode.
  const [first] = episodes;
  void runEpisodeGeneration(podcastId, first!.id).catch((err: unknown) => {
    console.error(`Episode generation failed for ${podcastId}/${first!.id}:`, err);
  });

  res.status(202).json({ episodes: episodes.map((episode) => presentEpisode(publicOrigin(req), episode)) });
  void picker.finish(decisions);
}

export async function list(req: Request, res: Response) {
  const podcastId = requireParam(req.params, "podcastId");
  await requireOwnedPodcast(podcastId, requireUserId(req));
  const origin = publicOrigin(req);
  res.json((await listEpisodes(podcastId)).map((episode) => presentEpisode(origin, episode)));
}

export async function get(req: Request, res: Response) {
  const podcastId = requireParam(req.params, "podcastId");
  await requireOwnedPodcast(podcastId, requireUserId(req));
  const episode = await getEpisode(podcastId, requireParam(req.params, "episodeId"));
  if (!episode) throw HttpError.notFound("Episode not found");
  res.json(presentEpisode(publicOrigin(req), episode));
}

export async function status(req: Request, res: Response) {
  const podcastId = requireParam(req.params, "podcastId");
  await requireOwnedPodcast(podcastId, requireUserId(req));
  const episode = await getEpisode(podcastId, requireParam(req.params, "episodeId"));
  if (!episode) throw HttpError.notFound("Episode not found");
  // Clients poll this while an episode generates, which makes it the natural
  // place to notice a generation that stalled and resume it.
  void ensureGenerationRunning(podcastId, episode);
  res.json({
    status: episode.status,
    progress: episode.progress,
    error: episode.error,
    // Undefined for an episode created before this field existed (no
    // backfill) — coalesce so polling clients always get a usable number.
    generatedAudioSeconds: episode.generatedAudioSeconds ?? 0,
    audioComplete: episode.audioComplete ?? false,
    audioDurationSeconds: episode.audioDurationSeconds ?? null,
  });
}

export async function update(req: Request, res: Response) {
  const podcastId = requireParam(req.params, "podcastId");
  const episodeId = requireParam(req.params, "episodeId");
  const ownerId = requireUserId(req);
  await requireOwnedPodcast(podcastId, ownerId);
  const input = episodeUpdateSchema.parse(req.body);

  // A multi-agent episode's production notes end with the "Who knows what" section written
  // from its briefs: editing the notes keeps it (the client edits what everyone is told).
  if (input.productionNotes !== undefined) {
    const current = await getEpisode(podcastId, episodeId);
    if (current?.agentBriefs?.length) {
      const { knowledge } = splitKnowledgeNotes(current.productionNotes);
      input.productionNotes = withKnowledgeNotes(input.productionNotes ?? undefined, knowledge) ?? null;
    }
  }

  if (!input.guests) {
    const episode = await updateEpisode(podcastId, episodeId, input);
    if (!episode) throw HttpError.notFound("Episode not found");
    res.json(presentEpisode(publicOrigin(req), episode));
    return;
  }

  const existing = await getEpisode(podcastId, episodeId);
  if (!existing) throw HttpError.notFound("Episode not found");
  if (input.guests.length !== existing.guests.length) {
    throw HttpError.badRequest("An episode's cast size can't change: send as many guests as it has.");
  }

  // Voice picks in an edit come from the episode's own design session (the
  // session id is the episode id). Cleanup only runs when guests are sent.
  const prepared = prepareHostsForUpdate(existing.guests, input.guests);
  const picker = await createVoicePicker(ownerId, episodeId);
  const currentById = new Map(existing.guests.map((guest) => [guest.id, guest]));
  const decisions = prepared.map((guest) =>
    decideVoice(guest.id ? currentById.get(guest.id) : undefined, guest, picker.pick(guest.resolvedVoiceId)),
  );
  const guests = prepared.map((guest, i) => ({
    ...guest,
    ...(decisions[i]?.voicePrompt ? { voicePrompt: decisions[i].voicePrompt } : {}),
  }));

  const episode = await updateEpisode(podcastId, episodeId, { ...input, guests }, decisions.map((d) => d.fields));
  if (!episode) throw HttpError.notFound("Episode not found");
  res.json(presentEpisode(publicOrigin(req), episode));
  void picker.finish(decisions);
}

export async function remove(req: Request, res: Response) {
  const podcastId = requireParam(req.params, "podcastId");
  await requireOwnedPodcast(podcastId, requireUserId(req));
  const episodeId = requireParam(req.params, "episodeId");
  const episode = await getEpisode(podcastId, episodeId);
  const deleted = await deleteEpisode(podcastId, episodeId);
  if (!deleted) throw HttpError.notFound("Episode not found");
  res.status(204).send();
  if (episode) void deletePeopleVoices(episode.guests, "guest");
}

export async function regenerate(req: Request, res: Response) {
  const podcastId = requireParam(req.params, "podcastId");
  await requireOwnedPodcast(podcastId, requireUserId(req));
  const episodeId = requireParam(req.params, "episodeId");
  const episode = await getEpisode(podcastId, episodeId);
  if (!episode) throw HttpError.notFound("Episode not found");

  // Regenerating a "ready" episode is deliberately allowed — a fresh
  // script/transcript (and, downstream, fresh audio) even when the last
  // attempt fully succeeded, e.g. after a chunking/prompt change, or
  // because the user just wants a different take. orchestrator.ts's
  // runEpisodeGeneration resets the episode's transcript/chunks/cached
  // audio back to a clean slate as its first step, so this is safe to
  // fire regardless of the episode's current status.
  // A multi-agent run that finds its checkpoint continues from it (it assumes it
  // replaces a lost run), so a regenerate has to clear it to start from scratch.
  if (episode.agentRun) await patchEpisodeState(podcastId, episodeId, { agentRun: null });
  void runEpisodeGeneration(podcastId, episodeId).catch((err: unknown) => {
    console.error(`Episode regeneration failed for ${podcastId}/${episodeId}:`, err);
  });

  res.status(202).json({ status: "generating" });
}
