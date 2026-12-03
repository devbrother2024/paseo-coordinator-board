import { describe, expect, test } from "bun:test";
import type { SessionRow } from "../shared/contract";
import type { PullRequestItem } from "../shared/prs";
import {
  childrenByParent,
  effectiveTaskStatus,
  parsePullInput,
  rollupTaskStatus,
  taskRollups,
  type TaskRecord,
} from "../shared/tasks";
import {
  draftFromPull,
  draftFromSession,
  draftFromWorkItem,
  eligibleParentTasks,
  findTaskForSession,
  hasChildTasks,
  openPullImportCandidates,
  saveTaskErrorText,
  taskFileErrorText,
  taskLookupIndexes,
} from "../client/task-items";
import type { WorkItem } from "../client/work-items";

function makeTask(overrides: Partial<TaskRecord> & { key: string }): TaskRecord {
  return {
    title: "Task " + overrides.key,
    description: "",
    externalNote: "",
    internalNote: "",
    status: "queued",
    statusBy: "person",
    projectId: "proj-alpha",
    parent: null,
    tags: [],
    links: { sessions: [], pulls: [], documents: [], urls: [], decisions: [] },
    dismissed: [],
    version: 1,
    createdAt: "2026-12-03T01:00:00.000Z",
    updatedAt: "2026-12-03T01:00:00.000Z",
    ...overrides,
  };
}

describe("rollupTaskStatus", () => {
  test("follows the exact precedence for every status combination", () => {
    expect(rollupTaskStatus([])).toEqual({ status: "queued", done: 0, total: 0 });
    expect(rollupTaskStatus(["canceled", "canceled"])).toEqual({ status: "canceled", done: 0, total: 2 });
    expect(rollupTaskStatus(["done", "done"])).toEqual({ status: "done", done: 2, total: 2 });
    expect(rollupTaskStatus(["done", "canceled"])).toEqual({ status: "done", done: 1, total: 2 });
    expect(rollupTaskStatus(["in-progress", "for-review", "done", "queued"])).toEqual({ status: "in-progress", done: 1, total: 4 });
    expect(rollupTaskStatus(["for-review", "done", "queued", "canceled"])).toEqual({ status: "for-review", done: 1, total: 4 });
    expect(rollupTaskStatus(["done", "queued"])).toEqual({ status: "in-progress", done: 1, total: 2 });
    expect(rollupTaskStatus(["done", "queued", "canceled"])).toEqual({ status: "in-progress", done: 1, total: 3 });
    expect(rollupTaskStatus(["queued", "canceled"])).toEqual({ status: "queued", done: 0, total: 2 });
    expect(rollupTaskStatus(["queued", "queued"])).toEqual({ status: "queued", done: 0, total: 2 });
  });

  test("computes parent rollups and ignores orphan or self-referential parents", () => {
    const parent = makeTask({ key: "T-1", status: "queued" });
    const childDone = makeTask({ key: "T-2", parent: "T-1", status: "done" });
    const childReview = makeTask({ key: "T-3", parent: "T-1", status: "for-review" });
    const orphan = makeTask({ key: "T-4", parent: "T-999", status: "in-progress" });
    const selfParent = makeTask({ key: "T-5", parent: "T-5", status: "queued" });

    const all = [parent, childDone, childReview, orphan, selfParent];
    const children = childrenByParent(all);
    expect([...children.keys()]).toEqual(["T-1"]);
    expect(children.get("T-1")!.map(t => t.key)).toEqual(["T-2", "T-3"]);

    const rollups = taskRollups(all);
    expect(rollups.get("T-1")).toEqual({ status: "for-review", done: 1, total: 2 });
    expect(effectiveTaskStatus(parent, rollups)).toBe("for-review");
    expect(effectiveTaskStatus(orphan, rollups)).toBe("in-progress");
  });
});

describe("parsePullInput and client task helpers", () => {
  test("parses shorthand and GitHub PR URLs while rejecting unsafe inputs", () => {
    expect(parsePullInput("Owner/Repo#12")).toEqual({ repo: "owner/repo", number: 12 });
    expect(parsePullInput("owner/repo #42")).toEqual({ repo: "owner/repo", number: 42 });
    expect(parsePullInput("https://github.com/Owner/Repo/pull/99/files?w=1")).toEqual({ repo: "owner/repo", number: 99 });
    expect(parsePullInput("owner/..#1")).toBeNull();
    expect(parsePullInput("owner/repo#0")).toBeNull();
    expect(parsePullInput("https://example.com/owner/repo/pull/10")).toBeNull();
    expect(parsePullInput("not-a-pr")).toBeNull();
  });

  test("eligibleParentTasks enforces depth 1 and rejects parents with PR links", () => {
    const epic = makeTask({ key: "T-1" });
    const child = makeTask({ key: "T-2", parent: "T-1" });
    const withPr = makeTask({
      key: "T-3",
      links: { sessions: [], pulls: [{ repo: "owner/alpha", number: 7, by: "person" }], documents: [], urls: [], decisions: [] },
    });
    const plain = makeTask({ key: "T-4" });

    const tasks = [epic, child, withPr, plain];
    expect(hasChildTasks(tasks, "T-1")).toBe(true);
    expect(hasChildTasks(tasks, "T-4")).toBe(false);
    // For a new task: T-1 and T-4 are eligible; T-2 is already a child; T-3 has a PR link.
    expect(eligibleParentTasks(tasks).map(t => t.key)).toEqual(["T-1", "T-4"]);
    // T-1 already has children so it cannot become a child of another task.
    expect(eligibleParentTasks(tasks, "T-1")).toEqual([]);
    // T-4 cannot pick itself as parent.
    expect(eligibleParentTasks(tasks, "T-4").map(t => t.key)).toEqual(["T-1"]);
  });

  test("builds task drafts from sessions, PRs, and discovered work items using PR-1 status rules", () => {
    const session: SessionRow = {
      id: "worker-1",
      title: "Fix retry loop",
      projectId: "proj-alpha",
      projectTitle: "Alpha",
      workspaceTitle: "feat/retry",
      workspacePull: { kind: "pr", repo: "owner/alpha", number: 15 },
      model: "model-a",
      provider: "provider-a",
      status: "running",
      lane: "running",
      detail: "Working",
    };
    const fromSession = draftFromSession(session);
    expect(fromSession).toEqual({
      title: "Fix retry loop",
      projectId: "proj-alpha",
      status: "in-progress",
      pulls: [{ repo: "owner/alpha", number: 15 }],
      sessions: [{ sessionId: "worker-1" }],
    });
    expect(draftFromSession(session, undefined, { hasDecisionCard: true }).status).toBe("for-review");

    const pr: PullRequestItem = {
      repo: "owner/alpha",
      number: 18,
      title: "Add task storage",
      url: "https://github.com/owner/alpha/pull/18",
      projectIds: ["proj-alpha"],
      lane: "review",
      reason: "ready",
      gate: "judged",
      updatedAt: "2026-12-03T02:00:00.000Z",
    };
    expect(draftFromPull(pr, { projectId: "proj-alpha" }).status).toBe("for-review");
    expect(draftFromPull(pr, { projectId: "proj-alpha", runningOnBranch: true }).status).toBe("in-progress");

    const item: WorkItem = {
      key: "pr:owner/alpha#18",
      kind: "pull",
      title: "Add task storage",
      status: "for-review",
      reason: ["병합 준비됨", "Ready to merge"],
      projectIds: ["proj-alpha"],
      projectLabel: "Alpha",
      pull: { repo: "owner/alpha", number: 18 },
      sessions: [
        { key: "k1", id: "worker-1", remote: false, title: "Worker", running: false, state: "idle" },
        { key: "k2", id: "unverified", remote: true, remoteTarget: { kind: "remote", id: "unverified", hosts: [] }, title: "Unverified", running: false, state: "unknown" },
      ],
      decisionCount: 1,
    };
    expect(draftFromWorkItem(item)).toEqual({
      title: "Add task storage",
      projectId: "proj-alpha",
      status: "for-review",
      pulls: [{ repo: "owner/alpha", number: 18 }],
      sessions: [{ sessionId: "worker-1" }],
    });

    const linked = makeTask({
      key: "T-10",
      links: {
        sessions: [{ sessionId: "worker-1", role: "worker", by: "person" }],
        pulls: [{ repo: "owner/alpha", number: 18, by: "person" }],
        documents: [],
        urls: [],
        decisions: [],
      },
    });
    const indexes = taskLookupIndexes([linked], "host-local");
    expect(indexes.byPullKey.get("owner/alpha#18")?.key).toBe("T-10");
    expect(findTaskForSession(indexes, "worker-1", undefined, "host-local")?.key).toBe("T-10");
    expect(openPullImportCandidates([item], [linked])).toEqual([]);
    expect(openPullImportCandidates([item], []).length).toBe(1);
  });

  test("bilingual error messages have no em dashes in Korean", () => {
    const errors = [
      "conflict", "not-found", "limit-reached", "invalid-parent", "parent-depth",
      "parent-cannot-have-pulls", "parent-status-derived", "invalid-input", "file-unwritable",
    ] as const;
    for (const code of errors) {
      const [ko, en] = saveTaskErrorText(code);
      expect(ko.length).toBeGreaterThan(0);
      expect(en.length).toBeGreaterThan(0);
      expect(ko.includes("\u2014")).toBe(false);
    }
    for (const code of ["unsupported-version", "corrupted", "unsafe-path"] as const) {
      const [ko, en] = taskFileErrorText(code);
      expect(ko.length).toBeGreaterThan(0);
      expect(en.length).toBeGreaterThan(0);
      expect(ko.includes("\u2014")).toBe(false);
    }
  });
});
