/**
 * A/B of the single script call (arm A) against multi-agent generation (arm B)
 * on a show made from scratch: "The Awkward Table", a Game Master (the host)
 * who puts a different player (the guest) into awkward social situations
 * invented live. No sources, so the only thing arms can differ in is how the
 * episode is written.
 *
 *   npx tsx .claude/skills/prompt-ab-test/scripts/multi-agent-ab.ts setup <ownerId>
 *   npx tsx .../multi-agent-ab.ts run <armAId> <armBId> <episodes>
 *
 * `run` is resumable. Per episode: ONE draft (through the episode wizard, as the
 * multi-agent arm, so it also writes the knowledge split) is shared by both arms
 * (A gets it without the briefs and the "Who knows what" notes section), so
 * both arms play the same guest and title; then both arms generate in parallel.
 * Mirrors orchestrator.ts's runEpisodeGeneration minus voice resolution.
 */
import { randomUUID } from "node:crypto";
import { MAX_HISTORY_EPISODES } from "../../../../src/constants/episodeHistory";
import { GENERATION_HEARTBEAT_INTERVAL_MS } from "../../../../src/constants/generationLease";
import { LENGTH_RANGES } from "../../../../src/constants/lengthRanges";
import { firestore } from "../../../../src/config/firebase";
import {
  acquireGenerationLease,
  createEpisode,
  getEpisode,
  getPriorEpisodes,
  heartbeatGenerationLease,
  patchEpisodeStateAsOwner,
  releaseGenerationLease,
} from "../../../../src/data/episode.repository";
import { createPodcast, getPodcast } from "../../../../src/data/podcast.repository";
import type { Episode, EpisodeCreateInput } from "../../../../src/schemas/episode.schema";
import type { PodcastCreateInput } from "../../../../src/schemas/podcast.schema";
import { presentAgentDrafts, prepareAgentEpisode } from "../../../../src/services/agentDrafts.service";
import { buildAgentProgressPatch, generateAgentEpisode } from "../../../../src/services/episodeGeneration/agentEpisode.service";
import { withContinuity } from "../../../../src/services/episodeGeneration/continuity";
import { ensureContinuityNotes } from "../../../../src/services/episodeGeneration/orchestrator";
import { selectCast } from "../../../../src/services/episodeGeneration/speakerSelection";
import { generateSuggestions } from "../../../../src/services/episodeWizard.service";
import { splitKnowledgeNotes } from "../../../../src/utils/agentBriefs";
import { baseTitle, generate, inSeriesOrder, isDegenerateDraft, log, ready } from "./lib";

const TITLE = "The Awkward Table";

const SHOW: PodcastCreateInput = {
  title: TITLE,
  description:
    "A tabletop role-playing game where nobody fights anything: the Game Master drops a different player into a " +
    "socially awkward situation each episode, and the player has to talk their way through it. Nothing is prepared. " +
    "There is no setting book and no published adventure: every place, character and complication is made up on the " +
    "spot by the Game Master, and the player improvises their own reactions as themselves, with no idea what is coming.",
  structure:
    "Each episode is one scenario played live, with no sources. The Game Master opens with a short welcome to the show " +
    "and the player, then drops them into the scene in a sentence or two. From there the game runs in rounds: the Game " +
    "Master describes what is happening and voices every other character in the scene, the player says or does " +
    "something, and when the outcome is uncertain the Game Master calls for an Awkward Check, rolling a twenty-sided " +
    "die out loud and saying the result. Each round raises the social stakes, never the physical ones: no combat and " +
    "no danger. The game runs for as many rounds as the episode's length needs, dozens of them for a full episode, so " +
    "the situation keeps spiraling and branching into new awkward scenes instead of resolving early. Only when the " +
    "episode's time is nearly up does the Game Master close the scene, give the player a Cringe Score out of ten with " +
    "a one-line verdict, and sign off.",
  hosts: [
    {
      name: "Marlowe Finch",
      voice: "dry, warm, mid-forties, unhurried",
      persona:
        "The Game Master. A dry-witted, cheerfully merciless storyteller in their mid-forties who loves watching " +
        "people squirm and is never cruel about it. Improvises every side character in a different voice, rewards " +
        "commitment, hates a player who plays it safe, and invents everything on the spot without ever consulting notes.",
    },
  ],
  languageCode: "en-US",
  multiAgent: false,
};

const DRAFT_PROMPT =
  "The next episode of the show. Nothing may be prepared ahead: in the topics, only say in a line that the Game Master " +
  "invents the awkward situation live and the player improvises as themselves; don't invent a setting, characters, " +
  "complications or a plot. The guest is the player: an everyday person with a distinct personality and way of " +
  "speaking, who will react in an interesting way under social pressure (not necessarily someone who plays games). " +
  "Any briefing is only about the speaker as a person, for example the player's temperament; the Game Master's " +
  "briefing must contain no scenario content at all, since the Game Master makes everything up live.";

async function setup(ownerId: string) {
  for (const [suffix, multiAgent] of [["A", false], ["B", true]] as const) {
    const title = `${TITLE} (Test ${suffix})`;
    const existing = (await firestore.collection("podcasts").where("ownerId", "==", ownerId).where("title", "==", title).get()).docs[0];
    if (existing) {
      console.log(`${suffix}: exists ${existing.id}`);
      continue;
    }
    const podcast = await createPodcast({ ...SHOW, title, multiAgent }, ownerId);
    console.log(`${suffix}: ${podcast.id}`);
  }
}

/** One shared draft for the round, written by the multi-agent arm's wizard (the one that also splits knowledge). */
async function draftFor(armBId: string) {
  const stored = (await getPodcast(armBId))!;
  const podcast = { ...stored, title: baseTitle(stored.title) };
  const prior = await getPriorEpisodes(armBId, undefined, MAX_HISTORY_EPISODES);
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const result = await Promise.race([
        withContinuity(podcast, prior, (c) =>
          generateSuggestions(podcast, [], "short", c.previousEpisodes, DRAFT_PROMPT, c.previousInteractionId),
        ),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("draft call timed out after 180s")), 180_000)),
      ]);
      const presented = await presentAgentDrafts(armBId, podcast, result, []);
      const draft = presented.suggestions[0]!.episodes[0]!;
      if (isDegenerateDraft(draft, false)) throw new Error("degenerate draft");
      log("draft", `wizard returned ${presented.suggestions.map((s) => `${s.episodes.length} ep`).join(" + ")}; ${JSON.stringify(draft)}`);
      return draft;
    } catch (err) {
      log("draft", `attempt ${attempt}/3 failed: ${err instanceof Error ? err.message.slice(0, 200) : err}`);
      if (attempt === 3) throw err;
    }
  }
  throw new Error("unreachable");
}

async function generateAgent(label: string, podcastId: string, episodeId: string): Promise<void> {
  const owner = randomUUID();
  if (!(await acquireGenerationLease(podcastId, episodeId, owner))) throw new Error(`${label}: lease held elsewhere`);
  const heartbeat = setInterval(
    () => heartbeatGenerationLease(podcastId, episodeId, owner).catch(() => {}),
    GENERATION_HEARTBEAT_INTERVAL_MS,
  );
  const patch = (f: Partial<Episode>) => patchEpisodeStateAsOwner(podcastId, episodeId, owner, f);
  try {
    const stored = (await getPodcast(podcastId))!;
    const podcast = { ...stored, title: baseTitle(stored.title) };
    const episode = (await getEpisode(podcastId, episodeId))!;
    const cast = selectCast(podcast.hosts.filter((h) => episode.participantHostIds.includes(h.id)), episode.guests);
    const wordTarget = LENGTH_RANGES[episode.length];
    const t0 = Date.now();
    // Continuity notes for an episode that has none yet (the draft writes them, as the orchestrator relies on).
    const withNotes = await ensureContinuityNotes(podcastId, podcast, episode, [], wordTarget, patch);
    log(label, `start (multi-agent, stateless; ${withNotes.continuityNotes ? `${withNotes.continuityNotes.length} chars of continuity notes` : "no continuity notes"})`);
    const result = await generateAgentEpisode({
      podcast, episode: withNotes, cast, sources: [], wordTarget,
      // A run that was stopped carries on from its checkpoint, as the orchestrator does.
      resume: episode.agentRun ?? null,
      checkpoint: async (run, words) => {
        if (run.turns.length % 6 === 0) log(label, `${run.turns.length} turns, ${words} words`);
        await patch(buildAgentProgressPatch(run, words, wordTarget));
      },
    });
    await patch({
      ...ready({ transcript: result.transcript, wordCount: result.wordCount, interactionId: null }),
      agentRun: null,
      audioComplete: false,
      audioDurationSeconds: null,
    });
    log(label, `done: ${result.wordCount} words (target ${wordTarget.min}-${wordTarget.max}) in ${Math.round((Date.now() - t0) / 1000)}s`);
  } catch (err) {
    await patch({ status: "failed", error: err instanceof Error ? err.message : String(err) }).catch(() => {});
    throw err;
  } finally {
    clearInterval(heartbeat);
    await releaseGenerationLease(podcastId, episodeId, owner).catch(() => {});
  }
}

async function run(armAId: string, armBId: string, count: number) {
  const a = (await getPodcast(armAId))!;
  const b = (await getPodcast(armBId))!;
  for (let n = 1; n <= count; n++) {
    const existingA = (await inSeriesOrder(armAId))[n - 1];
    const existingB = (await inSeriesOrder(armBId))[n - 1];
    let epA = existingA;
    let epB = existingB;
    if (!epA && !epB) {
      const draft = await draftFor(armBId);
      const shared = splitKnowledgeNotes(draft.productionNotes).shared;
      const base = {
        title: draft.title,
        topics: draft.topics,
        length: "short" as const,
        sourceIds: [],
        guests: draft.guests,
      };
      const inputA: EpisodeCreateInput = { ...base, participantHostIds: [a.hosts[0]!.id], ...(shared ? { productionNotes: shared } : {}) };
      const inputB: EpisodeCreateInput = {
        ...base,
        participantHostIds: [b.hosts[0]!.id],
        ...(draft.productionNotes ? { productionNotes: draft.productionNotes } : {}),
        agentBriefs: draft.agentBriefs,
        ...(draft.continuityNotes ? { continuityNotes: draft.continuityNotes } : {}),
      };
      epA = await createEpisode(armAId, inputA);
      epB = await createEpisode(armBId, { ...inputB, ...(await prepareAgentEpisode(armBId, b, inputB)) });
      log("setup", `episode ${n} created: ${draft.title}`);
    }
    if (!epA || !epB) throw new Error(`episode ${n}: only one arm has it`);
    const jobs: Promise<unknown>[] = [];
    if (!epA.transcript) jobs.push(generate(`A${n}`, armAId, epA.id));
    if (!epB.transcript) jobs.push(generateAgent(`B${n}`, armBId, epB.id));
    const results = await Promise.allSettled(jobs);
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed.length) throw new Error(`episode ${n} failed: ${failed.map((r) => r.reason?.message ?? r.reason).join("; ")}`);
  }
  log("all", "complete");
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "setup" && args[0]) return setup(args[0]);
  if (cmd === "run" && args.length === 3) return run(args[0]!, args[1]!, Number(args[2]));
  throw new Error("usage: multi-agent-ab.ts setup <ownerId> | run <armAId> <armBId> <episodes>");
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
