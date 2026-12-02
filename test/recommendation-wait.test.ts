import { expect, test } from "bun:test";
import { ADVICE_WAIT_MS, adviceStatus } from "../shared/recommendation";
import { recommendationPrompt } from "../server/recommendation";

test("a requested recommendation shows as awaited for a while, then can be asked again", () => {
  // 2026-12-02: "Recommendation requested · Awaiting coordinator" stayed for good when the coordinator left no recommendation.
  expect(adviceStatus(null, 1_000)).toBe("none");
  expect(adviceStatus(1_000, 1_000 + ADVICE_WAIT_MS - 1)).toBe("waiting");
  expect(adviceStatus(1_000, 1_000 + ADVICE_WAIT_MS)).toBe("late");
});

test("the recommendation request tells the coordinator how to close a conversation question with nothing left to decide", () => {
  // A classification alone keeps a question kept from the conversation open; only a handled judgment with evidence closes it.
  for (const language of ["ko", "en"] as const) {
    const prompt = recommendationPrompt("worker-1", language);
    expect(prompt).toContain("judge_open_question");
    expect(prompt).toContain("list_open_questions");
    expect(prompt).toContain('{"sessionId":"worker-1"}');
  }
});
