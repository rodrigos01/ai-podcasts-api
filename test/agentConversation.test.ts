import { describe, expect, it, vi } from "vitest";
import {
  extractEnd,
  looksLikeSignOff,
  MAX_TURN_ATTEMPTS,
  pacing,
  parseAgentTurn,
  runAgentConversation,
  type AgentSeat,
  type Speak,
  type SpeakRequest,
} from "../src/services/episodeGeneration/agentConversation.service";
import { readFirstOutputText } from "../src/llm/geminiClient";
import { buildAgentSystemInstruction, END_MARKER } from "../src/llm/prompts/agentConversation.prompts";
import type { Episode } from "../src/schemas/episode.schema";
import type { Person } from "../src/schemas/person.schema";
import type { Podcast } from "../src/schemas/podcast.schema";
import type { Source } from "../src/schemas/source.schema";

const target = { min: 100, max: 200 };
const podcast = { id: "p", title: "Show", description: "d", structure: "s", hosts: [] } as unknown as Podcast;
const episode = {
  id: "e", title: "Ep", topics: "things",
  productionNotes: "Shared note.\n\nWho knows what:\n- Penny (host): has read \"A\". Briefing: SECRET-BRIEFING-OF-PENNY",
} as unknown as Episode;
const person = (id: string, name: string) => ({ id, name, persona: `${name} persona` }) as unknown as Person;
const source = (id: string, contents: string) => ({ id, title: id, contents }) as unknown as Source;

function seats(): [AgentSeat, AgentSeat] {
  const make = (id: string, name: string, isHost: boolean, sources: Source[], briefing?: string): AgentSeat => ({
    person: person(id, name),
    isHost,
    label: name,
    systemInstruction: `system of ${name}`,
    sources,
    ...(briefing ? { briefing } : {}),
  });
  return [
    make("h", "Penny", true, [source("A", "PENNY-ONLY-SOURCE")], "SECRET-BRIEFING-OF-PENNY"),
    make("g", "Ruiz", false, [source("B", "RUIZ-ONLY-SOURCE")]),
  ];
}

const words = (n: number) => Array.from({ length: n }, () => "word").join(" ");

/** A speaker model that replays scripted replies per speaker, recording what it was asked. */
function fakeSpeak(replies: Record<string, string[]>) {
  const calls: (SpeakRequest & { who: string })[] = [];
  const counters: Record<string, number> = {};
  const speak: Speak = async (request) => {
    const who = request.systemInstruction.replace("system of ", "");
    const n = (counters[who] = (counters[who] ?? 0) + 1);
    const reply = replies[who]?.[n - 1] ?? words(4);
    calls.push({ ...request, who });
    if (reply === "THROW") throw new Error("api down");
    return { text: reply };
  };
  return { speak, calls };
}

describe("parseAgentTurn", () => {
  it("reads a plain reply as the speaker's turn and adds the label itself", () => {
    expect(parseAgentTurn("Hello there.", "Penny")).toEqual({ turn: { speaker: "Penny", text: "Hello there." }, ended: false });
  });
  it("accepts a reply that repeated its own label, with a style line and the end marker", () => {
    const { turn, ended } = parseAgentTurn(`Penny: Bye now.\nStyle: warm\n${END_MARKER}`, "Penny");
    expect(turn).toEqual({ speaker: "Penny", text: "Bye now.", style: "warm" });
    expect(ended).toBe(true);
  });
  it("rejects lines written for the other speaker", () => {
    expect(() => parseAgentTurn("Hi.\n\nRuiz: And I say hello.", "Penny")).toThrow(/Ruiz/);
    expect(() => parseAgentTurn("Ruiz: Hello.", "Penny")).toThrow(/another speaker's label/);
  });
  it("rejects an empty reply and a spoken line stuffed into a tag", () => {
    expect(() => parseAgentTurn("  ", "Penny")).toThrow();
    expect(() => parseAgentTurn(`<${words(12)}>`, "Penny")).toThrow(/angle-bracket/);
  });
  it("rejects a reply that mentions or repeats a producer note", () => {
    expect(() => parseAgentTurn("Fine. [Producer: No Producer note, so no .] Just the words.", "Penny")).toThrow(/producer note/);
    expect(() => parseAgentTurn("I got a Producer note about it.", "Penny")).toThrow(/producer note/);
  });
  it("extractEnd removes the marker wherever it is", () => {
    expect(extractEnd(`Bye ${END_MARKER}`)).toEqual({ text: "Bye", ended: true });
    expect(extractEnd("Bye")).toEqual({ text: "Bye", ended: false });
  });
});

describe("parseAgentTurn backchannel", () => {
  const previous = { speaker: "Ruiz", text: "I think the best part is what they left out. It stayed with me." };
  const injected = "Ruiz: I think the best part is |hm| what they left out. It stayed |right| with me.";

  it("accepts the other speaker's previous turn with reactions injected, followed by the speaker's own turn", () => {
    const parsed = parseAgentTurn(`${injected}\n\nPenny: Funny, same for me.`, "Penny", previous);
    expect(parsed.turn).toEqual({ speaker: "Penny", text: "Funny, same for me." });
    expect(parsed.reaction).toBe("I think the best part is |hm| what they left out. It stayed |right| with me.");
  });

  it("also accepts the two parts on consecutive lines, the format the speakers are asked for", () => {
    const parsed = parseAgentTurn(`${injected}\nPenny: Funny, same for me.`, "Penny", previous);
    expect(parsed.turn).toEqual({ speaker: "Penny", text: "Funny, same for me." });
    expect(parsed.reaction).toContain("|hm|");
  });

  it("is not a backchannel when nothing was injected", () => {
    const parsed = parseAgentTurn(`Ruiz: ${previous.text}\n\nPenny: Same.`, "Penny", previous);
    expect(parsed.reaction).toBeUndefined();
  });

  it("rejects changed words, a reaction at the very start or end, a missing own turn, and no previous turn", () => {
    expect(() => parseAgentTurn("Ruiz: I think the best part is |hm| what they kept in.\n\nPenny: Hm.", "Penny", previous)).toThrow(/changed/);
    expect(() => parseAgentTurn(`Ruiz: |hm| ${previous.text}\n\nPenny: Hm.`, "Penny", previous)).toThrow(/very start or end/);
    expect(() => parseAgentTurn(`Ruiz: ${previous.text} |hm|\n\nPenny: Hm.`, "Penny", previous)).toThrow(/very start or end/);
    expect(() => parseAgentTurn(injected, "Penny", previous)).toThrow(/own labelled turn/);
    expect(() => parseAgentTurn(`${injected}\n\nPenny: x`, "Penny", undefined)).toThrow(/another speaker's label/);
  });
});

describe("pacing", () => {
  it("moves from continue to wrap to final to stop as the word range is reached", () => {
    expect(pacing(99, target)).toBe("continue");
    expect(pacing(100, target)).toBe("wrap");
    expect(pacing(200, target)).toBe("final");
    expect(pacing(221, target)).toBe("stop");
  });
});

describe("runAgentConversation", () => {
  it("alternates, gives each speaker only their own material, and resends the recorded conversation every call", async () => {
    const { speak, calls } = fakeSpeak({
      Penny: [words(30), words(30), `${words(50)} ${END_MARKER}`],
      Ruiz: [words(30), words(30)],
    });
    const result = await runAgentConversation({ podcast, episode, wordTarget: target, seats: seats(), speak });

    expect(calls.map((c) => c.who).slice(0, 5)).toEqual(["Penny", "Ruiz", "Penny", "Ruiz", "Penny"]);
    // stateless: nothing is chained from one call to the next
    expect(calls.every((c) => !("previousInteractionId" in c))).toBe(true);

    const [p1, r1, p2] = calls;
    expect(p1!.prompt).toContain("PENNY-ONLY-SOURCE");
    expect(p1!.prompt).toContain("SECRET-BRIEFING-OF-PENNY");
    expect(p1!.prompt).not.toContain("RUIZ-ONLY-SOURCE");
    expect(p1!.prompt).toContain("You open the episode");
    expect(p1!.prompt).not.toContain("The conversation so far");

    expect(r1!.prompt).toContain("RUIZ-ONLY-SOURCE");
    expect(r1!.prompt).not.toContain("PENNY-ONLY-SOURCE");
    expect(r1!.prompt).not.toContain("SECRET-BRIEFING-OF-PENNY");
    expect(r1!.prompt).not.toContain("Who knows what");
    expect(r1!.prompt).toContain(`The conversation so far`);
    expect(r1!.prompt).toContain(`Penny: ${words(30)}`);

    // every call carries the brief, then the whole conversation as recorded, in order
    expect(p2!.prompt).toContain("PENNY-ONLY-SOURCE");
    expect(p2!.prompt).toContain(`Penny: ${words(30)}\n\nRuiz: ${words(30)}\n\nWrite your next turn.`);

    expect(result.transcript.startsWith(`Penny: ${words(30)}\n\nRuiz: ${words(30)}`)).toBe(true);
    expect(result.turnCount).toBe(6); // Penny closes on her third turn, and Ruiz answers once more
  });

  it("puts the episode's continuity notes in both speakers' brief", async () => {
    const { speak, calls } = fakeSpeak({ Penny: [words(150)], Ruiz: [words(10)] });
    await runAgentConversation({
      podcast, wordTarget: target, seats: seats(), speak,
      episode: { ...episode, continuityNotes: "NOTE-ABOUT-EPISODE-TWO" } as Episode,
    });
    expect(calls[0]!.prompt).toContain("NOTE-ABOUT-EPISODE-TWO");
    expect(calls[1]!.prompt).toContain("NOTE-ABOUT-EPISODE-TWO");
  });

  it("tells the host to close at the minimum and the guest to follow, once each; the guest then gets one parting turn", async () => {
    const { speak, calls } = fakeSpeak({
      Penny: [words(60), words(30), `${words(30)} ${END_MARKER}`],
      Ruiz: [words(60), words(30), `${words(5)} ${END_MARKER}`],
    });
    const result = await runAgentConversation({ podcast, episode, wordTarget: target, seats: seats(), speak });
    // 60+60=120 words after two turns: Penny is told to close, Ruiz that the host will close it, once each
    expect(calls.filter((c) => c.prompt.includes("minimum length")).map((c) => c.who)).toEqual(["Penny"]);
    expect(calls.filter((c) => c.prompt.includes("the host will close it")).map((c) => c.who)).toEqual(["Ruiz"]);
    // Penny's closing turn ends the show, and Ruiz is asked for his parting words and nothing after that
    const last = calls[calls.length - 1]!;
    expect(last.who).toBe("Ruiz");
    expect(last.prompt).toContain("the host has just closed the show");
    expect(result.turnCount).toBe(6);
    expect(result.transcript).not.toContain(END_MARKER);
    expect(result.transcript.endsWith(words(5))).toBe(true);
  });

  it("only a host closes the show: a guest's end marker is dropped and the conversation goes on", async () => {
    const { speak, calls } = fakeSpeak({
      Penny: [words(60), words(60), `${words(30)} ${END_MARKER}`],
      Ruiz: [words(60), `${words(30)} ${END_MARKER}`, "x"],
    });
    const result = await runAgentConversation({ podcast, episode, wordTarget: target, seats: seats(), speak });
    // Ruiz's marker (at 180 words, past the minimum) changed nothing: Penny spoke again, and closed the show herself
    expect(calls.map((c) => c.who).slice(0, 5)).toEqual(["Penny", "Ruiz", "Penny", "Ruiz", "Penny"]);
    expect(result.transcript).not.toContain(END_MARKER);
    expect(calls[calls.length - 1]!.prompt).toContain("the host has just closed the show");
  });

  it("sends a closing-turn note at the maximum and cuts the conversation off if nobody ends it", async () => {
    const { speak, calls } = fakeSpeak({ Penny: Array(10).fill(words(100)), Ruiz: Array(10).fill(words(100)) });
    const result = await runAgentConversation({ podcast, episode, wordTarget: target, seats: seats(), speak });
    expect(calls.some((c) => c.prompt.includes("length limit"))).toBe(true);
    // 100 + 100 reaches the maximum, the third turn is the closing one, and 300 is past 110% of it
    expect(result.turnCount).toBe(3);
  });

  it("tells each speaker how far along the episode is before the closing stage, the guest to keep playing", async () => {
    const { speak, calls } = fakeSpeak({ Penny: [words(30), words(80)], Ruiz: [words(30)] });
    await runAgentConversation({ podcast, episode, wordTarget: target, seats: seats(), speak });
    expect(calls[0]!.prompt).toContain("0% of the way through");
    expect(calls[0]!.prompt).toContain("Keep the closing for later");
    expect(calls[1]!.who).toBe("Ruiz");
    expect(calls[1]!.prompt).toContain("30% of the way through");
    expect(calls[1]!.prompt).toContain("the scene is only getting started");
    expect(calls[1]!.prompt).not.toMatch(/goodbye|sign off/i);
    // once the minimum is reached the wrap-up note takes over
    expect(calls.find((c) => c.prompt.includes("minimum length"))!.prompt).not.toContain("of the way through");
  });

  it("tells a speaker on the retry why their reply was rejected", async () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { speak, calls } = fakeSpeak({ Penny: ["Ruiz: nope", words(150)], Ruiz: [] });
    await runAgentConversation({ podcast, episode, wordTarget: target, seats: seats(), speak });
    expect(calls[0]!.prompt).not.toContain("was rejected");
    expect(calls[1]!.prompt).toContain("your previous reply was rejected: Penny's reply starts with another speaker's label");
    spy.mockRestore();
  });

  it("ignores an ending far below the target and tells the other speaker to go on", async () => {
    const { speak, calls } = fakeSpeak({
      Penny: [`${words(10)} ${END_MARKER}`, words(60), `${words(50)} ${END_MARKER}`],
      Ruiz: [words(60)],
    });
    const result = await runAgentConversation({ podcast, episode, wordTarget: target, seats: seats(), speak });
    expect(calls[1]!.who).toBe("Ruiz");
    expect(calls[1]!.prompt).toContain("much shorter than its target");
    expect(result.turnCount).toBe(6); // Penny (ignored ending), Ruiz, Penny, Ruiz, Penny (closes), Ruiz (parting)
  });

  it("asks again from the same point when a reply is not a clean turn, and fails after the attempts", async () => {
    const retry = fakeSpeak({ Penny: ["Ruiz: nope", words(120)], Ruiz: [] });
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await runAgentConversation({ podcast, episode, wordTarget: target, seats: seats(), speak: retry.speak });
    expect(retry.calls[1]!.who).toBe("Penny");
    // the retry sends the same brief and conversation, plus why the reply was rejected
    expect(retry.calls[1]!.prompt.startsWith(retry.calls[0]!.prompt)).toBe(true);

    const broken = fakeSpeak({ Penny: Array(MAX_TURN_ATTEMPTS).fill("Ruiz: nope") });
    await expect(
      runAgentConversation({ podcast, episode, wordTarget: target, seats: seats(), speak: broken.speak }),
    ).rejects.toThrow(/another speaker's label/);
    expect(broken.calls).toHaveLength(MAX_TURN_ATTEMPTS);
    spy.mockRestore();
  });

  it("records a backchannel in the other speaker's turn, which every later prompt then shows", async () => {
    // Ruiz's reply is a backchannel on Penny's turn plus his own turn
    const replies = {
      Penny: ["The diary ends in the middle of a sentence.", words(150)],
      Ruiz: ["Penny: The diary ends in the |wait, really?| middle of a sentence.\n\nRuiz: Okay, go on."],
    };
    const fake = fakeSpeak(replies);
    const result = await runAgentConversation({ podcast, episode, wordTarget: target, seats: seats(), speak: fake.speak });
    expect(result.transcript.startsWith("Penny: The diary ends in the |wait, really?| middle of a sentence.\n\nRuiz: Okay, go on.")).toBe(true);
    const third = fake.calls[2]!;
    expect(third.who).toBe("Penny");
    expect(third.prompt).toContain("Penny: The diary ends in the |wait, really?| middle of a sentence.\n\nRuiz: Okay, go on.");
  });

  it("checkpoints before the first turn and after every turn, and a resumed run carries on from there", async () => {
    const checkpoints: { turns: number; run: unknown }[] = [];
    const first = fakeSpeak({ Penny: Array(10).fill(words(10)), Ruiz: Array(10).fill(words(10)) });
    // run until the 6th turn's checkpoint, then lose the run there
    await expect(
      runAgentConversation({
        podcast, episode, wordTarget: target, seats: seats(), speak: first.speak,
        onCheckpoint: async (run) => {
          checkpoints.push({ turns: run.turns.length, run });
          if (run.turns.length === 6) throw new Error("lease lost");
        },
      }),
    ).rejects.toThrow("lease lost");
    // once before the first turn, then after every turn
    expect(checkpoints.map((c) => c.turns)).toEqual([0, 1, 2, 3, 4, 5, 6]);

    const saved = checkpoints[6]!.run as never;
    const resumed = fakeSpeak({ Penny: [`${words(100)} ${END_MARKER}`], Ruiz: [] });
    const result = await runAgentConversation({
      podcast, episode, wordTarget: target, seats: seats(), speak: resumed.speak, resume: saved,
    });
    // six turns were written, so Penny speaks next, with those six lines in her prompt
    expect(resumed.calls[0]!.who).toBe("Penny");
    expect(resumed.calls[0]!.prompt).toContain(`Ruiz: ${words(10)}\n\nWrite your next turn.`);
    expect(resumed.calls[0]!.prompt.split(`Penny: ${words(10)}`).length - 1).toBe(3);
    expect(result.turnCount).toBe(8); // seven turns, then the guest's parting turn
  });
});

describe("agent system instruction", () => {
  const pod = { ...podcast, title: "Show", description: "premise", structure: "structure" } as Podcast;
  it("holds only the speaker's own persona, never the other's, and no episode-specific data", () => {
    const host = buildAgentSystemInstruction(pod, person("h", "Penny"), true);
    expect(host).toContain("Penny persona");
    expect(host).not.toContain("Ruiz");
    expect(host).toContain(END_MARKER);
    const guest = buildAgentSystemInstruction(pod, person("g", "Ruiz"), false);
    expect(guest).toContain("Your bio: Ruiz persona");
    expect(guest).not.toContain("Penny");
  });
  it("tells a guest that the host opens, runs and closes the show, and a host nothing of the kind", () => {
    expect(buildAgentSystemInstruction(pod, person("g", "Ruiz"), false)).toContain("You are the guest: the host runs the show");
    expect(buildAgentSystemInstruction(pod, person("h", "Penny"), true)).not.toContain("You are the guest");
  });
  it("asks for varied turn lengths with short single-sentence turns as the norm, and teaches the backchannel format", () => {
    const text = buildAgentSystemInstruction(pod, person("h", "Penny"), true);
    expect(text).toContain("short, single-sentence turns are not just acceptable but expected");
    expect(text).toContain("Vary the length of your turns");
    expect(text).toContain("previous turn word for word");
    expect(text).toContain("very next line");
    expect(text).not.toContain("puts a few words of the other speaker");
  });
  it("is identical across episodes of the show for a host", () => {
    expect(buildAgentSystemInstruction(pod, person("h", "Penny"), true)).toBe(
      buildAgentSystemInstruction(pod, person("h", "Penny"), true),
    );
  });
});

describe("closing guards", () => {
  it("recognises a show's sign-off, not a character saying bye in the scene", () => {
    expect(looksLikeSignOff("That's our show for this week. See you next time.")).toBe(true);
    expect(looksLikeSignOff("Thanks so much for listening, everyone!")).toBe(true);
    expect(looksLikeSignOff("I'm Marlowe Finch, and this has been The Awkward Table.")).toBe(true);
    expect(looksLikeSignOff("I wave at Greg and say bye, then slip out the door.")).toBe(false);
    expect(looksLikeSignOff("Okay, bye Denise!")).toBe(false);
  });

  it("asks again when a reply signs the show off early, with the reason, but accepts it on the last attempt", async () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const signOff = "That's our show, see you next time.";
    const { speak, calls } = fakeSpeak({ Penny: [signOff, signOff, signOff, words(150)], Ruiz: [] });
    const result = await runAgentConversation({ podcast, episode, wordTarget: target, seats: seats(), speak });
    expect(calls[1]!.prompt).toContain("it signs the show off");
    expect(calls[0]!.prompt).not.toContain("signs the show off");
    // three attempts at the same turn: the third is accepted as it is, and the conversation carries on
    expect(calls.slice(0, 3).every((c) => c.who === "Penny")).toBe(true);
    expect(result.transcript.startsWith(`Penny: ${signOff}`)).toBe(true);
    spy.mockRestore();
  });

  it("tells the host how many turns the show still needs, and the guest nothing of the kind", async () => {
    const { speak, calls } = fakeSpeak({ Penny: [words(30)], Ruiz: [words(150)] });
    await runAgentConversation({ podcast, episode, wordTarget: target, seats: seats(), speak });
    expect(calls[0]!.prompt).toMatch(/roughly \d+ more turns/);
    expect(calls[0]!.prompt).toContain("start a new and different situation");
    expect(calls[1]!.prompt).not.toMatch(/more turns/);
  });

  it("fails a conversation that stalls instead of carrying on", async () => {
    const { speak } = fakeSpeak({ Penny: Array(40).fill("Ok."), Ruiz: Array(40).fill("Ok.") });
    await expect(
      runAgentConversation({ podcast, episode, wordTarget: { min: 1000, max: 2000 }, seats: seats(), speak }),
    ).rejects.toThrow(/stalled/);
  });
});

describe("readFirstOutputText", () => {
  it("reads the first model output, not the last one that output_text holds", () => {
    const steps = [
      { type: "user_input", content: [{ type: "text", text: "in" }] },
      { type: "thought" },
      { type: "model_output", content: [{ type: "text", text: "The real answer." }] },
      { type: "model_output", content: [{ type: "text", text: "\n" }] },
      { type: "model_output", content: [{ type: "text", text: "Invented goodbye, bye everyone!" }] },
    ];
    expect(readFirstOutputText({ status: "completed", output_text: "Invented goodbye, bye everyone!", steps })).toBe("The real answer.");
  });
  it("falls back to output_text and still rejects an unfinished interaction", () => {
    expect(readFirstOutputText({ status: "completed", output_text: "plain" })).toBe("plain");
    expect(() => readFirstOutputText({ status: "incomplete", output_text: "x" })).toThrow(/incomplete/);
  });
});
