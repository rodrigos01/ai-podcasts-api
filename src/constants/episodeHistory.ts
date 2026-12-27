/**
 * How many earlier episodes' transcripts are fed into script generation and
 * the episode wizard as continuity context. A ceiling on prompt size (15 long
 * episodes is roughly 180k tokens, comfortably inside Gemini 3.8 Flash's 1M
 * window), not a target — a young show simply has fewer to send.
 */
export const MAX_HISTORY_EPISODES = 15;

/**
 * How many earlier episodes the Archivist call reads when building a tailored
 * continuity brief for a clean-context script writer. Because the Archivist
 * does extraction/retrieval rather than creative dialogue writing, it isn't
 * bounded by the 15-episode script-drift ceiling and keeps an append-only
 * prefix across episodes for implicit caching.
 */
export const MAX_ARCHIVIST_HISTORY_EPISODES = 50;
