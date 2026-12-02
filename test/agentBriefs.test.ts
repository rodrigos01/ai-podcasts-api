import { describe, expect, it } from "vitest";
import {
  GUEST_SPEAKER,
  knowledgeFor,
  normalizeAgentBriefs,
  renderKnowledgeSection,
  splitKnowledgeNotes,
  withKnowledgeNotes,
} from "../src/utils/agentBriefs";

const ctx = { hostIds: ["h1", "h2"], hasGuest: true, sourceIds: ["s1", "s2", "s3"] };

describe("normalizeAgentBriefs", () => {
  it("drops people outside the cast, repeats and unknown sources", () => {
    const out = normalizeAgentBriefs(
      [
        { speaker: "h1", sourceIds: ["s1", "s1", "nope"], briefing: "  hello  " },
        { speaker: "h1", sourceIds: ["s2"] },
        { speaker: "stranger", sourceIds: ["s1"] },
        { speaker: GUEST_SPEAKER, sourceIds: ["s2"] },
      ],
      ctx,
    );
    expect(out).toEqual([
      { speaker: "h1", sourceIds: ["s1"], briefing: "hello" },
      { speaker: GUEST_SPEAKER, sourceIds: ["s2"] },
    ]);
  });

  it("drops the guest's brief when there is no guest", () => {
    expect(normalizeAgentBriefs([{ speaker: GUEST_SPEAKER, sourceIds: [] }], { ...ctx, hasGuest: false })).toEqual([]);
  });

  it("fills a missing cast member with every source and shares sources nobody got", () => {
    const out = normalizeAgentBriefs(
      [{ speaker: "h1", sourceIds: ["s1"] }],
      { hostIds: ["h1"], hasGuest: true, sourceIds: ["s1", "s2"] },
      ["h1", GUEST_SPEAKER],
    );
    // the guest has no brief: reads everything; s2 was given to nobody explicitly, but the guest holds it now
    expect(out).toEqual([
      { speaker: "h1", sourceIds: ["s1"] },
      { speaker: GUEST_SPEAKER, sourceIds: ["s1", "s2"] },
    ]);
  });

  it("gives a source nobody holds to the whole cast", () => {
    const out = normalizeAgentBriefs(
      [
        { speaker: "h1", sourceIds: ["s1"] },
        { speaker: GUEST_SPEAKER, sourceIds: ["s1"] },
      ],
      { hostIds: ["h1"], hasGuest: true, sourceIds: ["s1", "s2"] },
      ["h1", GUEST_SPEAKER],
    );
    expect(out.map((b) => b.sourceIds)).toEqual([["s1", "s2"], ["s1", "s2"]]);
  });

  it("leaves only the cast's briefs when filling", () => {
    const out = normalizeAgentBriefs(
      [
        { speaker: "h1", sourceIds: ["s1"] },
        { speaker: "h2", sourceIds: ["s2"] },
      ],
      ctx,
      ["h1", GUEST_SPEAKER],
    );
    expect(out.map((b) => b.speaker)).toEqual(["h1", GUEST_SPEAKER]);
  });
});

describe("knowledgeFor", () => {
  const sources = [{ id: "s1" }, { id: "s2" }];
  it("keeps only the speaker's sources and hands over their briefing", () => {
    expect(knowledgeFor([{ speaker: "h1", sourceIds: ["s2"], briefing: "b" }], "h1", sources)).toEqual({
      sources: [{ id: "s2" }],
      briefing: "b",
    });
  });
  it("gives every source to a speaker without a brief", () => {
    expect(knowledgeFor(undefined, "h1", sources)).toEqual({ sources });
    expect(knowledgeFor([{ speaker: "h2", sourceIds: [] }], "h1", sources)).toEqual({ sources });
  });
});

describe("production notes' Who knows what section", () => {
  const section = renderKnowledgeSection([
    { name: "Penny", role: "host", sourceTitles: ["Diary"], briefing: "Only skimmed it." },
    { name: "Dr. Ruiz", role: "guest", sourceTitles: [] },
  ]);

  it("renders one line per person", () => {
    expect(section).toBe(
      'Who knows what:\n- Penny (host): has read "Diary". Briefing: Only skimmed it.\n- Dr. Ruiz (guest): has read none of the sources.',
    );
  });

  it("is split off from the notes everyone gets", () => {
    const notes = `Part one of two.\n\n${section}`;
    expect(splitKnowledgeNotes(notes)).toEqual({ shared: "Part one of two.", knowledge: section });
    expect(splitKnowledgeNotes("Just notes.")).toEqual({ shared: "Just notes.", knowledge: undefined });
    expect(splitKnowledgeNotes(section).shared).toBeUndefined();
    expect(splitKnowledgeNotes(undefined)).toEqual({ shared: undefined, knowledge: undefined });
  });

  it("replaces an old section instead of stacking another", () => {
    const once = withKnowledgeNotes("Part one.", section);
    const twice = withKnowledgeNotes(once, "Who knows what:\n- New (host): has read none of the sources.");
    expect(twice).toBe("Part one.\n\nWho knows what:\n- New (host): has read none of the sources.");
    expect(withKnowledgeNotes(once, "")).toBe("Part one.");
    expect(withKnowledgeNotes(undefined, "")).toBeUndefined();
  });
});
