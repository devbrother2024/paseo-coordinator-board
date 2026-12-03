import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { commitSha, pullGate, pullReason, repositorySlug } from "./prs";
import { workStatuses, type WorkStatus } from "./work-status";

export const TASK_SCHEMA_VERSION = 1 as const;
export const DEFAULT_TASK_PREFIX = "T";
export const MAX_ACTIVE_TASKS = 2000;

export const taskStatus = z.enum(workStatuses);
export const taskActorSchema = z.enum(["person", "coordinator", "rule"]);
export type TaskActor = z.infer<typeof taskActorSchema>;

export const taskPrefixSchema = z.string().regex(/^[A-Z]{1,5}$/);
export const taskKeySchema = z.string().regex(/^[A-Z]{1,5}-[1-9]\d{0,8}$/);
export type TaskKey = z.infer<typeof taskKeySchema>;

const idField = z.string().min(1).max(256);
const projectIdField = z.string().min(1).max(4096);
const versionField = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const taskSessionLinkSchema = z.object({
  sessionId: idField,
  serverId: idField.optional(),
  role: z.enum(["worker", "review", "other"]).default("worker"),
  by: taskActorSchema.default("person"),
});
export type TaskSessionLink = z.output<typeof taskSessionLinkSchema>;

export const taskPullLinkSchema = z.object({
  repo: repositorySlug,
  number: z.number().int().positive().max(2147483647),
  by: taskActorSchema.default("person"),
});
export type TaskPullLink = z.output<typeof taskPullLinkSchema>;

export const taskDocumentLinkSchema = z.object({
  path: z.string().trim().min(1).max(1024).refine(
    value => !value.startsWith("/") && !value.includes("\\") && !value.split("/").some(seg => seg === "" || seg === "." || seg === ".."),
    { message: "Document path must be a normalized relative path." },
  ),
  label: z.string().trim().max(120).optional(),
});
export type TaskDocumentLink = z.output<typeof taskDocumentLinkSchema>;

export const taskUrlLinkSchema = z.object({
  url: z.string().trim().url().max(2048).refine(value => /^https?:\/\//i.test(value), {
    message: "Only http(s) URLs are allowed.",
  }),
  label: z.string().trim().max(120).optional(),
});
export type TaskUrlLink = z.output<typeof taskUrlLinkSchema>;

export const taskDecisionLinkSchema = z.object({
  source: idField,
  projectId: projectIdField.nullable(),
  id: idField,
});
export type TaskDecisionLink = z.output<typeof taskDecisionLinkSchema>;

export const taskRequestLinkSchema = z.object({
  messageId: z.string().min(1).max(128),
});

export const taskLinksSchema = z.object({
  sessions: z.array(taskSessionLinkSchema).max(16).default([]),
  pulls: z.array(taskPullLinkSchema).max(8).default([]),
  documents: z.array(taskDocumentLinkSchema).max(16).default([]),
  urls: z.array(taskUrlLinkSchema).max(16).default([]),
  decisions: z.array(taskDecisionLinkSchema).max(16).default([]),
  request: taskRequestLinkSchema.optional(),
});
export type TaskLinks = z.output<typeof taskLinksSchema>;

const emptyLinks = (): TaskLinks => ({
  sessions: [],
  pulls: [],
  documents: [],
  urls: [],
  decisions: [],
});

export const taskObservedSchema = z.object({
  pulls: z.record(z.string(), z.object({
    state: z.enum(["open", "merged", "closed"]),
    reason: pullReason.optional(),
    gate: pullGate.optional(),
    headSha: commitSha.optional(),
  })).default({}),
  running: z.boolean().optional(),
  waiting: z.number().int().min(0).optional(),
  at: z.iso.datetime(),
});

export const taskSchema = z.object({
  key: taskKeySchema,
  title: z.string().trim().min(1).max(200),
  description: z.string().max(16000).default(""),
  externalNote: z.string().max(200).default(""),
  internalNote: z.string().max(4000).default(""),
  status: taskStatus,
  statusBy: taskActorSchema.default("person"),
  statusRule: z.string().max(8).optional(),
  projectId: projectIdField.nullable().default(null),
  parent: taskKeySchema.nullable().default(null),
  tags: z.array(z.string().trim().min(1).max(32)).max(12).default([]),
  links: taskLinksSchema.default(emptyLinks),
  observed: taskObservedSchema.optional(),
  dismissed: z.array(z.string().max(64)).max(32).default([]),
  version: versionField,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  closedAt: z.iso.datetime().optional(),
});
export type TaskRecord = z.output<typeof taskSchema>;

export type TaskRollup = {
  status: WorkStatus;
  done: number;
  total: number;
};

// Rollup precedence for a parent task with children:
// 1. All canceled -> canceled
// 2. All done or canceled -> done
// 3. Any in-progress -> in-progress
// 4. Any for-review -> for-review
// 5. Mix of done with queued/canceled -> in-progress
// 6. Otherwise -> queued
export function rollupTaskStatus(childStatuses: readonly WorkStatus[]): TaskRollup {
  const total = childStatuses.length;
  const done = childStatuses.filter(status => status === "done").length;
  if (total === 0) return { status: "queued", done: 0, total: 0 };
  if (childStatuses.every(status => status === "canceled")) {
    return { status: "canceled", done, total };
  }
  if (childStatuses.every(status => status === "done" || status === "canceled")) {
    return { status: "done", done, total };
  }
  if (childStatuses.some(status => status === "in-progress")) {
    return { status: "in-progress", done, total };
  }
  if (childStatuses.some(status => status === "for-review")) {
    return { status: "for-review", done, total };
  }
  if (done > 0) {
    return { status: "in-progress", done, total };
  }
  return { status: "queued", done, total };
}

export function childrenByParent(tasks: readonly TaskRecord[]): Map<string, TaskRecord[]> {
  const byParent = new Map<string, TaskRecord[]>();
  const existingKeys = new Set(tasks.map(task => task.key));
  for (const task of tasks) {
    if (!task.parent || !existingKeys.has(task.parent) || task.parent === task.key) continue;
    const list = byParent.get(task.parent);
    if (list) list.push(task);
    else byParent.set(task.parent, [task]);
  }
  return byParent;
}

export function taskRollups(tasks: readonly TaskRecord[]): Map<string, TaskRollup> {
  const result = new Map<string, TaskRollup>();
  for (const [parentKey, children] of childrenByParent(tasks)) {
    if (!children.length) continue;
    result.set(parentKey, rollupTaskStatus(children.map(child => child.status)));
  }
  return result;
}

export function effectiveTaskStatus(task: TaskRecord, rollups: ReadonlyMap<string, TaskRollup>): WorkStatus {
  return rollups.get(task.key)?.status ?? task.status;
}

export function isClosedTaskStatus(status: WorkStatus): boolean {
  return status === "done" || status === "canceled";
}

// Parse "owner/repo#12", "owner/repo #12", or a GitHub PR URL into a normalized pull link target.
export function parsePullInput(raw: string): { repo: string; number: number } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const urlMatch = /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/([1-9]\d*)(?:[/?#].*)?$/i.exec(trimmed);
  const shortMatch = /^([^\s#]+)\s*#\s*([1-9]\d*)$/.exec(trimmed);
  const match = urlMatch ?? shortMatch;
  if (!match) return null;
  const parsedRepo = repositorySlug.safeParse(match[1]);
  const number = Number(match[2]);
  if (!parsedRepo.success || !Number.isSafeInteger(number) || number <= 0 || number > 2147483647) return null;
  return { repo: parsedRepo.data, number };
}

export const taskFileErrorSchema = z.enum(["unsupported-version", "corrupted", "unsafe-path"]);
export type TaskFileError = z.infer<typeof taskFileErrorSchema>;

export const saveTaskErrorSchema = z.enum([
  "conflict",
  "not-found",
  "limit-reached",
  "invalid-parent",
  "parent-depth",
  "parent-cannot-have-pulls",
  "parent-status-derived",
  "invalid-input",
  "file-unwritable",
]);
export type SaveTaskError = z.infer<typeof saveTaskErrorSchema>;

export const taskLinksPatchSchema = z.strictObject({
  sessions: z.array(taskSessionLinkSchema).max(16).optional(),
  pulls: z.array(taskPullLinkSchema).max(8).optional(),
  documents: z.array(taskDocumentLinkSchema).max(16).optional(),
  urls: z.array(taskUrlLinkSchema).max(16).optional(),
  decisions: z.array(taskDecisionLinkSchema).max(16).optional(),
  request: taskRequestLinkSchema.nullable().optional(),
});

export const saveTaskInputSchema = z.strictObject({
  key: taskKeySchema.optional(),
  expectedVersion: versionField.optional(),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(16000).optional(),
  externalNote: z.string().max(200).optional(),
  internalNote: z.string().max(4000).optional(),
  status: taskStatus.optional(),
  projectId: projectIdField.nullable().optional(),
  parent: taskKeySchema.nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(12).optional(),
  links: taskLinksPatchSchema.optional(),
}).refine(
  input => (input.key ? input.expectedVersion !== undefined : typeof input.title === "string" && input.title.trim().length > 0),
  { message: "Creating a task requires a title; updating a task requires expectedVersion." },
);
export type SaveTaskInput = z.input<typeof saveTaskInputSchema>;

export const boardTasks = defineRpc({
  name: "board.tasks",
  input: z.strictObject({}),
  output: z.object({
    version: z.literal(TASK_SCHEMA_VERSION),
    prefix: taskPrefixSchema,
    tasks: z.array(taskSchema),
    skippedCount: z.number().int().nonnegative(),
    fileError: taskFileErrorSchema.optional(),
  }),
});
export type BoardTasksView = z.output<typeof boardTasks.output>;

export const saveBoardTask = defineRpc({
  name: "board.save-task",
  input: saveTaskInputSchema,
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), task: taskSchema }),
    z.object({ ok: z.literal(false), error: saveTaskErrorSchema, current: taskSchema.optional() }),
  ]),
});
export type SaveBoardTaskResult = z.output<typeof saveBoardTask.output>;

export const importOpenPullTasks = defineRpc({
  name: "board.import-open-pull-tasks",
  input: z.strictObject({
    pulls: z.array(z.strictObject({
      repo: repositorySlug,
      number: z.number().int().positive().max(2147483647),
      title: z.string().trim().min(1).max(200),
      projectId: projectIdField.nullable().default(null),
      status: taskStatus.default("in-progress"),
      sessions: z.array(z.strictObject({
        sessionId: idField,
        serverId: idField.optional(),
      })).max(16).default([]),
    })).max(200),
  }),
  output: z.object({
    ok: z.boolean(),
    created: z.array(taskSchema),
    skippedExisting: z.number().int().nonnegative(),
    error: z.enum(["limit-reached", "file-unwritable"]).optional(),
  }),
});
export type ImportOpenPullTasksInput = z.input<typeof importOpenPullTasks.input>;
export type ImportOpenPullTasksResult = z.output<typeof importOpenPullTasks.output>;
