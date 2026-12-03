import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import contribute from "../index.server";
import { TaskStore } from "../server/tasks";
import { boardTasks, importOpenPullTasks, saveBoardTask } from "../shared/tasks";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempPath(file = "tasks.json") {
  const dir = mkdtempSync(join(tmpdir(), "board-tasks-"));
  roots.push(dir);
  return { dir, filePath: join(dir, file) };
}

describe("TaskStore", () => {
  test("creates tasks with monotonic keys, 0o600 permissions, atomic rename, and closedAt lifecycle", () => {
    const { dir, filePath } = tempPath();
    let tick = 0;
    const times = [
      "2026-12-03T01:00:00.000Z",
      "2026-12-03T02:00:00.000Z",
      "2026-12-03T03:00:00.000Z",
      "2026-12-03T04:00:00.000Z",
    ];
    const store = new TaskStore(filePath, () => times[tick++] ?? times[times.length - 1]!);

    expect(store.list()).toEqual({ version: 1, prefix: "T", tasks: [], skippedCount: 0 });

    const first = store.save({
      title: "Build task store\u202e",
      externalNote: "Drafting schema",
      projectId: "proj-alpha",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.task.key).toBe("T-1");
    expect(first.task.title).toBe("Build task store");
    expect(first.task.status).toBe("queued");
    expect(first.task.version).toBe(1);
    expect(first.task.closedAt).toBeUndefined();

    // File permissions are 0o600 and no stray .tmp files remain.
    if (process.platform !== "win32") {
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(dir)).toEqual(["tasks.json"]);

    const second = store.save({ title: "Second task", status: "done" });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.task.key).toBe("T-2");
    expect(second.task.closedAt).toBe("2026-12-03T02:00:00.000Z");

    // Reopening clears closedAt and increments version.
    const reopened = store.save({ key: "T-2", expectedVersion: 1, status: "in-progress" });
    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    expect(reopened.task.version).toBe(2);
    expect(reopened.task.closedAt).toBeUndefined();

    // Closing sets closedAt again.
    const closed = store.save({ key: "T-2", expectedVersion: 2, status: "canceled" });
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(closed.task.closedAt).toBe("2026-12-03T04:00:00.000Z");
  });

  test("rejects stale expectedVersion with conflict and current record", () => {
    const { filePath } = tempPath();
    const store = new TaskStore(filePath, () => "2026-12-03T01:00:00.000Z");

    const created = store.save({ title: "Initial title" });
    expect(created.ok).toBe(true);

    const updated = store.save({ key: "T-1", expectedVersion: 1, title: "Updated from client A" });
    expect(updated.ok).toBe(true);

    const stale = store.save({ key: "T-1", expectedVersion: 1, title: "Stale write from client B" });
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.error).toBe("conflict");
    expect(stale.current?.title).toBe("Updated from client A");
    expect(stale.current?.version).toBe(2);
  });

  test("enforces parent/child depth 1, forbids PRs on parents, and syncs rolled-up status", () => {
    const { filePath } = tempPath();
    const store = new TaskStore(filePath, () => "2026-12-03T01:00:00.000Z");

    const parent = store.save({ title: "Epic tracker" });
    expect(parent.ok).toBe(true);

    // Child 1 created in-progress -> parent rolls up to in-progress.
    const child1 = store.save({
      title: "Implement store",
      parent: "T-1",
      status: "in-progress",
      links: { pulls: [{ repo: "owner/alpha", number: 10, by: "person" }] },
    });
    expect(child1.ok).toBe(true);

    const afterChild1 = store.list().tasks.find(t => t.key === "T-1")!;
    expect(afterChild1.status).toBe("in-progress");
    expect(afterChild1.statusBy).toBe("rule");
    expect(afterChild1.statusRule).toBe("rollup");

    // Grandchild under child1 is forbidden (depth 1).
    const grandchild = store.save({ title: "Sub-subtask", parent: "T-2" });
    expect(grandchild).toEqual({ ok: false, error: "parent-depth" });

    // Parent with children cannot add PR links or have its status directly edited.
    const parentWithPr = store.save({
      key: "T-1",
      expectedVersion: afterChild1.version,
      links: { pulls: [{ repo: "owner/alpha", number: 11, by: "person" }] },
    });
    expect(parentWithPr).toEqual({ ok: false, error: "parent-cannot-have-pulls" });

    const directStatus = store.save({
      key: "T-1",
      expectedVersion: afterChild1.version,
      status: "done",
    });
    expect(directStatus).toEqual({ ok: false, error: "parent-status-derived" });

    // Editing parent title without changing status succeeds.
    const parentRename = store.save({
      key: "T-1",
      expectedVersion: afterChild1.version,
      title: "Epic tracker renamed",
    });
    expect(parentRename.ok).toBe(true);

    // A task with a PR link cannot become a parent of a new child.
    const withPr = store.save({
      title: "Standalone PR task",
      links: { pulls: [{ repo: "owner/alpha", number: 20, by: "person" }] },
    });
    expect(withPr.ok).toBe(true);
    const childUnderPr = store.save({ title: "Invalid child", parent: "T-3" });
    expect(childUnderPr).toEqual({ ok: false, error: "parent-cannot-have-pulls" });

    // Parent-with-children cannot be nested under another task.
    const anotherTop = store.save({ title: "Another epic" });
    expect(anotherTop.ok).toBe(true);
    const latestParent = store.list().tasks.find(t => t.key === "T-1")!;
    const nestParent = store.save({ key: "T-1", expectedVersion: latestParent.version, parent: "T-4" });
    expect(nestParent).toEqual({ ok: false, error: "parent-depth" });

    // Moving child1 to done rolls parent T-1 up to done with closedAt.
    const doneChild = store.save({ key: "T-2", expectedVersion: 1, status: "done" });
    expect(doneChild.ok).toBe(true);
    const doneParent = store.list().tasks.find(t => t.key === "T-1")!;
    expect(doneParent.status).toBe("done");
    expect(doneParent.closedAt).toBe("2026-12-03T01:00:00.000Z");
  });

  test("skips individual corrupted task records without losing valid tasks or colliding keys", () => {
    const { filePath } = tempPath();
    writeFileSync(filePath, JSON.stringify({
      version: 1,
      prefix: "T",
      next: 3,
      tasks: [
        {
          key: "T-1",
          title: "Valid task 1",
          status: "queued",
          statusBy: "person",
          projectId: null,
          parent: null,
          links: { sessions: [], pulls: [], documents: [], urls: [], decisions: [] },
          version: 1,
          createdAt: "2026-12-03T01:00:00.000Z",
          updatedAt: "2026-12-03T01:00:00.000Z",
        },
        {
          key: "T-50",
          title: "", // invalid empty title
          status: "not-a-real-status",
        },
        "completely-broken-entry",
        {
          key: "T-2",
          title: "Valid task 2",
          status: "for-review",
          statusBy: "person",
          projectId: "proj-alpha",
          parent: null,
          links: { sessions: [], pulls: [], documents: [], urls: [], decisions: [] },
          version: 2,
          createdAt: "2026-12-03T01:00:00.000Z",
          updatedAt: "2026-12-03T01:30:00.000Z",
        },
      ],
    }));

    const store = new TaskStore(filePath, () => "2026-12-03T02:00:00.000Z");
    const listed = store.list();
    expect(listed.fileError).toBeUndefined();
    expect(listed.skippedCount).toBe(2);
    expect(listed.tasks.map(t => t.key)).toEqual(["T-1", "T-2"]);

    // Next generated key jumps past the corrupted entry's key T-50 so no key collides.
    const created = store.save({ title: "New task after partial recovery" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.task.key).toBe("T-51");
  });

  test("refuses to overwrite unsupported future schema versions or corrupted JSON", () => {
    const future = tempPath();
    const futureBody = JSON.stringify({ version: 2, prefix: "T", next: 5, tasks: [] });
    writeFileSync(future.filePath, futureBody);
    const futureStore = new TaskStore(future.filePath);
    expect(futureStore.list().fileError).toBe("unsupported-version");
    expect(futureStore.save({ title: "Should not overwrite" })).toEqual({ ok: false, error: "file-unwritable" });
    expect(readFileSync(future.filePath, "utf8")).toBe(futureBody);

    const corrupt = tempPath();
    writeFileSync(corrupt.filePath, "{broken json");
    const corruptStore = new TaskStore(corrupt.filePath);
    expect(corruptStore.list().fileError).toBe("corrupted");
    expect(corruptStore.save({ title: "Should not overwrite" })).toEqual({ ok: false, error: "file-unwritable" });
    expect(readFileSync(corrupt.filePath, "utf8")).toBe("{broken json");
  });

  test("rejects symbolic links on both read and write without modifying the link target", () => {
    const { dir, filePath } = tempPath();
    const outside = join(dir, "target.json");
    writeFileSync(outside, JSON.stringify({ version: 1, prefix: "T", next: 1, tasks: [] }));
    symlinkSync(outside, filePath);

    const store = new TaskStore(filePath);
    expect(store.list().fileError).toBe("unsafe-path");
    expect(store.save({ title: "Should be blocked" })).toEqual({ ok: false, error: "file-unwritable" });
    expect(readFileSync(outside, "utf8")).toBe(JSON.stringify({ version: 1, prefix: "T", next: 1, tasks: [] }));
  });

  test("imports open pull requests idempotently without duplicating already linked PRs", () => {
    const { filePath } = tempPath();
    const store = new TaskStore(filePath, () => "2026-12-03T01:00:00.000Z");

    const first = store.importOpenPulls({
      pulls: [
        {
          repo: "Owner/Alpha",
          number: 12,
          title: "Add task list\u202e",
          projectId: "proj-alpha",
          status: "for-review",
          sessions: [{ sessionId: "worker-1" }, { sessionId: "worker-1" }],
        },
        {
          repo: "owner/alpha",
          number: 13,
          title: "Fix checks",
          projectId: "proj-alpha",
          status: "in-progress",
          sessions: [],
        },
      ],
    });
    expect(first.ok).toBe(true);
    expect(first.created.map(t => t.key)).toEqual(["T-1", "T-2"]);
    expect(first.created[0]!.title).toBe("Add task list");
    expect(first.created[0]!.links.pulls).toEqual([{ repo: "owner/alpha", number: 12, by: "person" }]);
    expect(first.created[0]!.links.sessions).toHaveLength(1);
    expect(first.skippedExisting).toBe(0);

    // Re-running skips both existing PRs and creates only new ones.
    const second = store.importOpenPulls({
      pulls: [
        { repo: "owner/alpha", number: 12, title: "Add task list", projectId: "proj-alpha", status: "for-review", sessions: [] },
        { repo: "owner/alpha", number: 14, title: "Third PR", projectId: "proj-alpha", status: "in-progress", sessions: [] },
      ],
    });
    expect(second.ok).toBe(true);
    expect(second.created.map(t => t.key)).toEqual(["T-3"]);
    expect(second.skippedExisting).toBe(1);
  });

  test("server registration exposes task RPCs using tasks.json without touching scope.json", async () => {
    const root = mkdtempSync(join(tmpdir(), "board-task-rpc-"));
    roots.push(root);
    const dataDir = join(root, "plugin-data", "coordinator-board");
    mkdirSync(dataDir, { recursive: true });
    const handlers = new Map<string, (input: any, ctx: any) => Promise<any>>();
    const oldHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = root;
    try {
      contribute({
        handle(rpc: { name: string }, handler: (input: any, ctx: any) => Promise<any>) {
          handlers.set(rpc.name, handler);
        },
        registerSettings() {},
        addHook() { return () => {}; },
      } as never);
    } finally {
      if (oldHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = oldHome;
    }

    expect(handlers.has(boardTasks.name)).toBe(true);
    expect(handlers.has(saveBoardTask.name)).toBe(true);
    expect(handlers.has(importOpenPullTasks.name)).toBe(true);

    const saved = await handlers.get(saveBoardTask.name)!({ title: "RPC created task", status: "queued" }, {});
    expect(saved.ok).toBe(true);
    expect(saved.task.key).toBe("T-1");

    const listed = await handlers.get(boardTasks.name)!({}, {});
    expect(listed.tasks.map((t: any) => t.key)).toEqual(["T-1"]);

    expect(existsSync(join(dataDir, "tasks.json"))).toBe(true);
    expect(existsSync(join(dataDir, "scope.json"))).toBe(false);
  });
});
