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
    // How many times this card's recommendation was asked for, counting this one. Above 1 is Ask again.
    attempt: z.number().int().min(1).max(20).optional(),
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
