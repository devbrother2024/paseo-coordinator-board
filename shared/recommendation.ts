import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { decisionRequest, sendDecision } from "./decision-actions";

export const requestRecommendation = defineRpc({
  name: "board.request-recommendation",
  input: decisionRequest.pick({
    projectId: true, sessionId: true, version: true, requestKey: true,
  }).extend({
    coordinator: z.string().min(1).max(256),
    language: z.enum(["ko", "en"]),
  }),
  output: sendDecision.output,
});

// How long a requested recommendation shows as awaited. The request goes to the coordinator, which may answer by
// recording a recommendation, or by judging that nothing is left for the person; past this the card says no
// recommendation came and the request can be sent again (2026-12-02: "Recommendation requested" stayed for good).
export const ADVICE_WAIT_MS = 10 * 60_000;
export function adviceStatus(requestedAt: number | null, now: number): "none" | "waiting" | "late" {
  if (requestedAt === null) return "none";
  return now - requestedAt < ADVICE_WAIT_MS ? "waiting" : "late";
}

// The opening words of a recommendation request, in either language (server/recommendation.ts). A request asked again
// starts with a numbered line before them.
export const RECOMMENDATION_OPENINGS = ["결정 카드 한 건만 검토해 주세요.", "Review only this decision card:"] as const;
export const isRecommendationRequest = (text: string) => RECOMMENDATION_OPENINGS.some(opening => text.includes(opening));

type RecommendationReceipt = {
  sessionId: string; version: string; status?: "pending" | "sent"; messageId?: string;
  activity?: { coordinator?: boolean; answer?: string; at?: string };
};

// A known key (including an alias) always keeps its saved attempt and language. A new key reuses saved text only
// for a pending delivery, so the sender can verify it in the timeline without changing its fingerprint.
export function savedRecommendationPrompt(receipts: Record<string, RecommendationReceipt>, sessionId: string, version: string, own: string) {
  const ownReceipt = receipts[own];
  const candidates = ownReceipt ? [ownReceipt] : Object.values(receipts);
  return candidates.find(receipt =>
    (receipt === ownReceipt || receipt.status === "pending") && receipt.sessionId === sessionId && receipt.version === version &&
    receipt.activity?.coordinator && isRecommendationRequest(receipt.activity.answer ?? ""),
  )?.activity?.answer;
}

// Number a new key from what the host already sent for the same card version (Codex on #85: a
// reopened board counted from 1 again and repeated an earlier text, so nothing was sent). Counted on the host, so a
// reopened board keeps the number. While the latest request is within the wait, a new press is that same request
// (same number, same text, so delivery matches it instead of sending twice). After the wait it is the next number.
export function nextRecommendationAttempt(receipts: Record<string, RecommendationReceipt>, sessionId: string, version: string, now: number) {
  // A request matched to an earlier one is kept under its own key pointing at that message (`messageId`), so requests
  // are counted by the message they sent.
  const sent = new Set<string>();
  let latest = -Infinity;
  for (const [id, receipt] of Object.entries(receipts)) {
    const message = receipt.messageId ?? id;
    if (receipt.sessionId !== sessionId || receipt.version !== version) continue;
    if (!receipt.activity?.coordinator || !isRecommendationRequest(receipt.activity.answer ?? "")) continue;
    sent.add(message);
    const at = Date.parse(receipt.activity.at ?? "");
    latest = Math.max(latest, Number.isNaN(at) ? -Infinity : at);
  }
  if (!sent.size) return 1;
  return Math.min(now - latest < ADVICE_WAIT_MS ? sent.size : sent.size + 1, 99);
}
