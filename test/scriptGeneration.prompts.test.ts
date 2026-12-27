import { describe, expect, it } from "vitest";
import { buildScriptGenerationPrompt, buildScriptSystemInstruction } from "../src/llm/prompts/scriptGeneration.prompts";
import type { Episode } from "../src/schemas/episode.schema";
import type { Podcast } from "../src/schemas/podcast.schema";
import { selectCast } from "../src/services/episodeGeneration/speakerSelection";

const person = (id: string, name: string) => ({
  id, name, voice: "v", persona: `${name} persona`, resolvedVoiceId: null, resolvedVoiceOrigin: null, resolvedVoiceHash: null,
});
const podcast: Podcast = {
  id: "p", title: "Show", description: "d", structure: "s", hosts: [person("h1", "Penny Hart")], ownerId: "o", createdAt: 1, updatedAt: 1,
};
const episode = (guest: string, extra: Partial<Episode> = {}): Episode => ({
  id: guest, title: `With ${guest}`, topics: "t", length: "medium", sourceIds: [], participantHostIds: ["h1"],
  guests: [person(`g-${guest}`, guest)], status: "ready", progress: null, transcript: "Penny: hello", ttsChunks: null,
  generatedAudioSeconds: 0, error: null, createdAt: 1, updatedAt: 1, ...extra,
});
const target = { min: 100, max: 200 };

function render(guest: string, withHistory: boolean) {
  const ep = episode(guest);
  const cast = selectCast(podcast.hosts, ep.guests);
  const ctx = {
    podcast,
    episode: ep,
    sources: [],
    ...(withHistory ? { archivistBrief: "## Relevant continuity & character facts\n- Episode 1: Penny promised a rematch." } : {}),
  };
  return { system: buildScriptSystemInstruction(ctx), prompt: buildScriptGenerationPrompt(cast, ctx, target) };
}

describe("script prompts", () => {
  it("forbids inventing verifiable details, including names the sources don't give", () => {
    const { system } = render("Giles Thorne", false);
    expect(system).toContain("Never invent verifiable details");
    expect(system).toContain("if the sources don't name a person");
  });

  it("limits Style lines and tags to what can be heard, and keeps speakers within their persona's knowledge", () => {
    const { system } = render("Giles Thorne", false);
    expect(system).toContain("can be reproduced with audio alone");
    expect(system).toContain("nodding");
    expect(system).toContain("only explains what their persona, bio and experience would plausibly give them");
  });

  it("makes Style lines optional and for turns delivered unlike the speaker's usual voice", () => {
    const { system } = render("Giles Thorne", false);
    expect(system).toContain("A turn can optionally have a second line");
    expect(system).toContain("most turns have none");
    expect(system).toContain("never restate the speaker's persona");
  });

  it("has the speakers say sources in other languages in the show's language, naming the language code when known", () => {
    const { system } = render("Giles Thorne", false);
    expect(system).toContain("Everything the speakers say is in the show's language.");
    expect(system).toContain("never read it out in the original language");
    const ep = episode("Giles Thorne");
    const withCode = buildScriptSystemInstruction({ podcast: { ...podcast, languageCode: "pt-BR" }, episode: ep, sources: [] });
    expect(withCode).toContain("in the show's language (language code pt-BR).");
  });

  it("requires natural speech in every turn, with fillers as plain spoken words", () => {
    const { system } = render("Giles Thorne", false);
    expect(system).toContain("Natural speech (mandatory)");
    expect(system).toContain("Follow the natural speech requirements");
    expect(system).toContain("never inside the angle-bracket");
  });

  it("builds the same system instruction for every episode, whoever the guest is and whatever came before", () => {
    const first = render("Giles Thorne", false);
    const later = render("Sayri Huamán", true);
    expect(first.system).toBe(later.system);
    expect(first.system).not.toContain("Giles");
    expect(first.system).not.toContain("Sayri");
    expect(first.system).not.toContain("Previous episodes of this podcast");
  });

  it("shows no placeholder where a speaker label goes, which the model would copy literally", () => {
    const { system } = render("Giles Thorne", false);
    expect(system).not.toMatch(/\[(first|second) label\]|\[speaker\]/i);
    expect(system).toContain("no brackets");
  });

  it("tells the writer earlier episodes are not a template, catchphrases excepted", () => {
    expect(render("Giles", false).system).toContain("not a template");
    expect(render("Giles", false).system).toContain("catchphrases");
  });

  it("sets a light, conversational default tone and no per-turn sentence limit", () => {
    const { system } = render("Giles", false);
    expect(system).toContain("light and conversational");
    expect(system).toContain("only in shows that explicitly ask for it");
    expect(system).toContain("no set length for a turn");
    expect(system).not.toMatch(/one or two sentences/i);
  });

  it("keeps each speaker's knowledge to what their persona would plausibly give them", () => {
    const { system } = render("Giles", false);
    expect(system).toContain("texture");
    expect(system).toContain("plausibly have");
    expect(system).toContain("it shouldn't be said");
  });

  it("welcomes callbacks to earlier episodes without recapping or reusing them", () => {
    const { system } = render("Giles", false);
    expect(system).toContain("Callbacks");
    expect(system).toContain("not a template");
  });

  it("avoids recaps of the episode, its segments and past episodes unless the structure asks", () => {
    const { system } = render("Giles", false);
    expect(system).toContain("Avoid recaps");
    expect(system).toContain("unless the podcast structure asks for one");
  });

  it("limits angle-bracket tags to short mouth sounds, with claps as the one exception", () => {
    const { system } = render("Giles", false);
    expect(system).toContain("one or two words");
    expect(system).toContain("<claps>");
    expect(system).toContain("no stage directions");
  });

  it("offers backchanneling as optional and does not tie it to how long a turn is", () => {
    // Asking for it ("use it regularly", "whenever a turn runs past a couple of
    // sentences") made the model stretch turns to have somewhere to put one.
    const { system } = render("Giles", false);
    const section = system.slice(system.indexOf("- Backchanneling:"), system.indexOf("For Example"));
    expect(section).toContain("if you want the *other* speaker");
    expect(section).not.toMatch(/regularly|sentence|longer|runs past|long turn/i);
  });

  it("puts the Archivist continuity brief and the episode's speaker labels in the prompt, brief first", () => {
    const { prompt } = render("Giles Thorne", true);
    expect(prompt.startsWith("Continuity brief from earlier episodes")).toBe(true);
    expect(prompt).toContain("prioritize the details in the system instructions");
    expect(prompt).toContain('exactly "Penny" and "Giles"');
  });

  it("has no history section for a show's first episode", () => {
    const { prompt } = render("Giles Thorne", false);
    expect(prompt.startsWith("Sources:")).toBe(true);
    expect(prompt).toContain("Write the script");
    expect(prompt).not.toContain("continuity");
    expect(prompt).not.toContain("Previous episodes");
    expect(prompt).toContain('exactly "Penny" and "Giles"');
  });
});

describe("script prompt history", () => {
  it("gives an opted-out writer the episode's continuity notes, never the earlier episodes", () => {
    const optedOut = { ...podcast, useInteractionContext: false } as Podcast;
    const ep = episode("Sayri Huamán", { continuityNotes: "Episode 1: Penny promised a rematch." });
    const cast = selectCast(podcast.hosts, ep.guests);
    const prompt = buildScriptGenerationPrompt(cast, { podcast: optedOut, episode: ep, sources: [] }, target);
    expect(prompt).toContain("Context and continuity notes from the earlier episodes");
    expect(prompt).toContain("Penny promised a rematch");
    expect(prompt).toContain("follow it as written");
    expect(prompt).toContain("prioritize the details in the system instructions");
    expect(prompt).not.toContain("Previous episodes of this podcast");
  });

  it("says nothing about history when the draft carried no notes", () => {
    const ep = episode("Sayri Huamán");
    const cast = selectCast(podcast.hosts, ep.guests);
    const prompt = buildScriptGenerationPrompt(cast, { podcast, episode: ep, sources: [] }, target);
    expect(prompt).not.toContain("continuity");
    expect(prompt).not.toContain("Continuity notes");
  });
});

describe("script prompt sources", () => {
  const source = (id: string, title: string, contents: string, createdAt: number) => ({
    id,
    title,
    contents,
    sourceType: "text" as const,
    createdAt,
  });

  it("places Sources before the variable draft fields and speaker labels", () => {
    const ep = episode("Giles Thorne", { productionNotes: "Keep it brisk." });
    const cast = selectCast(podcast.hosts, ep.guests);
    const prompt = buildScriptGenerationPrompt(
      cast,
      { podcast, episode: ep, sources: [source("s1", "Doc One", "BODY ONE", 10)] },
      target,
    );
    const sourcesIdx = prompt.indexOf("Sources:");
    expect(sourcesIdx).toBeGreaterThanOrEqual(0);
    expect(sourcesIdx).toBeLessThan(prompt.indexOf("Title:"));
    expect(sourcesIdx).toBeLessThan(prompt.indexOf("Topics:"));
    expect(sourcesIdx).toBeLessThan(prompt.indexOf("Production notes:"));
    expect(sourcesIdx).toBeLessThan(prompt.indexOf("The speaker labels"));
    expect(prompt).toContain("based on the sources above");
  });

  it("sorts sources deterministically by (createdAt, id) regardless of input order", () => {
    const ep = episode("Giles Thorne");
    const cast = selectCast(podcast.hosts, ep.guests);
    const a = source("a", "First", "FIRST", 10);
    const b = source("b", "Second", "SECOND", 10);
    const c = source("c", "Third", "THIRD", 20);
    const p1 = buildScriptGenerationPrompt(cast, { podcast, episode: ep, sources: [c, b, a] }, target);
    const p2 = buildScriptGenerationPrompt(cast, { podcast, episode: ep, sources: [a, c, b] }, target);
    expect(p1).toBe(p2);
    expect(p1.indexOf("### First")).toBeLessThan(p1.indexOf("### Second"));
    expect(p1.indexOf("### Second")).toBeLessThan(p1.indexOf("### Third"));
  });

  it("always renders full current source text sorted deterministically", () => {
    const ep = episode("Giles Thorne");
    const cast = selectCast(podcast.hosts, ep.guests);
    const shared = source("s1", "Shared Doc", "SHARED FULL TEXT", 10);
    const defaultPrompt = buildScriptGenerationPrompt(
      cast,
      { podcast, episode: ep, sources: [shared], archivistBrief: "## Already covered\n- Part 1." },
      target,
    );
    expect(defaultPrompt).toContain("SHARED FULL TEXT");
    const optedOutPrompt = buildScriptGenerationPrompt(
      cast,
      { podcast: { ...podcast, useInteractionContext: false }, episode: ep, sources: [shared] },
      target,
    );
    expect(optedOutPrompt).toContain("SHARED FULL TEXT");
  });
});

describe("script prompt history by mode", () => {
  const cast = selectCast(podcast.hosts, episode("Lucile Marchand").guests);

  it("by default shows only the Archivist continuity brief, no raw-script format note, and full sources", () => {
    const shared = { id: "s1", title: "Paris - 2021", contents: "FULL PARIS TEXT", sourceType: "text" as const, createdAt: 1 };
    const ep = episode("Lucile Marchand", { productionNotes: "Part 2 of 2.", continuityNotes: "LEGACY NOTES" });
    const prompt = buildScriptGenerationPrompt(
      cast,
      {
        podcast,
        episode: ep,
        sources: [shared],
        archivistBrief: "## Already covered\n- Days 1-3 covered in Episode 7.",
      },
      target,
    );
    expect(prompt.startsWith("Continuity brief from earlier episodes")).toBe(true);
    expect(prompt).toContain("Days 1-3 covered in Episode 7.");
    expect(prompt.indexOf("Continuity brief")).toBeLessThan(prompt.indexOf("Sources:"));
    expect(prompt).not.toContain("LEGACY NOTES");
    expect(prompt).not.toContain("already in this conversation");
    expect(prompt).not.toContain("written before the current formatting rules");
    expect(prompt).toContain("FULL PARIS TEXT");
  });

  it("by default renders Sources directly when brief is undefined", () => {
    const ep = episode("Lucile Marchand");
    const prompt = buildScriptGenerationPrompt(cast, { podcast, episode: ep, sources: [] }, target);
    expect(prompt.startsWith("Sources:")).toBe(true);
    expect(prompt).not.toContain("Continuity brief");
    expect(prompt).not.toContain("written before the current formatting rules");
  });

  it("when useInteractionContext is false, renders continuity notes ahead of Sources and ignores archivistBrief", () => {
    const optedOut = { ...podcast, useInteractionContext: false } as Podcast;
    const ep = episode("Lucile Marchand", { continuityNotes: "Episode 1: a promise." });
    const prompt = buildScriptGenerationPrompt(
      cast,
      { podcast: optedOut, episode: ep, sources: [], archivistBrief: "## Ignored brief\n- Ignored." },
      target,
    );
    expect(prompt).toContain("Episode 1: a promise.");
    expect(prompt.indexOf("Episode 1: a promise.")).toBeLessThan(prompt.indexOf("Sources:"));
    expect(prompt).not.toContain("Ignored brief");
    expect(prompt).not.toContain("already in this conversation");
    const withoutNotes = buildScriptGenerationPrompt(
      cast,
      { podcast: optedOut, episode: episode("Lucile Marchand"), sources: [] },
      target,
    );
    expect(withoutNotes.startsWith("Sources:")).toBe(true);
  });
});
