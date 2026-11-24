import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { queueView } from "./busy-delivery";
import { decisionSchema } from "./decision-actions";
import { pullRequestViewSchema } from "./prs";
import { trackedDecisionViewSchema } from "./tracked-decisions";
import { factSchema } from "./board-facts";

import { clarificationEntry } from "./clarifications";
import { replyEntry } from "./reply-history";
import { workspacePullSchema } from "./workspace-pull";
import { coordinatorReachSchema } from "./coordinator-reach";
import { coordinatorToolsSchema } from "./coordinator-tools";
import { assignmentLocation, assignmentNotice } from "./dispatch-hosts";

const sessionId = z.string().min(1).max(256);
const noteKind = z.enum(["question", "review", "done", "clear"]);
const revision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const session = z.object({
  id: sessionId,
  title: z.string(),
  projectId: z.string(),
  projectTitle: z.string(),
  workspaceTitle: z.string(),
  workspacePull: workspacePullSchema.optional(),
  serverId: z.string().optional(),
  assignment: assignmentLocation.optional(),
  sourceProjectId: z.string().optional(),
  sourceProjectTitle: z.string().optional(),
  model: z.string().nullable(),
  provider: z.string().nullable().optional(),
  // The implementation a profile session runs on (Claude Code, Codex), when it differs from `provider`.
  runtime: z.string().optional(),
  reporting: z.boolean().optional(),
  status: z.string().optional(),
  evidenceId: z.string().optional(),
  decision: decisionSchema.optional(),
  decisionAnswered: z.boolean().optional(),
  boardFact: factSchema.extend({ current: z.boolean() }).optional(),
  nativePending: z.boolean().optional(),
  // The session stopped on an error: neither a reply nor a coordination request can reach it until it is looked at.
  stoppedOnError: z.literal(true).optional(),
  permissionVersion: z.string().optional(),
  decisionRequestedAt: z.string().optional(),
  activityAt: z.string().optional(),
  waitingSince: z.string().optional(),
  // The open question the board found in the session's conversation, kept until something shows it was handled.
  // `later` counts the session's messages since. `maybeAnswered`: the person wrote something else to the session after it.
  // `ended`: the session is closed or the board cannot find it. `gone`: the board cannot find it (archived, deleted or
  // unreachable), so no reply can reach it; a closed session it still lists is only resting and a reply wakes it. `older`: earlier questions of the session still open.
  keptQuestion: z.object({
    key: z.string().min(1).max(64), later: z.number().int().min(0),
    maybeAnswered: z.literal(true).optional(), ended: z.literal(true).optional(), gone: z.literal(true).optional(),
    // The person's done note on the session already closed an earlier question, so it does not hide this one.
    noteSpent: z.literal(true).optional(),
    // The coordinator judged that the question still needs the person, and why.
    // With a needed verdict, what the person is to do: the coordinator's todo, or the question's first line.
    verdict: z.literal("needed").optional(), verdictTodo: z.string().max(80).optional(), verdictEvidence: z.string().max(2000).optional(),
    // Every other open question of the session. The card folds those past the first 10; none is cut.
    older: z.array(z.object({ key: z.string().min(1).max(64), question: z.string().max(340), askedAt: z.string().optional() })).optional(),
  }).optional(),
  lastSummary: z.string().max(400).optional(),
  lastMessage: z.string().max(4000).optional(),
  lastMessageTruncated: z.literal(true).optional(),
  needsCoordinator: z.literal(true).optional(),
  lane: z.enum(["human", "running", "review", "idle", "unknown"]),
  detail: z.string(),
});
export const noteSchema = z.object({
  sessionId,
  kind: noteKind,
  evidenceId: z.string().max(64).optional(),
  origin: z.enum(["person", "agent"]).optional(),
  requestedAt: z.string().optional(),
  text: z.string().max(2000),
  revision,
});
export type Note = z.infer<typeof noteSchema>;
export type SessionRow = z.infer<typeof session>;

export const boardScope = defineRpc({
  name: "board.scope", input: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("project"), projectId: z.string().min(1), enabled: z.boolean() }),
    z.object({ kind: z.literal("coordinator"), sessionId: sessionId.nullable() }),
  ]), output: z.object({ ok: z.boolean() }),
});

export const boardSnapshot = defineRpc({
  name: "board.snapshot",
  input: z.object({ fresh: z.boolean().optional() }),
  output: z.object({ sessions: z.array(session), notes: z.record(z.string(), noteSchema),
    // Selected projects that open the same folder on disk share `rootKey`.
    projects: z.array(z.object({ id: z.string(), title: z.string(), path: z.string(), selected: z.boolean(),
      catalogued: z.boolean().optional(), rootKey: z.string().optional(), temporary: z.boolean().optional(), operating: z.boolean().optional(), operatingActive: z.boolean().optional(), missing: z.literal(true).optional() })),
    queuedConversations:z.array(queueView.extend({projectId:z.string(),sessionId:z.string(),version:z.string(),title:z.string()})).optional(),
    coordinator: sessionId.nullable(), coordinatorReach: coordinatorReachSchema.optional(), coordinatorTools: coordinatorToolsSchema.optional(), lastDigestAt: z.iso.datetime().optional(), clarifications:z.array(clarificationEntry).optional(), replyHistory: z.array(replyEntry).optional(), trackedDecisions: trackedDecisionViewSchema.optional(), pullRequests: pullRequestViewSchema.optional(),
    assignmentNotice: assignmentNotice.optional() }),
});
export const boardDecisionCount = defineRpc({
  name: "board.decision-count", input: z.strictObject({}),
  output: z.object({ count: z.number().int().nonnegative() }),
});
export const saveNote = defineRpc({
  name: "board.save-note",
  input: z.object({
    sessionId,
    kind: noteKind,
    text: z.string().trim().max(2000),
    expectedRevision: revision,
    evidenceId: z.string().max(64).optional(),
  }).refine(input => input.kind === "clear" || input.text.length > 0, {
    message: "질문, 확인할 일 또는 완료 근거를 입력해 주세요.",
  }),
  output: z.object({ ok: z.boolean(), conflict: z.boolean() }),
});

export const reportingKey = "coordinator-board/reports";
export const setReporting = defineRpc({
  name: "board.set-reporting",
  input: z.object({ sessionId, enabled: z.boolean() }),
  output: z.object({ ok: z.boolean() }),
});
