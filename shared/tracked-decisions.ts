import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { workImages } from "./work-images";
import { repositorySlug, type PullRequestView } from "./prs";
import type { SessionRow } from "./contract";
import { sameProject, type ProjectFolders } from "./project-folders";
import { ledgerDiagnosticsSchema } from "./ledger-diagnostics";

import { queueView } from "./busy-delivery";

const id = z.string().min(1).max(256);
const projectId = z.string().min(1).max(4096);
const text = z.string().min(1).max(16000);
const optionalText = z.string().max(16000).nullish();
const lines = z.array(text).max(256).default([]);
const narrative = z.union([z.string().max(16000),z.array(text).max(128).transform(v=>v.join("\n"))]).nullish();
const target = z.object({repo:repositorySlug, number:z.number().int().positive()});
const reference = z.object({source:id,projectId:projectId.nullable(),id});
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
export const trackedDecisionInputSchema = reference.extend({
  title:text, deliverWhenIdle:z.boolean().optional().catch(undefined),
  kind:z.enum(["check","answer","merge","approve","cleanup","other"]).default("other"),
  ask:lines, recommend:lines, why:lines, risk:lines, steps:lines,
  questions:z.array(z.object({
    id:id.optional(), text, multi:z.boolean().default(false),
    options:z.array(z.object({key:id,text,recommended:z.boolean().default(false),does:narrative,pros:narrative,cons:narrative,note:optionalText})).max(128).default([]),
  })).max(128).default([]),
  qa:z.array(z.object({q:text, a:optionalText.default(null), askedAt:optionalText, answeredAt:optionalText})).max(512).default([]),
  replyHistory:z.array(z.object({text,at:optionalText})).max(512).default([]),
  sessionId:id.nullable().default(null), sessionHost:id.nullish(), mergeTarget:target.nullish(),
  pullRepository:repositorySlug.optional(), pullTarget:target.optional(),
  sessionMatch:z.object({projectId,sessionId:id,question:text}).nullish(),
  since:optionalText, howToAnswer:optionalText, projectTitle:optionalText, urgency:optionalText,
  where:z.enum(["human","manager","session","unknown"]).nullish(), owner:optionalText, answerLead:optionalText,
  dueAt:z.string().max(64).nullish(), blocksWork:z.boolean().nullish(), recommendedReply:optionalText,
});
export type TrackedDecisionInput = z.output<typeof trackedDecisionInputSchema>;
export type RoutedTrackedDecision = TrackedDecisionInput & { sourceCoordinatorId?: string | null };
export const trackedDecisionSchema = trackedDecisionInputSchema.extend({
  historyUnavailable: z.literal(true).optional(),
  queuedReply:queueView.optional(),
  sourceCoordinatorId:id.nullable().optional(), key:z.string(), fingerprint, matchedSessionId:id.nullable(), matchedPull:target.nullable(),
});
export type TrackedDecision = z.output<typeof trackedDecisionSchema>;
export const trackedDecisionViewSchema = z.object({
  items:z.array(trackedDecisionSchema),status:z.enum(["ok","partial","absent","invalid","unavailable"]),
  diagnostics: ledgerDiagnosticsSchema.optional(),
});
export type TrackedDecisionView = z.output<typeof trackedDecisionViewSchema>;
// Older ledgers may contain only the GitHub link in the request. An unambiguous
// link can identify the PR for reading, but never binds a merge action.
export function trackedPullTarget(item: TrackedDecisionInput) {
  if (item.kind !== "merge") return null;
  if (item.mergeTarget) return item.mergeTarget;
  const found = new Map<string, {repo:string; number:number}>();
  for (const line of item.ask) {
    for (const match of line.matchAll(/(?:^|[\s(<\[])(https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/([1-9]\d*))(?=$|[\s)>\]])/gi)) {
      const repo = repositorySlug.safeParse(match[2]);
      const number = Number(match[3]);
      if (repo.success && Number.isSafeInteger(number) && number <= 2147483647) {
        found.set(pullKey(repo.data, number), {repo:repo.data, number});
      }
    }
  }
  return found.size === 1 ? [...found.values()][0] : null;
}

export function mentionsSecurityGate(item: TrackedDecisionInput) {
  return item.kind === "merge" && [item.title, ...item.ask, ...item.steps]
    .some(line => /보안\s*게이트|security[- ]gate/i.test(line));
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const questionLabel = (question: TrackedDecisionInput["questions"][number]) => [question.id, question.text].filter(Boolean).join(" · ");

// The ledger's answer lead opens a reply to the card's questions, so the coordinator can tell what the answers decide.
// A reply written only in the free field goes out as the person wrote it.
export function trackedAnswerLead(item: Pick<TrackedDecisionInput, "answerLead">, replies: readonly string[], freeReply: string, photos = false) {
  const lead = oneLine(item.answerLead ?? "");
  return lead && (replies.some(Boolean) || (photos && !freeReply.trim())) ? lead : "";
}

export function trackedAnswerText(item: TrackedDecisionInput, replies: readonly string[], freeReply: string, lead = "") {
  const answers = item.questions.flatMap((question, index) => replies[index] ? [questionLabel(question) + ": " + replies[index]] : []);
  return [lead, ...answers, freeReply.trim()].filter(Boolean).join("\n");
}

// A reply recorded before the answer lead had no lead line and joined each question and its answer with an em dash.
export function legacyTrackedAnswer(item: TrackedDecisionInput, answer: string) {
  const lines = answer.split("\n");
  const lead = oneLine(item.answerLead ?? "");
  if (lead && lines[0] === lead) lines.shift();
  const labels = item.questions.map(questionLabel);
  return lines.map(line => {
    const label = labels.find(label => line.startsWith(label + ": "));
    return label ? label + " \u2014 " + line.slice(label.length + 2) : line;
  }).join("\n");
}

// The ledger's example answer is guidance only. It may name several choices at once.
export function trackedReplyExample(item: TrackedDecision) {
  return item.kind !== "merge" && !item.questions.length && !item.matchedSessionId ? item.howToAnswer?.trim() ?? "" : "";
}

export function usesSourceCoordinator(item:RoutedTrackedDecision) {
  return item.sourceCoordinatorId !== undefined && (item.where === "manager" || item.where === "human");
}

export function sourceCoordinatorRecipient(item:RoutedTrackedDecision, coordinator:string|null, sessions:readonly SessionRow[]) {
  const owner = item.sourceCoordinatorId;
  if (owner === undefined) return coordinator;
  return owner && (owner === coordinator || sessions.some(s => s.id === owner && !s.serverId)) ? owner : null;
}

// The card's own session among this host's sessions. A session in another Paseo project counts when both projects
// open the same folder. The reply route and the card's session chip use the same check.
export function trackedSession(item:Pick<RoutedTrackedDecision,"sessionId"|"projectId">, sessions:readonly SessionRow[], folders:ProjectFolders = {}) {
  return item.sessionId ? sessions.find(s => s.id === item.sessionId && !s.serverId && sameProject(s.projectId, item.projectId, folders)) : undefined;
}

export function trackedRecipient(item:RoutedTrackedDecision, coordinator:string|null, sessions:readonly SessionRow[], folders:ProjectFolders = {}) {
  if (item.where === "manager" || item.where === "human") return sourceCoordinatorRecipient(item,coordinator,sessions);
  if (item.where !== "session" || item.sessionHost || !item.sessionId) return null;
  return trackedSession(item,sessions,folders)?.id ?? null;
}

// A session card whose own session cannot take the reply may go to the same
// coordinator that owns coordinator cards. An unverified owner never falls back.
export function trackedFallbackRecipient(item:RoutedTrackedDecision, coordinator:string|null, sessions:readonly SessionRow[]) {
  return item.where === "session" ? sourceCoordinatorRecipient(item,coordinator,sessions) : null;
}

export type TrackedReplyBlock = "closed" | "error" | "other-project" | "other-host" | "missing" | "no-session" | "owner-unverified" | "no-coordinator";
export type TrackedReplyRoute = {
  targetId: string | null; recipientId: string | null; fallbackId: string | null; blocked?: TrackedReplyBlock;
};

function endedState(id:string, sessions:readonly SessionRow[]) {
  const status = sessions.find(s => s.id === id)?.status;
  return status === "closed" || status === "error" ? status : undefined;
}

// A coordinator that is only resting (closed) wakes for the person's reply, so only an error stops it (2026-12-02: a
// resting coordinator showed "replace the coordinator" and blocked ledger replies). A work session's card keeps the
// redirect to the ledger owner when its session is closed.
function coordinatorEndedState(id:string, sessions:readonly SessionRow[]) {
  const row = sessions.find(s => s.id === id);
  return row?.status === "error" || row?.stoppedOnError ? "error" as const : undefined;
}

export function trackedReplyRoute(item:RoutedTrackedDecision, coordinator:string|null, sessions:readonly SessionRow[], folders:ProjectFolders = {}):TrackedReplyRoute {
  if (item.where === "manager" || item.where === "human") {
    const owner = sourceCoordinatorRecipient(item,coordinator,sessions);
    if (!owner) return {targetId:null, recipientId:null, fallbackId:null, blocked:item.sourceCoordinatorId === undefined ? "no-coordinator" : "owner-unverified"};
    const ended = coordinatorEndedState(owner,sessions);
    return {targetId:owner, recipientId:ended ? null : owner, fallbackId:null, ...(ended ? {blocked:ended} : {})};
  }
  if (item.where !== "session") return {targetId:null, recipientId:null, fallbackId:null};
  const candidate = trackedFallbackRecipient(item,coordinator,sessions);
  const fallbackId = candidate && !coordinatorEndedState(candidate,sessions) ? candidate : null;
  const blocked = (reason:TrackedReplyBlock, targetId:string|null = null):TrackedReplyRoute => ({targetId, recipientId:null, fallbackId, blocked:reason});
  if (!item.sessionId) return blocked("no-session");
  if (item.sessionHost) return blocked("other-host");
  const session = trackedSession(item,sessions,folders);
  if (!session) {
    const observed = sessions.find(s => s.id === item.sessionId);
    return blocked(observed?.serverId ? "other-host" : observed ? "other-project" : "missing");
  }
  const ended = endedState(session.id,sessions);
  return ended ? blocked(ended,session.id) : {targetId:session.id, recipientId:session.id, fallbackId};
}

// `earlier-unconfirmed` and `recipient-unchecked` clear with time: the first lasts while an earlier reply holds the card,
// the second while a project folder cannot be read.
export const trackedReplyReasons = ["removed","revised","conflict","earlier-unconfirmed","owner-changed","recipient-changed","recipient-closed",
  "recipient-error","recipient-missing","recipient-unchecked","queue-stopped"] as const;
export type TrackedReplyReason = typeof trackedReplyReasons[number];

export const resolveTrackedDecision = defineRpc({
  name:"board.resolve-tracked-decision",
  input: reference.extend({fingerprint,answer:z.string().max(4000).optional(),recipientId:id.optional(),route:z.literal("coordinator").optional(),images:workImages.optional(),questionIndexes:z.array(z.number().int().min(0).max(127)).max(128).optional()}).strict()
    .refine(v => !v.recipientId || !!v.answer?.trim() || !!v.images?.length).refine(v => !v.route || !!v.recipientId),
  // `revision` names the earlier revision whose reply was confirmed. The card's newer revision stays open. `recipientId`
  // names the session that took a confirmed reply when it is not the one asked for.
  output:z.object({status:z.enum(["closed","already-closed","changed","out-of-scope","unavailable","sent","queued","busy","unconfirmed"]),reason:z.enum(trackedReplyReasons).optional(),revision:fingerprint.optional(),recipientId:id.optional()}),
});
export const cancelQueuedReply = defineRpc({
  name:"board.cancel-queued-reply",
  input:reference.extend({fingerprint,messageId:z.string().uuid()}).strict(),
  output:z.object({canceled:z.boolean()}),
});
export type TrackedResolution = z.output<typeof resolveTrackedDecision.input>;
export const trackedKey = (row:z.output<typeof reference>) => JSON.stringify([row.source,row.projectId,row.id]);
export const pullKey = (repo:string,number:number) => repo+"#"+number;

export function trackedMatches(item:RoutedTrackedDecision, sessions:SessionRow[], prs:PullRequestView) {
  const {sessionMatch,mergeTarget}=item;
  const session=!usesSourceCoordinator(item) && !item.sessionHost && sessionMatch && sessions.find(s=>s.id===sessionMatch.sessionId && s.projectId===sessionMatch.projectId &&
      s.lane==="human" && !s.nativePending && !s.decisionAnswered && s.decision?.source!=="permission" &&
      (s.decision?.question ?? s.detail)===sessionMatch.question &&
      (!item.sessionId || item.sessionId===s.id));
  const pr=mergeTarget && item.kind==="merge" && prs.items.find(p=>
    p.lane==="review" && p.reason==="ready" && p.repo===mergeTarget.repo && p.number===mergeTarget.number &&
    (!item.projectId || p.projectIds.includes(item.projectId)));
  return {matchedSessionId:session ? session.id : null,matchedPull:pr ? {repo:pr.repo,number:pr.number} : null};
}

// Call with the tracked cards visible under the current project filter.
// Every distinct tracked decision remains visible even when several refer to one session.
export function trackedCoverage(items:readonly TrackedDecision[]) {
  const sessionIds=new Set<string>();
  const pullKeys=new Set<string>();
  for(const item of items){
    if(item.matchedSessionId)sessionIds.add(item.matchedSessionId);
    if(item.matchedPull)pullKeys.add(pullKey(item.matchedPull.repo,item.matchedPull.number));
  }
  return {sessionIds,pullKeys};
}
