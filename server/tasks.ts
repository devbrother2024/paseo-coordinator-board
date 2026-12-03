import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  DEFAULT_TASK_PREFIX,
  importOpenPullTasks,
  isClosedTaskStatus,
  MAX_ACTIVE_TASKS,
  rollupTaskStatus,
  saveTaskInputSchema,
  TASK_SCHEMA_VERSION,
  taskPrefixSchema,
  taskSchema,
  type BoardTasksView,
  type ImportOpenPullTasksInput,
  type ImportOpenPullTasksResult,
  type SaveBoardTaskResult,
  type SaveTaskInput,
  type TaskActor,
  type TaskFileError,
  type TaskLinks,
  type TaskPullLink,
  type TaskRecord,
  type TaskSessionLink,
} from "../shared/tasks";
import { pullKey } from "../shared/tracked-decisions";
import { openNoFollowSync } from "./safe-open";

type StoredState = {
  version: typeof TASK_SCHEMA_VERSION;
  prefix: string;
  next: number;
  tasks: TaskRecord[];
  skippedCount: number;
  fileError?: TaskFileError;
};

type MigrationResult =
  | { ok: true; state: StoredState }
  | { ok: false; error: "unsupported-version" | "corrupted" };

function extractKeyNumber(key: unknown, prefix: string): number {
  if (typeof key !== "string") return 0;
  const match = /^([A-Z]{1,5})-([1-9]\d{0,8})$/.exec(key);
  if (!match || match[1] !== prefix) return 0;
  const num = Number(match[2]);
  return Number.isSafeInteger(num) ? num : 0;
}

// Versioned loader with explicit migration hook. Future schema versions can add a
// step here without changing callers, while unknown newer versions are never overwritten.
export function parseStoredTasks(raw: unknown): MigrationResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "corrupted" };
  }
  const envelope = raw as Record<string, unknown>;
  const version = envelope.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    return { ok: false, error: "corrupted" };
  }
  if (version > TASK_SCHEMA_VERSION) {
    return { ok: false, error: "unsupported-version" };
  }
  return parseV1Tasks(envelope);
}

function parseV1Tasks(envelope: Record<string, unknown>): MigrationResult {
  if (!Array.isArray(envelope.tasks)) {
    return { ok: false, error: "corrupted" };
  }
  const parsedPrefix = taskPrefixSchema.safeParse(envelope.prefix);
  const prefix = parsedPrefix.success ? parsedPrefix.data : DEFAULT_TASK_PREFIX;

  const byKey = new Map<string, TaskRecord>();
  let skippedCount = 0;
  let maxObservedNum = 0;

  for (const entry of envelope.tasks) {
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      maxObservedNum = Math.max(maxObservedNum, extractKeyNumber((entry as Record<string, unknown>).key, prefix));
    }
    const parsed = taskSchema.safeParse(entry);
    if (!parsed.success) {
      skippedCount++;
      continue;
    }
    const task = parsed.data;
    maxObservedNum = Math.max(maxObservedNum, extractKeyNumber(task.key, prefix));
    const existing = byKey.get(task.key);
    if (!existing || task.version >= existing.version) {
      byKey.set(task.key, task);
    }
  }

  const storedNext = typeof envelope.next === "number" && Number.isSafeInteger(envelope.next) && envelope.next > 0
    ? envelope.next
    : 1;
  const next = Math.max(storedNext, maxObservedNum + 1);

  return {
    ok: true,
    state: {
      version: TASK_SCHEMA_VERSION,
      prefix,
      next,
      tasks: [...byKey.values()],
      skippedCount,
    },
  };
}

function dedupeSessions(links: readonly TaskSessionLink[]): TaskSessionLink[] {
  const seen = new Set<string>();
  const out: TaskSessionLink[] = [];
  for (const link of links) {
    const key = JSON.stringify([link.serverId ?? "", link.sessionId]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(link);
  }
  return out;
}

function dedupePulls(links: readonly TaskPullLink[]): TaskPullLink[] {
  const seen = new Set<string>();
  const out: TaskPullLink[] = [];
  for (const link of links) {
    const key = pullKey(link.repo, link.number);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(link);
  }
  return out;
}

function dedupeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    const clean = tag.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function mergeLinks(base: TaskLinks, patch: NonNullable<ReturnType<typeof saveTaskInputSchema.parse>["links"]> | undefined): TaskLinks {
  if (!patch) return base;
  const next: TaskLinks = {
    sessions: patch.sessions !== undefined ? dedupeSessions(patch.sessions) : base.sessions,
    pulls: patch.pulls !== undefined ? dedupePulls(patch.pulls) : base.pulls,
    documents: patch.documents !== undefined ? patch.documents : base.documents,
    urls: patch.urls !== undefined ? patch.urls : base.urls,
    decisions: patch.decisions !== undefined ? patch.decisions : base.decisions,
    ...(patch.request === null ? {} : patch.request !== undefined ? { request: patch.request } : base.request ? { request: base.request } : {}),
  };
  return next;
}

function syncParentRollups(tasks: TaskRecord[], affectedParentKeys: Iterable<string>, now: string): void {
  const byKey = new Map(tasks.map(task => [task.key, task]));
  for (const parentKey of new Set(affectedParentKeys)) {
    const parent = byKey.get(parentKey);
    if (!parent) continue;
    const children = tasks.filter(task => task.parent === parentKey);
    if (!children.length) continue;
    const rollup = rollupTaskStatus(children.map(child => child.status));
    if (parent.status === rollup.status && parent.statusBy === "rule" && parent.statusRule === "rollup") continue;
    const closedAt = isClosedTaskStatus(rollup.status)
      ? (isClosedTaskStatus(parent.status) && parent.closedAt ? parent.closedAt : now)
      : undefined;
    const updated: TaskRecord = {
      ...parent,
      status: rollup.status,
      statusBy: "rule",
      statusRule: "rollup",
      version: parent.version + 1,
      updatedAt: now,
    };
    if (closedAt) updated.closedAt = closedAt;
    else delete updated.closedAt;
    const idx = tasks.findIndex(task => task.key === parentKey);
    if (idx >= 0) tasks[idx] = updated;
  }
}

function cleanSingleLine(value: string, max: number): string {
  return value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, max);
}

// One plugin worker owns tasks.json on each daemon. Compare and write synchronously so
// concurrent edits cannot both commit against the same version.
export class TaskStore {
  constructor(private readonly path: string, private readonly now: () => string = () => new Date().toISOString()) {}

  private load(): StoredState {
    let fd: number;
    try {
      fd = openNoFollowSync(this.path, "read");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return { version: TASK_SCHEMA_VERSION, prefix: DEFAULT_TASK_PREFIX, next: 1, tasks: [], skippedCount: 0 };
      }
      if (code === "ELOOP" || code === "EISDIR") {
        return { version: TASK_SCHEMA_VERSION, prefix: DEFAULT_TASK_PREFIX, next: 1, tasks: [], skippedCount: 0, fileError: "unsafe-path" };
      }
      return { version: TASK_SCHEMA_VERSION, prefix: DEFAULT_TASK_PREFIX, next: 1, tasks: [], skippedCount: 0, fileError: "corrupted" };
    }
    let text: string;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        return { version: TASK_SCHEMA_VERSION, prefix: DEFAULT_TASK_PREFIX, next: 1, tasks: [], skippedCount: 0, fileError: "unsafe-path" };
      }
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(text);
    } catch {
      return { version: TASK_SCHEMA_VERSION, prefix: DEFAULT_TASK_PREFIX, next: 1, tasks: [], skippedCount: 0, fileError: "corrupted" };
    }
    const migrated = parseStoredTasks(parsedJson);
    if (!migrated.ok) {
      return { version: TASK_SCHEMA_VERSION, prefix: DEFAULT_TASK_PREFIX, next: 1, tasks: [], skippedCount: 0, fileError: migrated.error };
    }
    return migrated.state;
  }

  private assertSafeWriteTarget(): boolean {
    try {
      const stat = lstatSync(this.path);
      return !stat.isSymbolicLink() && stat.isFile();
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  private persist(state: StoredState): boolean {
    if (!this.assertSafeWriteTarget()) return false;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = this.path + "." + randomUUID() + ".tmp";
    const payload = JSON.stringify({
      version: TASK_SCHEMA_VERSION,
      prefix: state.prefix,
      next: state.next,
      tasks: state.tasks,
    }, null, 2) + "\n";
    try {
      writeFileSync(temporary, payload, { flag: "wx", mode: 0o600 });
      // Re-check right before rename so a symlink swapped in cannot be silently replaced.
      if (!this.assertSafeWriteTarget()) return false;
      renameSync(temporary, this.path);
      return true;
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  list(): BoardTasksView {
    const state = this.load();
    return {
      version: state.version,
      prefix: state.prefix,
      tasks: state.tasks,
      skippedCount: state.skippedCount,
      ...(state.fileError ? { fileError: state.fileError } : {}),
    };
  }

  save(rawInput: SaveTaskInput, actor: TaskActor = "person"): SaveBoardTaskResult {
    const parsedInput = saveTaskInputSchema.safeParse(rawInput);
    if (!parsedInput.success) return { ok: false, error: "invalid-input" };
    const input = parsedInput.data;

    const state = this.load();
    if (state.fileError) return { ok: false, error: "file-unwritable" };

    const timestamp = this.now();
    const tasks = [...state.tasks];
    const hasChildren = (key: string) => tasks.some(task => task.parent === key);

    if (!input.key) {
      if (tasks.length >= MAX_ACTIVE_TASKS) {
        return { ok: false, error: "limit-reached" };
      }
      const cleanTitle = cleanSingleLine(input.title!, 200);
      if (!cleanTitle) return { ok: false, error: "invalid-input" };
      const parentKey = input.parent ?? null;
      if (parentKey) {
        const parent = tasks.find(task => task.key === parentKey);
        if (!parent) return { ok: false, error: "invalid-parent" };
        if (parent.parent !== null) return { ok: false, error: "parent-depth" };
        if (parent.links.pulls.length > 0) return { ok: false, error: "parent-cannot-have-pulls" };
      }
      const status = input.status ?? "queued";
      const links = mergeLinks(
        { sessions: [], pulls: [], documents: [], urls: [], decisions: [] },
        input.links,
      );
      const key = `${state.prefix}-${state.next}`;
      const created: TaskRecord = {
        key,
        title: cleanTitle,
        description: input.description ?? "",
        externalNote: input.externalNote !== undefined ? cleanSingleLine(input.externalNote, 200) : "",
        internalNote: input.internalNote ?? "",
        status,
        statusBy: actor,
        projectId: input.projectId ?? null,
        parent: parentKey,
        tags: input.tags ? dedupeTags(input.tags) : [],
        links,
        dismissed: [],
        version: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
        ...(isClosedTaskStatus(status) ? { closedAt: timestamp } : {}),
      };
      tasks.push(created);
      if (parentKey) syncParentRollups(tasks, [parentKey], timestamp);
      const nextState: StoredState = { ...state, next: state.next + 1, tasks };
      if (!this.persist(nextState)) return { ok: false, error: "file-unwritable" };
      return { ok: true, task: created };
    }

    const index = tasks.findIndex(task => task.key === input.key);
    if (index < 0) return { ok: false, error: "not-found" };
    const existing = tasks[index]!;
    if (existing.version !== input.expectedVersion) {
      return { ok: false, error: "conflict", current: existing };
    }

    const existingHasChildren = hasChildren(existing.key);
    const nextParent = input.parent !== undefined ? input.parent : existing.parent;
    if (nextParent !== null) {
      if (nextParent === existing.key) return { ok: false, error: "invalid-parent" };
      if (existingHasChildren) return { ok: false, error: "parent-depth" };
      const targetParent = tasks.find(task => task.key === nextParent);
      if (!targetParent) return { ok: false, error: "invalid-parent" };
      if (targetParent.parent !== null) return { ok: false, error: "parent-depth" };
      if (targetParent.links.pulls.length > 0) return { ok: false, error: "parent-cannot-have-pulls" };
    }

    const nextLinks = mergeLinks(existing.links, input.links);
    if (existingHasChildren && nextLinks.pulls.length > 0) {
      return { ok: false, error: "parent-cannot-have-pulls" };
    }

    if (existingHasChildren && input.status !== undefined && input.status !== existing.status) {
      return { ok: false, error: "parent-status-derived" };
    }

    const nextStatus = input.status ?? existing.status;
    const statusChanged = nextStatus !== existing.status;
    const nextClosedAt = isClosedTaskStatus(nextStatus)
      ? (statusChanged ? timestamp : existing.closedAt ?? timestamp)
      : undefined;

    const nextTitle = input.title !== undefined ? cleanSingleLine(input.title, 200) : existing.title;
    if (!nextTitle) return { ok: false, error: "invalid-input" };

    const updated: TaskRecord = {
      ...existing,
      title: nextTitle,
      description: input.description ?? existing.description,
      externalNote: input.externalNote !== undefined ? cleanSingleLine(input.externalNote, 200) : existing.externalNote,
      internalNote: input.internalNote ?? existing.internalNote,
      status: nextStatus,
      statusBy: statusChanged ? actor : existing.statusBy,
      projectId: input.projectId !== undefined ? input.projectId : existing.projectId,
      parent: nextParent,
      tags: input.tags !== undefined ? dedupeTags(input.tags) : existing.tags,
      links: nextLinks,
      version: existing.version + 1,
      updatedAt: timestamp,
    };
    if (statusChanged) delete updated.statusRule;
    if (nextClosedAt) updated.closedAt = nextClosedAt;
    else delete updated.closedAt;

    tasks[index] = updated;
    const affectedParents: string[] = [];
    if (existing.parent) affectedParents.push(existing.parent);
    if (nextParent) affectedParents.push(nextParent);
    if (affectedParents.length) syncParentRollups(tasks, affectedParents, timestamp);

    const nextState: StoredState = { ...state, tasks };
    if (!this.persist(nextState)) return { ok: false, error: "file-unwritable" };
    return { ok: true, task: updated };
  }

  importOpenPulls(rawInput: ImportOpenPullTasksInput, actor: TaskActor = "person"): ImportOpenPullTasksResult {
    const parsedInput = importOpenPullTasks.input.safeParse(rawInput);
    if (!parsedInput.success) {
      return { ok: false, created: [], skippedExisting: 0, error: "file-unwritable" };
    }
    const input = parsedInput.data;
    const state = this.load();
    if (state.fileError) {
      return { ok: false, created: [], skippedExisting: 0, error: "file-unwritable" };
    }

    const tasks = [...state.tasks];
    const existingPullKeys = new Set<string>();
    for (const task of tasks) {
      for (const pull of task.links.pulls) {
        existingPullKeys.add(pullKey(pull.repo, pull.number));
      }
    }

    const timestamp = this.now();
    let nextNum = state.next;
    const created: TaskRecord[] = [];
    let skippedExisting = 0;

    for (const entry of input.pulls) {
      const pKey = pullKey(entry.repo, entry.number);
      if (existingPullKeys.has(pKey)) {
        skippedExisting++;
        continue;
      }
      if (tasks.length >= MAX_ACTIVE_TASKS) {
        if (created.length) {
          const partialState: StoredState = { ...state, next: nextNum, tasks };
          if (!this.persist(partialState)) {
            return { ok: false, created: [], skippedExisting, error: "file-unwritable" };
          }
        }
        return { ok: false, created, skippedExisting, error: "limit-reached" };
      }
      const status = entry.status ?? "in-progress";
      const sessions = dedupeSessions(
        (entry.sessions ?? []).map(s => ({
          sessionId: s.sessionId,
          ...(s.serverId ? { serverId: s.serverId } : {}),
          role: "worker" as const,
          by: actor,
        })),
      );
      const title = cleanSingleLine(entry.title, 200) || `${entry.repo} #${entry.number}`;
      const task: TaskRecord = {
        key: `${state.prefix}-${nextNum++}`,
        title,
        description: "",
        externalNote: "",
        internalNote: "",
        status,
        statusBy: actor,
        projectId: entry.projectId ?? null,
        parent: null,
        tags: [],
        links: {
          sessions,
          pulls: [{ repo: entry.repo.toLowerCase(), number: entry.number, by: actor }],
          documents: [],
          urls: [],
          decisions: [],
        },
        dismissed: [],
        version: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
        ...(isClosedTaskStatus(status) ? { closedAt: timestamp } : {}),
      };
      tasks.push(task);
      created.push(task);
      existingPullKeys.add(pKey);
    }

    if (created.length > 0) {
      const nextState: StoredState = { ...state, next: nextNum, tasks };
      if (!this.persist(nextState)) {
        return { ok: false, created: [], skippedExisting, error: "file-unwritable" };
      }
    }
    return { ok: true, created, skippedExisting };
  }
}
