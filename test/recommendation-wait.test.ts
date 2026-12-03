import { expect, test } from "bun:test";
import { ADVICE_WAIT_MS, adviceStatus, nextRecommendationAttempt } from "../shared/recommendation";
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

test("the next recommendation request is counted from the card version's requests on record", () => {
  const ask = (n: number) => recommendationPrompt("worker-1", n % 2 ? "ko" : "en", n);
  const old = new Date(Date.UTC(2026, 0, 1, 9, 0)).toISOString();
  const now = Date.UTC(2026, 0, 1, 10, 0);
  const receipts: Record<string, { sessionId: string; version: string; activity: { coordinator: boolean; answer: string; at: string } }> = {
    a: { sessionId: "worker-1", version: "v1", activity: { coordinator: true, answer: ask(1), at: old } },
    b: { sessionId: "worker-1", version: "v1", activity: { coordinator: true, answer: ask(2), at: old } },
    // Not counted: a reply to the session, another version, another session, a coordination request in the person's words.
    c: { sessionId: "worker-1", version: "v1", activity: { coordinator: false, answer: ask(1), at: old } },
    d: { sessionId: "worker-1", version: "v2", activity: { coordinator: true, answer: ask(1), at: old } },
    e: { sessionId: "worker-2", version: "v1", activity: { coordinator: true, answer: ask(1), at: old } },
    f: { sessionId: "worker-1", version: "v1", activity: { coordinator: true, answer: "Please split this between two sessions.", at: old } },
  };
  // A request matched to a, kept under its own key, is still request a.
  receipts.alias = { ...receipts.a, messageId: "a" } as typeof receipts.a;
  // Past the wait: the next number. A retry of request b gets b's number back.
  expect(nextRecommendationAttempt(receipts, "worker-1", "v1", undefined, now)).toBe(3);
  expect(nextRecommendationAttempt(receipts, "worker-1", "v1", "b", now)).toBe(2);
  expect(nextRecommendationAttempt(receipts, "worker-1", "v3", undefined, now)).toBe(1);
  // Within the wait of the latest request: the same request.
  receipts.b.activity.at = new Date(now - ADVICE_WAIT_MS + 1000).toISOString();
  expect(nextRecommendationAttempt(receipts, "worker-1", "v1", undefined, now)).toBe(2);
  expect(nextRecommendationAttempt({}, "worker-1", "v1", undefined, now)).toBe(1);
});
