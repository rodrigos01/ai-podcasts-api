import { describe, expect, it } from "vitest";
import {
  buildArchivistBriefBlock,
  buildArchivistPrompt,
  buildArchivistSystemInstruction,
  buildWizardArchivistBriefBlock,
  buildWizardDraftArchivistPrompt,
  buildWizardReviseArchivistPrompt,
} from "../src/llm/prompts/archivist.prompts";
import type { Episode } from "../src/schemas/episode.schema";
import type { Podcast } from "../src/schemas/podcast.schema";
import type { Source } from "../src/schemas/source.schema";
import type { EpisodeSuggestion } from "../src/schemas/wizard.schema";

const host = {
  id: "h1",
  name: "Penny Hart",
  voice: "warm",
  persona: "Dry British host.",
  resolvedVoiceId: null,
  resolvedVoiceOrigin: null,
  resolvedVoiceHash: null,
};

const podcast: Podcast = {
  id: "p1",
  title: "Armchair Travel Diaries",
  description: "Reading travel journals with locals.",
  structure: "Read entries line by line.",
  extraInstructions: "Keep guests grounded as everyday locals.",
  languageCode: "en-US",
  hosts: [host],
  ownerId: "o1",
  createdAt: 1,
  updatedAt: 1,
};

const makeSource = (id: string, title: string, contents: string, createdAt: number): Source => ({
  id,
  title,
  contents,
  sourceType: "text",
  createdAt,
});

const makeEpisode = (id: string, title: string, transcript: string, sourceIds: string[], createdAt: number): Episode => ({
  id,
  title,
  topics: `Topics for ${title}`,
  length: "medium",
  sourceIds,
  participantHostIds: ["h1"],
  guests: [],
  status: "ready",
  progress: null,
  transcript,
  ttsChunks: null,
  generatedAudioSeconds: 0,
  error: null,
  createdAt,
  updatedAt: createdAt,
});

describe("archivist prompts", () => {
  it("builds a show-level, episode-invariant system instruction including extraInstructions and languageCode", () => {
    const s1 = buildArchivistSystemInstruction(podcast);
    const s2 = buildArchivistSystemInstruction({ ...podcast });
    expect(s1).toBe(s2);
    expect(s1).toContain("Armchair Travel Diaries");
    expect(s1).toContain("Keep guests grounded as everyday locals.");
    expect(s1).toContain("language code en-US");
    expect(s1).toContain("400–800 words");
    expect(s1).toContain("downstream producer or script writer");
    expect(s1).toContain("Show formula & recurring rituals");
    expect(s1).toContain("Already covered");
  });

  it("places the append-only archive prefix before upcoming episode details and keeps it byte-identical when appended", () => {
    const src1 = makeSource("s1", "Paris - 2021", "DAY 1 TO DAY 7 PARIS TEXT", 10);
    const src2 = makeSource("s2", "Switzerland", "SWISS TEXT", 20);
    const ep1 = makeEpisode("e1", "Paris Part 1", "Penny: Paris one line.", ["s1"], 100);
    const ep2 = makeEpisode("e2", "Paris Part 2", "Penny: Paris two line.", ["s1"], 200);
    const ep3 = makeEpisode("e3", "Switzerland", "Penny: Swiss line.", ["s2"], 300);

    const priorSources = new Map([
      ["e1", [src1]],
      ["e2", [src1]],
    ]);

    const p1 = buildArchivistPrompt(podcast, [{ number: 1, episode: ep1 }], priorSources, ep2, [src1]);
    const p2 = buildArchivistPrompt(
      podcast,
      [
        { number: 1, episode: ep1 },
        { number: 2, episode: ep2 },
      ],
      priorSources,
      ep3,
      [src2],
    );

    const prefix1 = p1.slice(0, p1.indexOf("\n\n---\n\n"));
    const prefix2 = p2.slice(0, p2.indexOf("\n\n---\n\n"));
    expect(prefix2.startsWith(prefix1)).toBe(true);
    expect(p1.indexOf("Archive of earlier episodes")).toBe(0);
    expect(p1.indexOf("Paris one line.")).toBeLessThan(p1.indexOf("Upcoming episode"));
    expect(p2).toContain("Episode 3\nTitle: Switzerland");
  });

  it("shares a byte-identical archive prefix across wizard draft, wizard revise, and script Archivist prompts", () => {
    const src1 = makeSource("s1", "Paris - 2021", "FULL PARIS TEXT", 10);
    const src2 = makeSource("s2", "Addendum", "ADDENDUM TEXT", 20);
    const ep1 = makeEpisode("e1", "Paris Part 1", "Penny: part 1", ["s1"], 100);
    const ep2 = makeEpisode("e2", "Paris Part 2", "Penny: part 2", ["s1"], 200);
    const prior = [{ number: 1, episode: ep1 }];
    const priorSources = new Map([["e1", [src1]]]);
    const suggestions: EpisodeSuggestion[] = [
      {
        episodes: [
          {
            title: "Paris Part 2",
            topics: "Days 4 to 7 in Paris",
            guests: [],
            predictedChanges: ["a", "b", "c"],
          },
        ],
      },
    ];

    const draftPrompt = buildWizardDraftArchivistPrompt(
      podcast,
      prior,
      priorSources,
      "medium",
      [src1, src2],
      "Cover the Louvre.",
    );
    const revisePrompt = buildWizardReviseArchivistPrompt(
      podcast,
      prior,
      priorSources,
      "medium",
      suggestions,
      0,
      0,
      "Keep it punchier.",
    );
    const scriptPrompt = buildArchivistPrompt(podcast, prior, priorSources, ep2, [src1, src2]);

    const boundary = "\n\n---\n\n";
    const draftPrefix = draftPrompt.slice(0, draftPrompt.indexOf(boundary));
    const revisePrefix = revisePrompt.slice(0, revisePrompt.indexOf(boundary));
    const scriptPrefix = scriptPrompt.slice(0, scriptPrompt.indexOf(boundary));

    expect(draftPrefix).toBe(scriptPrefix);
    expect(revisePrefix).toBe(scriptPrefix);
    expect(draftPrompt).toContain("Target length: medium");
    expect(draftPrompt).toContain('User\'s prompt: "Cover the Louvre."');
    expect(draftPrompt).toContain("### Paris - 2021\n(Same source as already shown in the earlier episodes' history.)");
    expect(draftPrompt).toContain("### Addendum\nADDENDUM TEXT");
    expect(revisePrompt).toContain(JSON.stringify(suggestions));
    expect(revisePrompt).toContain('User\'s revision instruction: "Keep it punchier."');
    expect(revisePrompt).toContain("Target: episode index 0 within suggestion index 0");
  });

  it("deduplicates current sources that were already emitted in the archive prefix", () => {
    const shared = makeSource("s1", "Paris - 2021", "FULL PARIS TEXT", 10);
    const fresh = makeSource("s2", "Addendum", "FRESH ADDENDUM", 20);
    const ep1 = makeEpisode("e1", "Paris Part 1", "Penny: part 1", ["s1"], 100);
    const ep2 = makeEpisode("e2", "Paris Part 2", "", ["s1", "s2"], 200);

    const prompt = buildArchivistPrompt(
      podcast,
      [{ number: 1, episode: ep1 }],
      new Map([["e1", [shared]]]),
      ep2,
      [shared, fresh],
    );

    expect(prompt.split("FULL PARIS TEXT")).toHaveLength(2);
    expect(prompt).toContain("### Paris - 2021\n(Same source as already shown in the earlier episodes' history.)");
    expect(prompt).toContain("### Addendum\nFRESH ADDENDUM");
  });

  it("wraps non-empty briefs for both script writer and wizard, returning empty string when blank", () => {
    expect(buildArchivistBriefBlock(undefined)).toBe("");
    expect(buildArchivistBriefBlock("   ")).toBe("");
    const scriptWrapped = buildArchivistBriefBlock("## Show formula\n- Always opens with tea.");
    expect(scriptWrapped).toContain("Continuity brief from earlier episodes");
    expect(scriptWrapped).toContain("Always opens with tea.");
    expect(scriptWrapped).toContain('Do not re-cover ground listed under "Already covered"');
    expect(scriptWrapped).toContain("do not force every bullet into the script");

    expect(buildWizardArchivistBriefBlock(undefined)).toBe("");
    expect(buildWizardArchivistBriefBlock("  \n ")).toBe("");
    const wizardWrapped = buildWizardArchivistBriefBlock("## Already covered\n- Episode 1 covered Buenos Aires.");
    expect(wizardWrapped).toContain("Continuity brief from earlier episodes");
    expect(wizardWrapped).toContain("Episode 1 covered Buenos Aires.");
    expect(wizardWrapped).toContain('Do not re-cover ground listed under "Already covered"');
    expect(wizardWrapped).not.toContain("do not force every bullet into the script");
  });
});
