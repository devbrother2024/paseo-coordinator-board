import { describe, expect, test } from "bun:test";
import {
  WORK_STATUS_LIST_ORDER,
  WORK_STATUS_META,
  combineWorkStatus,
  pullWorkStatus,
  sessionWorkStatus,
  settledPullWorkStatus,
  workStatuses,
  type PullStatusInput,
} from "../shared/work-status";

const basePr = (overrides: Partial<PullStatusInput> = {}): PullStatusInput => ({
  lane: "review",
  reason: "ready",
  ...overrides,
});

describe("work-status", () => {
  test("WORK_STATUS_META and order cover all 5 statuses cleanly", () => {
    expect([...workStatuses]).toEqual(["queued", "in-progress", "for-review", "done", "canceled"]);
    expect([...WORK_STATUS_LIST_ORDER]).toEqual(["in-progress", "for-review", "queued", "done", "canceled"]);
    for (const status of workStatuses) {
      const meta = WORK_STATUS_META[status];
      expect(meta.label[0].length).toBeGreaterThan(0);
      expect(meta.label[1].length).toBeGreaterThan(0);
      expect(meta.description[0].length).toBeGreaterThan(0);
      expect(meta.description[1].length).toBeGreaterThan(0);
      // Korean strings must not use em dashes.
      expect(meta.label[0]).not.toContain("—");
      expect(meta.description[0]).not.toContain("—");
    }
  });

  test("pullWorkStatus maps every reason, gate, hold, and running branch", () => {
    // Ready PRs and coordinator gates
    const ready = pullWorkStatus(basePr());
    expect(ready.status).toBe("for-review");
    expect(ready.blocked).toBeUndefined();

    for (const gate of ["awaiting", "stale", "in-progress"] as const) {
      const active = pullWorkStatus(basePr({ lane: "progress", gate }));
      expect(active.status).toBe("in-progress");
      expect(active.blocked).toBeUndefined();
    }

    for (const gate of ["needs-changes", "blocked", "change-requested"] as const) {
      expect(pullWorkStatus(basePr({ lane: "progress", gate }))).toMatchObject({
        status: "in-progress",
        blocked: true,
      });
    }

    // Running session on the PR branch overrides ready/review-required back to in-progress
    const heldRunning = pullWorkStatus(basePr(), { hold: "running" });
    expect(heldRunning.status).toBe("in-progress");
    expect(heldRunning.blocked).toBeUndefined();

    const branchRunning = pullWorkStatus(basePr(), { runningOnBranch: true });
    expect(branchRunning.status).toBe("in-progress");
    expect(branchRunning.blocked).toBeUndefined();

    // Holds other than "running" (elsewhere, branch-unknown, unverified) keep ready PRs in for-review
    expect(pullWorkStatus(basePr(), { hold: "elsewhere" }).status).toBe("for-review");
    expect(pullWorkStatus(basePr(), { hold: "branch-unknown" }).status).toBe("for-review");
    expect(pullWorkStatus(basePr(), { hold: "unverified" }).status).toBe("for-review");

    // Review required (after checks pass) goes to for-review unless branch session is running
    const reviewReq = pullWorkStatus(basePr({ lane: "review", reason: "review-required" }));
    expect(reviewReq.status).toBe("for-review");
    expect(reviewReq.blocked).toBeUndefined();
    expect(pullWorkStatus(basePr({ lane: "review", reason: "review-required" }), { runningOnBranch: true }).status).toBe("in-progress");

    // Active non-blocked PR reasons stay in-progress without blocked flag
    for (const reason of ["draft", "checks-pending", "computing", "auto-merge"] as const) {
      const sig = pullWorkStatus(basePr({ lane: "progress", reason }));
      expect(sig.status).toBe("in-progress");
      expect(sig.blocked).toBeUndefined();
    }

    // CI failures, conflicts, requested changes, and blocked PRs stay in-progress + blocked (never for-review)
    for (const reason of ["checks-failed", "conflict", "changes-requested", "blocked"] as const) {
      expect(pullWorkStatus(basePr({ lane: "review", reason }))).toMatchObject({
        status: "in-progress",
        blocked: true,
      });
    }

    // Unknown status preserves fallbackStatus (default in-progress) and flags blocked
    const unknownDefault = pullWorkStatus(basePr({ lane: "review", reason: "unknown", detail: "merge-state" }));
    expect(unknownDefault.status).toBe("in-progress");
    expect(unknownDefault.blocked).toBe(true);
    expect(unknownDefault.reason[0]).toContain("알 수 없는 병합 상태");

    const unknownFallback = pullWorkStatus(
      basePr({ lane: "review", reason: "unknown", detail: undefined }),
      { fallbackStatus: "queued" },
    );
    expect(unknownFallback.status).toBe("queued");
    expect(unknownFallback.blocked).toBe(true);
  });

  test("settledPullWorkStatus maps MERGED and CLOSED", () => {
    const merged = settledPullWorkStatus("MERGED");
    expect(merged.status).toBe("done");
    expect(merged.blocked).toBeUndefined();

    const closed = settledPullWorkStatus("CLOSED");
    expect(closed.status).toBe("canceled");
    expect(closed.blocked).toBeUndefined();
  });

  test("sessionWorkStatus maps lanes, permissions, and errors", () => {
    const native = sessionWorkStatus({ lane: "running", nativePending: true });
    expect(native.status).toBe("for-review");
    expect(native.blocked).toBeUndefined();

    const human = sessionWorkStatus({ lane: "human" });
    expect(human.status).toBe("for-review");
    expect(human.blocked).toBeUndefined();

    const done = sessionWorkStatus({ lane: "done" });
    expect(done.status).toBe("done");
    expect(done.blocked).toBeUndefined();

    const running = sessionWorkStatus({ lane: "running" });
    expect(running.status).toBe("in-progress");
    expect(running.blocked).toBeUndefined();

    const review = sessionWorkStatus({ lane: "review" });
    expect(review.status).toBe("for-review");
    expect(review.blocked).toBeUndefined();

    expect(sessionWorkStatus({ lane: "review", stoppedOnError: true })).toMatchObject({ status: "in-progress", blocked: true });

    const idle = sessionWorkStatus({ lane: "idle" });
    expect(idle.status).toBe("queued");
    expect(idle.blocked).toBeUndefined();

    const unknown = sessionWorkStatus({ lane: "unknown" });
    expect(unknown.status).toBe("in-progress");
    expect(unknown.blocked).toBeUndefined();
  });

  test("combineWorkStatus lifts to for-review on human turn or decision card", () => {
    const draft = pullWorkStatus(basePr({ lane: "progress", reason: "draft" }));
    expect(combineWorkStatus(draft, [{ lane: "running" }])).toEqual(draft);
    expect(combineWorkStatus(draft, [{ lane: "review" }])).toEqual(draft);
    expect(combineWorkStatus(draft, [{ lane: "running", nativePending: true }]).status).toBe("for-review");
    expect(combineWorkStatus(draft, [{ lane: "human" }]).status).toBe("for-review");
    expect(combineWorkStatus(draft, [{ lane: "running" }], { hasDecisionCard: true }).status).toBe("for-review");

    // Ready PR stays with its PR reason when already for-review
    const ready = pullWorkStatus(basePr());
    expect(combineWorkStatus(ready, [{ lane: "review" }], { hasDecisionCard: true })).toEqual(ready);
  });
});
