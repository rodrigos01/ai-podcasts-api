import { describe, expect, it, vi } from "vitest";
import { withContinuity, type CatchUpDeps } from "../src/services/episodeGeneration/continuity";
import { PreviousInteractionNotFoundError } from "../src/llm/geminiClient";
import { buildCatchUpPrompt } from "../src/llm/prompts/episodeHistory.prompts";
import { buildScriptGenerationPrompt } from "../src/llm/prompts/scriptGeneration.prompts";
import { catchUpFingerprint } from "../src/utils/catchUpFingerprint";
import type { Podcast } from "../src/schemas/podcast.schema";

const podcast = (extra: Partial<Podcast> = {}) => ({ id: "p", title: "Show", hosts: [], ...extra }) as Podcast;
const episode = (id: string, transcript = `transcript ${id}`, sourceIds: string[] = []) =>
  ({ id, createdAt: 1, transcript, sourceIds, participantHostIds: [], guests: [], title: `Title ${id}` }) as never;
const prior = (...episodes: ReturnType<typeof episode>[]) => episodes.map((e, i) => ({ number: i + 1, episode: e }));
const deps = (overrides: Partial<CatchUpDeps> = {}) =>
  ({ catchUp: vi.fn().mockResolvedValue("caught-up"), ...overrides }) as CatchUpDeps & {
    catchUp: ReturnType<typeof vi.fn>;
  };

describe("catchUpFingerprint", () => {
  it("is stable, and changes with an episode's transcript, the set of episodes or their sources", () => {
    const base = catchUpFingerprint(prior(episode("a"), episode("b")));
    expect(catchUpFingerprint(prior(episode("a"), episode("b")))).toBe(base);
    expect(catchUpFingerprint(prior(episode("a"), episode("b", "rewritten")))).not.toBe(base);
    expect(catchUpFingerprint(prior(episode("a")))).not.toBe(base);
    expect(catchUpFingerprint(prior(episode("a"), episode("b", "transcript b", ["s"])))).not.toBe(base);
  });
});

describe("withContinuity", () => {
  const earlier = prior(episode("a"), episode("b"));

  it("runs without a catch-up for a first episode", async () => {
    const d = deps();
    const run = vi.fn().mockResolvedValue("out");
    expect(await withContinuity(podcast(), [], null, run, d)).toEqual({ result: "out", catchUp: null });
    expect(run).toHaveBeenCalledWith({ previousEpisodes: [] });
    expect(d.catchUp).not.toHaveBeenCalled();
  });

  it("sends the transcripts in the prompt, with no catch-up, when the podcast opted out", async () => {
    const d = deps();
    const run = vi.fn().mockResolvedValue("out");
    expect(await withContinuity(podcast({ useInteractionContext: false }), earlier, null, run, d)).toEqual({
      result: "out",
      catchUp: null,
    });
    expect(run).toHaveBeenCalledWith({ previousEpisodes: earlier });
    expect(d.catchUp).not.toHaveBeenCalled();
  });

  it("catches up and branches from it when the episode has no catch-up yet", async () => {
    const d = deps();
    const run = vi.fn().mockResolvedValue("out");
    const { catchUp } = await withContinuity(podcast(), earlier, undefined, run, d);
    expect(d.catchUp).toHaveBeenCalledWith(podcast(), earlier);
    expect(run).toHaveBeenCalledWith({ previousEpisodes: [], previousInteractionId: "caught-up" });
    expect(catchUp).toEqual({ interactionId: "caught-up", fingerprint: catchUpFingerprint(earlier) });
  });

  it("reuses the draft's catch-up while the earlier episodes are unchanged", async () => {
    const d = deps();
    const stored = { interactionId: "from-draft", fingerprint: catchUpFingerprint(earlier) };
    const run = vi.fn().mockResolvedValue("out");
    const { catchUp } = await withContinuity(podcast(), earlier, stored, run, d);
    expect(d.catchUp).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith({ previousEpisodes: [], previousInteractionId: "from-draft" });
    expect(catchUp).toBe(stored);
  });

  it("catches up again when an earlier episode changed since the draft (or a split's first part got its transcript)", async () => {
    const d = deps();
    const stored = { interactionId: "from-draft", fingerprint: catchUpFingerprint(prior(episode("a"))) };
    const run = vi.fn().mockResolvedValue("out");
    await withContinuity(podcast(), earlier, stored, run, d);
    expect(d.catchUp).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({ previousEpisodes: [], previousInteractionId: "caught-up" });
  });

  it("catches up again when the stored interaction has expired", async () => {
    const d = deps();
    const stored = { interactionId: "gone", fingerprint: catchUpFingerprint(earlier) };
    const run = vi
      .fn()
      .mockRejectedValueOnce(new PreviousInteractionNotFoundError("gone"))
      .mockResolvedValueOnce("out");
    const { result } = await withContinuity(podcast(), earlier, stored, run, d);
    expect(result).toBe("out");
    expect(run).toHaveBeenLastCalledWith({ previousEpisodes: [], previousInteractionId: "caught-up" });
  });

  it("sends the transcripts in the prompt if the catch-up fails, and rethrows other errors", async () => {
    const failing = deps({ catchUp: vi.fn().mockRejectedValue(new Error("down")) });
    const run = vi.fn().mockResolvedValue("out");
    const { catchUp } = await withContinuity(podcast(), earlier, null, run, failing);
    expect(run).toHaveBeenCalledWith({ previousEpisodes: earlier });
    expect(catchUp).toBeNull();
    await expect(
      withContinuity(podcast(), earlier, null, vi.fn().mockRejectedValue(new Error("boom")), deps()),
    ).rejects.toThrow("boom");
  });
});

describe("buildCatchUpPrompt", () => {
  const source = (id: string, title: string, contents: string) => ({ id, title, contents }) as never;

  it("is the transcripts alone without sources", () => {
    const text = buildCatchUpPrompt(prior(episode("a")), podcast());
    expect(text).toContain("with their full transcripts:\n");
    expect(text).not.toContain("Sources");
  });

  it("adds the sources each episode was written from, showing one shared by several only once", () => {
    const shared = source("s1", "Chapter one", "THE CHAPTER TEXT");
    const text = buildCatchUpPrompt(
      prior(episode("a"), episode("b")),
      podcast(),
      new Map([["a", [shared]], ["b", [shared, source("s2", "Notes", "SECOND TEXT")]]]),
    );
    expect(text).toContain("and the sources each was written from");
    expect(text.split("THE CHAPTER TEXT")).toHaveLength(2);
    expect(text).toContain("(Same source as shown above.)");
    expect(text).toContain("SECOND TEXT");
  });

  it("sorts an episode's sources deterministically by (createdAt, id) regardless of input order", () => {
    const s1 = { id: "a", title: "First", contents: "ONE", createdAt: 1 } as never;
    const s2 = { id: "b", title: "Second", contents: "TWO", createdAt: 1 } as never;
    const s3 = { id: "c", title: "Third", contents: "THREE", createdAt: 2 } as never;
    const t1 = buildCatchUpPrompt(prior(episode("a")), podcast(), new Map([["a", [s3, s2, s1]]]));
    const t2 = buildCatchUpPrompt(prior(episode("a")), podcast(), new Map([["a", [s1, s3, s2]]]));
    expect(t1).toBe(t2);
    expect(t1.indexOf("#### First")).toBeLessThan(t1.indexOf("#### Second"));
    expect(t1.indexOf("#### Second")).toBeLessThan(t1.indexOf("#### Third"));
  });
});

describe("the earlier-scripts production note", () => {
  const cast = { speakers: [{ name: "Ann Lee", persona: "p", isHost: true }, { name: "Bo Kim", persona: "q", isHost: true }] } as never;
  const ctx = (extra: Partial<Podcast>, previousEpisodes: never[] = []) =>
    ({ podcast: podcast(extra), episode: { title: "T", topics: "x", productionNotes: "Keep it short." }, sources: [], previousEpisodes }) as never;
  const target = { min: 100, max: 200 } as never;

  it("is added whenever the writer sees earlier episodes, branched or in the prompt, and not for a first episode", () => {
    const branched = buildScriptGenerationPrompt(cast, ctx({}), target, true);
    expect(branched).toContain("Production notes: Keep it short.\nThe earlier episodes' scripts were written before the current formatting rules");
    expect(buildScriptGenerationPrompt(cast, ctx({}, prior(episode("a")) as never[]), target, false)).toContain("formatting rules");
    expect(buildScriptGenerationPrompt(cast, ctx({}), target, false)).not.toContain("formatting rules");
  });
});
