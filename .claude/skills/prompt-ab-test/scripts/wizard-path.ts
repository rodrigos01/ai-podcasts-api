/**
 * Reproduces the episode wizard's draft path (the controller's wizardOptions) for a real podcast WITHOUT saving
 * anything, and logs what the draft call is given: whether it ran the Archivist, brief/transcript counts,
 * whether it is asked for notes, and whether the response carries any. Makes real billed calls.
 *
 *   npx tsx .claude/skills/prompt-ab-test/scripts/wizard-path.ts <podcastId>
 */
import { firestore } from "../../../../src/config/firebase";
import { getPriorEpisodes } from "../../../../src/data/episode.repository";
import { getSource } from "../../../../src/data/source.repository";
import { MAX_ARCHIVIST_HISTORY_EPISODES, MAX_HISTORY_EPISODES } from "../../../../src/constants/episodeHistory";
import { writeWizardDraftArchivistBrief } from "../../../../src/services/episodeGeneration/archivist.service";
import { usesArchivist } from "../../../../src/utils/interactionContext";
import { generateSuggestions } from "../../../../src/services/episodeWizard.service";
import { episodeWizardSystemInstruction } from "../../../../src/llm/prompts/episodeWizard.prompts";
import { inSeriesOrder } from "./lib";
import type { Podcast } from "../../../../src/schemas/podcast.schema";

async function main() {
  const id = process.argv[2];
  if (!id) throw new Error("usage: wizard-path.ts <podcastId>");
  const podcast = (await firestore.collection("podcasts").doc(id).get()).data() as Podcast;
  const last = (await inSeriesOrder(id)).at(-1)!;
  const sources = (await Promise.all(last.sourceIds.map((s) => getSource(id, s)))).filter((s) => s !== null);
  const isArchivist = usesArchivist(podcast);
  const prior = await getPriorEpisodes(id, undefined, isArchivist ? MAX_ARCHIVIST_HISTORY_EPISODES : MAX_HISTORY_EPISODES);
  console.log(`podcast "${podcast.title}" | useInteractionContext=${podcast.useInteractionContext} -> archivist mode: ${isArchivist} | prior episodes: ${prior.length}`);
  const archivistBrief =
    isArchivist && prior.length > 0
      ? await writeWizardDraftArchivistBrief(podcast, sources, "medium", prior)
      : undefined;
  const draftPrior = isArchivist ? [] : prior;
  const sys = episodeWizardSystemInstruction(podcast, "medium", draftPrior, archivistBrief);
  console.log(
    `  draft call: archivistBrief=${archivistBrief ? `${archivistBrief.length} chars` : "none"} | transcripts in its system instruction: ${draftPrior.length} (${/with their full transcripts/.test(sys) ? "full transcript block present" : "no transcript block"}) | asks for notes: ${/"continuityNotes"/.test(sys)}`,
  );
  const result = await generateSuggestions(podcast, sources, "medium", draftPrior, undefined, archivistBrief);
  for (const [i, s] of result.suggestions.entries())
    for (const [j, e] of s.episodes.entries())
      console.log(`  suggestion ${i}.${j}: continuityNotes in the response: ${e.continuityNotes ? e.continuityNotes.length + " chars" : "none"}`);
}
main().then(() => process.exit(0), (e) => { console.error(String(e).slice(0, 300)); process.exit(1); });
