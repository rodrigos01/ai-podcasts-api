import { describe, expect, it } from "vitest";
import { episodeWizardResponseSchema } from "../src/schemas/wizard.schema";
import { episodeCreateSchema } from "../src/schemas/episode.schema";
import { agentBriefsSection, episodeWizardSystemInstruction } from "../src/llm/prompts/episodeWizard.prompts";
import { isMultiAgent } from "../src/utils/multiAgent";
import { usesInteractionContext } from "../src/utils/interactionContext";
import type { Podcast } from "../src/schemas/podcast.schema";

const person = { name: "Dr. Ruiz", persona: "p", voice: "warm" };
const draft = {
  title: "t", topics: "x", guests: [person], predictedChanges: ["a", "b", "c"],
};
const brief = { speaker: "guest", sourceIds: ["s1"] };
const wrap = (episode: object) => ({ suggestions: [{ episodes: [episode] }] });

describe("episodeWizardResponseSchema", () => {
  it("requires briefs (two or more) only for a multi-agent podcast", () => {
    const agents = episodeWizardResponseSchema({ notes: false, agents: true });
    expect(agents.safeParse(wrap(draft)).success).toBe(false);
    expect(agents.safeParse(wrap({ ...draft, agentBriefs: [brief] })).success).toBe(false);
    expect(agents.safeParse(wrap({ ...draft, agentBriefs: [brief, { speaker: "h1", sourceIds: [] }] })).success).toBe(true);
  });

  it("offers neither briefs nor notes when the podcast doesn't use them", () => {
    const plain = episodeWizardResponseSchema({ notes: false, agents: false });
    const parsed = plain.parse(wrap({ ...draft, agentBriefs: [brief], continuityNotes: "n" }));
    expect(parsed.suggestions[0]!.episodes[0]).not.toHaveProperty("agentBriefs");
    expect(parsed.suggestions[0]!.episodes[0]).not.toHaveProperty("continuityNotes");
  });

  it("keeps the notes for a podcast on continuity notes", () => {
    const notes = episodeWizardResponseSchema({ notes: true, agents: false });
    expect(notes.parse(wrap({ ...draft, continuityNotes: "n" })).suggestions[0]!.episodes[0]).toHaveProperty("continuityNotes", "n");
  });
});

describe("episodeCreateSchema", () => {
  it("accepts briefs on the episode", () => {
    const parsed = episodeCreateSchema.parse({
      title: "t", topics: "x", length: "short", sourceIds: ["s1"], participantHostIds: ["h1"], guests: [person],
      agentBriefs: [{ speaker: "h1", sourceIds: ["s1"], briefing: "" }, brief],
    });
    expect(parsed.agentBriefs).toHaveLength(2);
    expect(parsed.agentBriefs![0]!.briefing).toBeUndefined();
  });
});

describe("multi-agent podcasts", () => {
  const base = { id: "p", title: "Show", description: "d", structure: "s", hosts: [{ id: "h1", name: "Penny", persona: "p", voice: "v" }] } as unknown as Podcast;
  it("is opt-in", () => {
    expect(isMultiAgent(base)).toBe(false);
    expect(isMultiAgent({ ...base, multiAgent: false })).toBe(false);
    expect(isMultiAgent({ ...base, multiAgent: true })).toBe(true);
  });
  it("never chains: its drafts write continuity notes instead, and only its speakers' calls are stateless", () => {
    expect(usesInteractionContext(base)).toBe(true);
    expect(usesInteractionContext({ ...base, multiAgent: true })).toBe(false);
    expect(usesInteractionContext({ ...base, multiAgent: false, useInteractionContext: false })).toBe(false);
  });
  it("asks the draft for briefs, naming the hosts' ids, only then", () => {
    expect(episodeWizardSystemInstruction(base, "short", [])).not.toContain("agentBriefs");
    const text = episodeWizardSystemInstruction({ ...base, multiAgent: true }, "short", []);
    expect(text).toContain("agentBriefs");
    expect(text).toContain("Penny (id: h1)");
    expect(agentBriefsSection(base)).toContain('"guest"');
  });
});
