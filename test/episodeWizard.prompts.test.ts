import { describe, expect, it } from "vitest";
import { buildEpisodeDraftPrompt, episodeWizardSystemInstruction } from "../src/llm/prompts/episodeWizard.prompts";
import type { Episode } from "../src/schemas/episode.schema";
import type { Podcast } from "../src/schemas/podcast.schema";
import type { Source } from "../src/schemas/source.schema";

const podcast: Podcast = {
  id: "p", title: "Show", description: "d", structure: "s", hosts: [], ownerId: "o", createdAt: 1, updatedAt: 1,
};
const prior = [
  {
    number: 1,
    episode: {
      id: "e1", title: "Old", topics: "t", length: "medium", sourceIds: [], participantHostIds: [], guests: [],
      status: "ready", progress: null, transcript: "Penny: OLD-TRANSCRIPT", ttsChunks: null, generatedAudioSeconds: 0,
      error: null, createdAt: 1, updatedAt: 1,
    } as Episode,
  },
];

describe("episode wizard system instruction", () => {
  it("pastes the transcripts", () => {
    const text = episodeWizardSystemInstruction(podcast, "medium", prior);
    expect(text).toContain("OLD-TRANSCRIPT");
    expect(text).toContain("keep this history in mind");
  });

  it("asks for continuity notes only from a podcast that opted out of interaction context, and not for a first episode", () => {
    const optedOut = { ...podcast, useInteractionContext: false } as Podcast;
    expect(episodeWizardSystemInstruction(optedOut, "medium", prior)).toContain('"continuityNotes"');
    expect(episodeWizardSystemInstruction(optedOut, "medium", [])).not.toContain('"continuityNotes"');
    expect(episodeWizardSystemInstruction(podcast, "medium", prior)).not.toContain('"continuityNotes"');
  });

  it("asks for context as well as continuation points in the notes", () => {
    const system = episodeWizardSystemInstruction({ ...podcast, useInteractionContext: false } as Podcast, "medium", prior);
    expect(system).toContain("Context and continuity notes");
    expect(system).toContain("- Context:");
    expect(system).toContain("- Continuation:");
  });

  it("has no history section for a first episode", () => {
    expect(episodeWizardSystemInstruction(podcast, "medium", [])).not.toContain("history");
  });
});

describe("buildEpisodeDraftPrompt sources", () => {
  const source = (id: string, title: string, contents: string, createdAt: number): Source => ({
    id,
    title,
    contents,
    sourceType: "text",
    createdAt,
  });

  it("sorts sources deterministically by (createdAt, id)", () => {
    const s1 = source("a", "First", "ONE", 1);
    const s2 = source("b", "Second", "TWO", 1);
    const s3 = source("c", "Third", "THREE", 2);
    const p1 = buildEpisodeDraftPrompt([s3, s2, s1]);
    const p2 = buildEpisodeDraftPrompt([s1, s3, s2]);
    expect(p1).toBe(p2);
    expect(p1.indexOf("### First")).toBeLessThan(p1.indexOf("### Second"));
    expect(p1.indexOf("### Second")).toBeLessThan(p1.indexOf("### Third"));
  });

  it("deduplicates sources already shown in earlier episodes' history", () => {
    const shared = source("s1", "Shared Doc", "SHARED TEXT", 1);
    const fresh = source("s2", "Fresh Doc", "FRESH TEXT", 2);
    const prompt = buildEpisodeDraftPrompt([shared, fresh], undefined, new Set(["s1"]));
    expect(prompt).toContain("### Shared Doc\n(Same source as already shown in the earlier episodes' history.)");
    expect(prompt).not.toContain("SHARED TEXT");
    expect(prompt).toContain("### Fresh Doc\nFRESH TEXT");
  });
});
