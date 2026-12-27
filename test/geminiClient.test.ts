import { describe, expect, it } from "vitest";
import { buildInteractionRequestParams, formatUsageLog } from "../src/llm/geminiClient";

describe("buildInteractionRequestParams", () => {
  it("defaults to store: false with no cache_control or previous_interaction_id", () => {
    expect(buildInteractionRequestParams({})).toEqual({ store: false });
  });

  it("honors store: true when requested", () => {
    expect(buildInteractionRequestParams({ store: true })).toEqual({ store: true });
  });

  it("forces store: true and sets previous_interaction_id when chaining", () => {
    expect(buildInteractionRequestParams({ store: false, previousInteractionId: "ix-123" })).toEqual({
      store: true,
      previous_interaction_id: "ix-123",
    });
  });

  it("sets cache_control to off when disableCacheWrites is true", () => {
    expect(buildInteractionRequestParams({ disableCacheWrites: true })).toEqual({
      store: false,
      cache_control: { mode: "off" },
    });
    expect(buildInteractionRequestParams({ previousInteractionId: "ix-123", disableCacheWrites: true })).toEqual({
      store: true,
      previous_interaction_id: "ix-123",
      cache_control: { mode: "off" },
    });
  });
});

describe("formatUsageLog", () => {
  it("formats cache hit rate and token counts", () => {
    expect(
      formatUsageLog({
        label: "script",
        model: "gemini-helium",
        chained: true,
        disableCacheWrites: false,
        durationMs: 1234,
        usage: {
          total_input_tokens: 200000,
          total_cached_tokens: 190000,
          total_output_tokens: 12000,
          total_thought_tokens: 9000,
        },
      }),
    ).toBe(
      "[gemini] label=script model=gemini-helium chained=true cacheWrites=default in=200000 cached=190000 (95.0%) out=12000 thought=9000 ms=1234",
    );
  });

  it("formats a 0% cache miss and marks cacheWrites=off", () => {
    expect(
      formatUsageLog({
        label: "podcast-wizard.options",
        model: "gemini-helium",
        chained: false,
        disableCacheWrites: true,
        durationMs: 500,
        usage: {
          total_input_tokens: 1000,
          total_cached_tokens: 0,
          total_output_tokens: 300,
          total_thought_tokens: 100,
        },
      }),
    ).toBe(
      "[gemini] label=podcast-wizard.options model=gemini-helium chained=false cacheWrites=off in=1000 cached=0 (0.0%) out=300 thought=100 ms=500",
    );
  });

  it("formats n/a when total_input_tokens is 0", () => {
    expect(
      formatUsageLog({
        label: "catch-up",
        model: "gemini-helium",
        chained: false,
        disableCacheWrites: false,
        durationMs: 50,
        usage: { total_input_tokens: 0 },
      }),
    ).toBe(
      "[gemini] label=catch-up model=gemini-helium chained=false cacheWrites=default in=0 cached=0 (n/a) out=0 thought=0 ms=50",
    );
  });

  it("reports usage=unavailable when usage is missing", () => {
    expect(
      formatUsageLog({
        label: "continuity-notes",
        model: "gemini-helium",
        chained: false,
        disableCacheWrites: true,
        durationMs: 800,
      }),
    ).toBe(
      "[gemini] label=continuity-notes model=gemini-helium chained=false cacheWrites=off usage=unavailable ms=800",
    );
  });
});
