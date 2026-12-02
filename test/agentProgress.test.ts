import { describe, expect, it } from "vitest";
import { buildAgentProgressPatch } from "../src/services/episodeGeneration/agentEpisode.service";
import { parseScriptTurns } from "../src/utils/scriptText";
import type { AgentRun } from "../src/schemas/agent.schema";

const target = { min: 100, max: 200 };
const run = (turns: AgentRun["turns"]): AgentRun => ({ turns, interactionIds: {}, briefed: [] });
const turn = (speaker: string, text = "word ".repeat(30).trim()) => ({ speaker, text });
const alternating = (n: number) => Array.from({ length: n }, (_, i) => turn(i % 2 === 0 ? "Penny" : "Ruiz", `line ${i}`));

describe("buildAgentProgressPatch", () => {
  it("persists only the checkpoint and progress before any turn is settled", () => {
    const patch = buildAgentProgressPatch(run([turn("Penny")]), 30, target);
    expect(patch.transcript).toBeUndefined();
    expect(patch.status).toBeUndefined();
    expect(patch.agentRun?.turns).toHaveLength(1);
    expect(patch.progress).toEqual({ stage: "conversation", currentWordCount: 30, targetWordRange: target });
  });

  it("withholds the latest turn, which the next speaker can still slip a backchannel into", () => {
    const patch = buildAgentProgressPatch(run(alternating(4)), 40, target);
    const turns = parseScriptTurns(patch.transcript!);
    expect(turns.map((t) => t.text)).toEqual(["line 0", "line 1", "line 2"]);
  });

  it("seals chunks, and goes streamable, only once a full chunk is behind the latest turns", () => {
    expect(buildAgentProgressPatch(run(alternating(8)), 80, target).ttsChunks).toBeUndefined();
    const patch = buildAgentProgressPatch(run(alternating(25)), 250, target);
    expect(patch.ttsChunks!.length).toBeGreaterThan(0);
    expect(patch.status).toBe("streamable");
    expect(patch.audioComplete).toBe(false);
    // sealed chunks end inside the settled transcript
    expect(patch.ttsChunks!.at(-1)!.endOffset).toBeLessThanOrEqual(patch.transcript!.length);
  });

  it("does not seal anything while only one speaker has spoken", () => {
    const patch = buildAgentProgressPatch(run(Array.from({ length: 25 }, () => turn("Penny"))), 250, target);
    expect(patch.ttsChunks).toBeUndefined();
    expect(patch.status).toBeUndefined();
  });

  it("keeps earlier sealed chunks identical as the conversation grows", () => {
    const early = buildAgentProgressPatch(run(alternating(25)), 250, target).ttsChunks!;
    const later = buildAgentProgressPatch(run(alternating(40)), 400, target).ttsChunks!;
    expect(later.slice(0, early.length)).toEqual(early);
  });
});
