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
  it("uses the Archivist continuity brief by default and never pastes raw transcripts or asks for notes", () => {
    const text = episodeWizardSystemInstruction(podcast, "medium", prior, "## Already covered\n- Ep 1 covered Rome.");
    expect(text).toContain("Continuity brief from earlier episodes");
    expect(text).toContain("Ep 1 covered Rome.");
    expect(text).toContain("keep this history in mind");
    expect(text).not.toContain("OLD-TRANSCRIPT");
    expect(text).not.toContain('"continuityNotes"');
  });

  it("has no history section by default when there is no Archivist brief", () => {
    const text = episodeWizardSystemInstruction(podcast, "medium", prior);
    expect(text).not.toContain("history");
    expect(text).not.toContain("OLD-TRANSCRIPT");
    expect(text).not.toContain('"continuityNotes"');
  });

  it("pastes transcripts and asks for continuity notes only when useInteractionContext is false with prior episodes", () => {
    const optedOut = { ...podcast, useInteractionContext: false } as Podcast;
    const withPrior = episodeWizardSystemInstruction(optedOut, "medium", prior);
    expect(withPrior).toContain("OLD-TRANSCRIPT");
    expect(withPrior).toContain('"continuityNotes"');
    expect(withPrior).toContain("Context and continuity notes");
    expect(withPrior).toContain("- Context:");
    expect(withPrior).toContain("- Continuation:");

    const firstEp = episodeWizardSystemInstruction(optedOut, "medium", []);
    expect(firstEp).not.toContain('"continuityNotes"');
    expect(firstEp).not.toContain("history");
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
});
