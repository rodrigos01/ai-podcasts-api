import { describe, expect, it, vi } from "vitest";
import { hostEpisodes, openHostChain, type AgentContinuityDeps } from "../src/services/episodeGeneration/agentContinuity";
import type { Person } from "../src/schemas/person.schema";
import type { Podcast } from "../src/schemas/podcast.schema";

const podcast = { id: "p", title: "Show" } as Podcast;
const host = { id: "h1", name: "Penny" } as Person;
const episode = (id: string, hosts: string[], ids?: Record<string, string>) =>
  ({ id, transcript: `t-${id}`, participantHostIds: hosts, ...(ids ? { agentInteractionIds: ids } : {}) }) as never;
const prior = (...episodes: ReturnType<typeof episode>[]) => episodes.map((e, i) => ({ number: i + 1, episode: e }));

function deps(overrides: Partial<AgentContinuityDeps> = {}) {
  return {
    catchUp: vi.fn().mockResolvedValue("caught-up"),
    remember: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as AgentContinuityDeps & { catchUp: ReturnType<typeof vi.fn>; remember: ReturnType<typeof vi.fn> };
}

describe("hostEpisodes", () => {
  it("keeps only the episodes the host was in", () => {
    const eps = prior(episode("a", ["h1"]), episode("b", ["h2"]), episode("c", ["h1", "h2"]));
    expect(hostEpisodes(eps, "h1").map((p) => p.episode.id)).toEqual(["a", "c"]);
  });
});

describe("openHostChain", () => {
  it("starts fresh for a host with no earlier episodes", async () => {
    const d = deps();
    expect(await openHostChain(podcast, host, prior(episode("a", ["h2"])), d)).toEqual({ history: [] });
    expect(d.catchUp).not.toHaveBeenCalled();
  });

  it("continues the host's own last episode, not the latest episode of the show", async () => {
    const d = deps();
    const eps = prior(episode("a", ["h1"], { h1: "conv-a" }), episode("b", ["h2"], { h2: "conv-b" }));
    const chain = await openHostChain(podcast, host, eps, d);
    expect(chain.previousInteractionId).toBe("conv-a");
    expect(chain.history.map((p) => p.episode.id)).toEqual(["a"]);
    expect(d.catchUp).not.toHaveBeenCalled();
  });

  it("rebuilds from the host's own transcripts and remembers it when the last episode has no id for them", async () => {
    const d = deps();
    const eps = prior(episode("a", ["h1"]), episode("b", ["h2"]), episode("c", ["h1"], { h2: "other" }));
    const chain = await openHostChain(podcast, host, eps, d);
    expect(chain.previousInteractionId).toBe("caught-up");
    expect(d.catchUp.mock.calls[0]![1].map((p: { episode: { id: string } }) => p.episode.id)).toEqual(["a", "c"]);
    expect(d.remember).toHaveBeenCalledWith("p", eps[2]!.episode, "h1", "caught-up");
  });

  it("falls back to the transcripts in the brief when the catch-up fails", async () => {
    const d = deps({ catchUp: vi.fn().mockRejectedValue(new Error("boom")) });
    const chain = await openHostChain(podcast, host, prior(episode("a", ["h1"])), d);
    expect(chain.previousInteractionId).toBeUndefined();
    expect(chain.history).toHaveLength(1);
  });

  it("still uses a rebuilt conversation if saving it fails", async () => {
    const d = deps({ remember: vi.fn().mockRejectedValue(new Error("db")) });
    const chain = await openHostChain(podcast, host, prior(episode("a", ["h1"])), d);
    expect(chain.previousInteractionId).toBe("caught-up");
  });
});
