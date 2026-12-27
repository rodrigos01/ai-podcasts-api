/**
 * Shared helpers for the prompt/model A/B harness (see ../SKILL.md). Run from
 * the repo root with `npx tsx .claude/skills/prompt-ab-test/scripts/<script>.ts`;
 * the env vars the skill lists must be set (config/env.ts exits without them).
 *
 * `generate` mirrors orchestrator.ts's runEpisodeGeneration, minus voice
 * resolution (billed Voice Design calls that leave orphaned voices behind) and
 * minus the dependents chain (the harness sequences episodes itself). If the
 * experiment changes what the orchestrator passes to generateEpisodeScript,
 * change `generate` below the same way — or, better, move that logic into
 * one function in src/ that both call.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { FieldValue } from "firebase-admin/firestore";
import { MAX_ARCHIVIST_HISTORY_EPISODES, MAX_HISTORY_EPISODES } from "../../../../src/constants/episodeHistory";
import { GENERATION_HEARTBEAT_INTERVAL_MS } from "../../../../src/constants/generationLease";
import { LENGTH_RANGES } from "../../../../src/constants/lengthRanges";
import {
  acquireGenerationLease,
  getEpisode,
  getPriorEpisodes,
  heartbeatGenerationLease,
  listEpisodes,
  patchEpisodeStateAsOwner,
  releaseGenerationLease,
} from "../../../../src/data/episode.repository";
import { firestore } from "../../../../src/config/firebase";
import { getPodcast } from "../../../../src/data/podcast.repository";
import { getSource } from "../../../../src/data/source.repository";
import type { Episode } from "../../../../src/schemas/episode.schema";
import { NO_VOICE } from "../../../../src/utils/voiceDecision";
import { chunkTranscript } from "../../../../src/services/episodeGeneration/chunker";
import { generateEpisodeScript, type EpisodeScript } from "../../../../src/services/episodeGeneration/scriptGeneration.service";
import { generateSuggestions } from "../../../../src/services/episodeWizard.service";
import {
  writeArchivistBrief,
  writeWizardDraftArchivistBrief,
} from "../../../../src/services/episodeGeneration/archivist.service";
import { usesArchivist } from "../../../../src/utils/interactionContext";
import { selectCast } from "../../../../src/services/episodeGeneration/speakerSelection";

export const log = (label: string, msg: string) => console.log(`[${new Date().toISOString()}] ${label}: ${msg}`);

/** An arm's episodes in series order (createdAt, then id), the order history is built in. */
export async function inSeriesOrder(podcastId: string): Promise<Episode[]> {
  return (await listEpisodes(podcastId)).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

/** "Armchair Travel Diaries (Test D)" -> "Armchair Travel Diaries". */
export const baseTitle = (title: string) => title.replace(/\s*\(Test \w+\)\s*$/, "");

/** "Armchair Travel Diaries (Test D)" -> "D", for log lines. */
export async function armLabel(podcastId: string): Promise<string> {
  return (await getPodcast(podcastId))?.title.match(/\(Test (\w+)\)/)?.[1] ?? podcastId.slice(0, 6);
}

/** The fields a finished script writes, as orchestrator.ts does. */
export const ready = (script: EpisodeScript): Partial<Episode> => ({
  transcript: script.transcript,
  ttsChunks: chunkTranscript(script.transcript),
  status: "ready",
  progress: { stage: "done", currentWordCount: script.wordCount },
  error: null,
});

/** Writes `fields` to an episode nothing else is generating (takes and releases its lease). */
export async function writeEpisode(podcastId: string, episodeId: string, fields: Partial<Episode>): Promise<void> {
  const owner = randomUUID();
  if (!(await acquireGenerationLease(podcastId, episodeId, owner))) throw new Error("lease held elsewhere");
  try {
    await patchEpisodeStateAsOwner(podcastId, episodeId, owner, fields);
  } finally {
    await releaseGenerationLease(podcastId, episodeId, owner);
  }
}

/**
 * Generates one episode's script and saves it. Holds the generation lease the
 * whole time so a deployed server whose status poll finds a "generating"
 * episode with no lease doesn't start a second run. Marks the episode failed
 * (and rethrows) if the script call fails.
 */
export async function generate(label: string, podcastId: string, episodeId: string): Promise<EpisodeScript> {
  const owner = randomUUID();
  if (!(await acquireGenerationLease(podcastId, episodeId, owner))) throw new Error(`${label}: lease held elsewhere`);
  const heartbeat = setInterval(
    () => heartbeatGenerationLease(podcastId, episodeId, owner).catch(() => {}),
    GENERATION_HEARTBEAT_INTERVAL_MS,
  );
  const patch = (f: Partial<Episode>) => patchEpisodeStateAsOwner(podcastId, episodeId, owner, f);
  try {
    const stored = (await getPodcast(podcastId))!;
    // Arms are told apart by a "(Test X)" suffix on the title, but the system instruction
    // names the show: generate under the base title so every arm sees the same prompt.
    const podcast = { ...stored, title: baseTitle(stored.title) };
    const episode = (await getEpisode(podcastId, episodeId))!;
    const cast = selectCast(podcast.hosts.filter((h) => episode.participantHostIds.includes(h.id)), episode.guests);
    const sources = (await Promise.all(episode.sourceIds.map((id) => getSource(podcastId, id)))).filter((s) => s !== null);
    const wordTarget = LENGTH_RANGES[episode.length];
    const t0 = Date.now();
    let script: EpisodeScript;
    if (usesArchivist(podcast)) {
      const prior = await getPriorEpisodes(
        podcast.id,
        { id: episode.id, createdAt: episode.createdAt },
        MAX_ARCHIVIST_HISTORY_EPISODES,
      );
      const tBrief = Date.now();
      const archivistBrief = await writeArchivistBrief(podcast, episode, sources, prior);
      const briefWords = archivistBrief ? archivistBrief.split(/\s+/).length : 0;
      log(
        label,
        `archivist brief: ${archivistBrief ? `${archivistBrief.length} chars (${briefWords} words)` : "none"} from ${prior.length} prior eps in ${Math.round((Date.now() - tBrief) / 1000)}s`,
      );
      if (process.env.ARCHIVIST_BRIEF_DIR) {
        mkdirSync(process.env.ARCHIVIST_BRIEF_DIR, { recursive: true });
        writeFileSync(`${process.env.ARCHIVIST_BRIEF_DIR}/${label}.md`, `${archivistBrief ?? "NONE"}\n`);
      }
      log(label, `start (clean writer with ${archivistBrief ? `${briefWords}-word archivist brief` : "no brief"})`);
      script = await generateEpisodeScript(cast, { podcast, episode, sources, archivistBrief }, wordTarget);
    } else {
      log(label, `start (${episode.continuityNotes ? `${episode.continuityNotes.length} chars of continuity notes` : "no continuity notes"})`);
      script = await generateEpisodeScript(cast, { podcast, episode, sources }, wordTarget);
    }
    await patch(ready(script));
    log(label, `done: ${script.wordCount} words (target ${wordTarget.min}-${wordTarget.max}) in ${Math.round((Date.now() - t0) / 1000)}s`);
    return script;
  } catch (err) {
    await patch({ status: "failed", error: err instanceof Error ? err.message : String(err) }).catch(() => {});
    throw err;
  } finally {
    clearInterval(heartbeat);
    await releaseGenerationLease(podcastId, episodeId, owner).catch(() => {});
  }
}

/**
 * Some models occasionally return a draft that passes the schema but is unusable: placeholders ("..."), its own
 * reasoning leaked into a field ("wait", "let's fix", "let me check"), or an arm on continuity notes with earlier
 * episodes coming back with no notes.
 */
export function isDegenerateDraft(
  d: { title: string; topics: string; productionNotes?: string; continuityNotes?: string },
  needsNotes: boolean,
): boolean {
  const leaks = /\b(wait\b|let'?s fix|let me (make sure|check|fix))/i;
  return (
    d.topics.trim().length < 40 ||
    d.title.length > 200 ||
    leaks.test(d.title) ||
    leaks.test(d.topics) ||
    (d.productionNotes !== undefined && leaks.test(d.productionNotes)) ||
    (needsNotes && (d.continuityNotes === undefined || d.continuityNotes.trim().length < 40)) ||
    (d.continuityNotes !== undefined && (d.continuityNotes.trim().length < 40 || leaks.test(d.continuityNotes)))
  );
}

/**
 * Re-drafts episode `index` (0-based) of each arm the way the app does, through the
 * episode wizard's draft call, and writes the draft's title, topics, production
 * notes and guest onto the arm's episode (sources, length and host stay as they
 * are: they are inputs to the request). `prompt` is the user's own instruction for
 * the draft call (the original episode's production notes in the history test), if any.
 * Arms whose history is identical (same earlier transcripts) get one shared draft;
 * the others draft separately. Only the first suggestion's first episode is used,
 * and the shape the wizard chose is logged.
 */
export async function redraftEpisode(armIds: string[], index: number, prompt: string | undefined): Promise<void> {
  const groups = new Map<string, { armId: string; label: string }[]>();
  for (const armId of armIds) {
    const episode = (await inSeriesOrder(armId))[index]!;
    if (episode.transcript) continue; // already generated: leave its draft alone
    const stored = (await getPodcast(armId))!;
    const window = usesArchivist(stored) ? MAX_ARCHIVIST_HISTORY_EPISODES : MAX_HISTORY_EPISODES;
    const prior = await getPriorEpisodes(armId, { id: episode.id, createdAt: episode.createdAt }, window);
    // Arms with different extra instructions must draft separately: the drafter reads them.
    const extra = stored.extraInstructions ?? "";
    const mode = usesArchivist(stored) ? "archivist" : "notes";
    const key = createHash("sha1").update(mode + extra + (process.env.UNIQUE_DRAFTS ? armId : "") + prior.map((p) => p.episode.transcript).join("\n---\n")).digest("hex");
    groups.set(key, [...(groups.get(key) ?? []), { armId, label: await armLabel(armId) }]);
  }
  for (const members of groups.values()) {
    const lead = members[0]!;
    const stored = (await getPodcast(lead.armId))!;
    const podcast = { ...stored, title: baseTitle(stored.title) };
    const episode = (await inSeriesOrder(lead.armId))[index]!;
    const sources = (await Promise.all(episode.sourceIds.map((id) => getSource(lead.armId, id)))).filter((s) => s !== null);
    const isArchivist = usesArchivist(podcast);
    const previousEpisodes = await getPriorEpisodes(
      lead.armId,
      { id: episode.id, createdAt: episode.createdAt },
      isArchivist ? MAX_ARCHIVIST_HISTORY_EPISODES : MAX_HISTORY_EPISODES,
    );
    const archivistBrief =
      isArchivist && previousEpisodes.length > 0
        ? await writeWizardDraftArchivistBrief(podcast, sources, episode.length, previousEpisodes, prompt)
        : undefined;
    // Retry drafts that fail schema validation, time out, or come back degenerate.
    let result: Awaited<ReturnType<typeof generateSuggestions>> | undefined;
    for (let attempt = 1; attempt <= 3 && !result; attempt++) {
      try {
        const candidate = await Promise.race([
          generateSuggestions(
            podcast,
            sources,
            episode.length,
            isArchivist ? [] : previousEpisodes,
            prompt,
            archivistBrief,
          ),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("draft call timed out after 180s")), 180_000)),
        ]);
        const d = candidate.suggestions[0]!.episodes[0]!;
        const bad = isDegenerateDraft(d, !isArchivist && previousEpisodes.length > 0);
        if (bad) throw new Error(`degenerate draft (title ${d.title.length} chars, topics ${d.topics.length}, notes ${d.continuityNotes?.length ?? "none"})`);
        result = candidate;
      } catch (err) {
        log(members.map((m) => `${m.label}${index + 1}`).join("+"), `draft attempt ${attempt}/3 failed: ${err instanceof Error ? err.message.slice(0, 200).replace(/\s+/g, " ") : err}`);
        if (attempt === 3) throw err;
      }
    }
    if (!result) throw new Error("draft failed");
    const draft = result.suggestions[0]!.episodes[0]!;
    const shape = result.suggestions.map((s) => `${s.episodes.length} ep`).join(" + ");
    log(
      members.map((m) => `${m.label}${index + 1}`).join("+"),
      `draft (${previousEpisodes.length} prior; wizard returned ${shape}) ${JSON.stringify({ title: draft.title, topics: draft.topics, productionNotes: draft.productionNotes, continuityNotes: draft.continuityNotes, guest: draft.guests[0] })}`,
    );
    for (const member of members) {
      const target = (await inSeriesOrder(member.armId))[index]!;
      await firestore
        .collection("podcasts")
        .doc(member.armId)
        .collection("episodes")
        .doc(target.id)
        .update({
          title: draft.title,
          topics: draft.topics,
          productionNotes: draft.productionNotes ?? FieldValue.delete(),
          continuityNotes: draft.continuityNotes ?? FieldValue.delete(),
          guests: draft.guests.map((g) => ({ ...g, id: randomUUID(), ...NO_VOICE })),
          updatedAt: Date.now(),
        });
    }
  }
}
