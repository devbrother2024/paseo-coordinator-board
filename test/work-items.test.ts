import { describe, expect, test } from "bun:test";
import { WORK_DONE_WINDOW_MS, buildWorkItems, groupWorkItems, type WorkItemsInput } from "../client/work-items";
import type { RemoteGroup } from "../client/remote-running";
import type { SessionRow } from "../shared/contract";
import type { MergeHold } from "../shared/merge-hold";
import type { PullRequestItem, PullRequestView } from "../shared/prs";
import type { ReplyEntry } from "../shared/reply-history";
import { trackedDecisionSchema } from "../shared/tracked-decisions";

const NOW = Date.parse("2026-12-03T06:00:00Z");

const PROJECT_NAMES: Record<string, string> = {
  "proj-alpha": "Alpha",
  "proj-beta": "Beta",
};

const projectName = (id: string | null) => (id ? PROJECT_NAMES[id] ?? id : "Host-wide");
const allProjects = () => true;

const prView = (items: PullRequestItem[]): PullRequestView => ({
  items,
  issues: [],
});

const makePr = (overrides: Partial<PullRequestItem> = {}): PullRequestItem => ({
  repo: "owner/alpha",
  headRepo: "owner/alpha",
  number: 10,
  title: "Add caching layer",
  url: "https://github.com/owner/alpha/pull/10",
  headBranch: "feat/cache",
  headSha: "1".repeat(40),
  baseBranch: "main",
  updatedAt: "2026-12-03T05:00:00Z",
  projectIds: ["proj-alpha"],
  lane: "review",
  reason: "ready",
  ...overrides,
});

const makeSession = (overrides: Partial<SessionRow> = {}): SessionRow => ({
  id: "worker-1",
  projectId: "proj-alpha",
  projectTitle: "Alpha",
  title: "Cache worker",
  status: "idle",
  lane: "review",
  nativePending: false,
  ...overrides,
} as SessionRow);

const makeLedger = (overrides: Record<string, unknown>) => trackedDecisionSchema.parse({
  source: "ledger",
  id: "dec-1",
  key: "ledger-dec-1",
  projectId: "proj-alpha",
  title: "Approve rollout",
  kind: "approve",
  fingerprint: "b".repeat(64),
  matchedSessionId: null,
  matchedPull: null,
  ...overrides,
});

const makeReply = (overrides: Partial<ReplyEntry>): ReplyEntry => ({
  key: "reply-1",
  status: "recorded",
  title: "Shipped PR",
  projectId: "proj-alpha",
  at: new Date(NOW - 60_000).toISOString(),
  ...overrides,
});

const baseInput = (overrides: Partial<WorkItemsInput> = {}): WorkItemsInput => ({
  sessions: [],
  notes: {},
  coordinator: "coord-1",
  hostId: "local-host",
  hostLabel: "Board host",
  folders: {},
  inFilter: allProjects,
  projectName,
  now: NOW,
  ...overrides,
});

describe("buildWorkItems", () => {
  test("deduplicates open PRs across projects and links local, remote, judged, and ledger sessions", () => {
    const pr = makePr({
      projectIds: ["proj-alpha", "proj-beta"],
      judgment: {
        verdict: "ready",
        reason: "Verified tests and diff",
        at: "2026-12-03T05:10:00Z",
        ownerSessionId: "worker-judged",
        ownerSessionHost: "peer-a",
      },
    });
    const localMatching = makeSession({
      id: "worker-local",
      title: "Local branch worker",
      lane: "review",
      workspacePull: { kind: "pr", repo: "owner/alpha", number: 10 },
    });
    const ledgerRemote = makeLedger({
      id: "merge-10",
      key: "ledger-merge-10",
      kind: "merge",
      mergeTarget: { repo: "owner/alpha", number: 10 },
      matchedPull: { repo: "owner/alpha", number: 10 },
      sessionId: "worker-ledger",
      sessionHost: "peer-b",
    });
    const peers: RemoteGroup[] = [{
      host: { serverId: "peer-a", label: "West host" },
      rows: [{
        sessionId: "worker-remote-branch",
        projectId: "proj-alpha",
        title: "Remote runner",
        workspacePull: { kind: "branch", repo: "owner/alpha", branch: "feat/cache" },
      } as RemoteGroup["rows"][number]],
    }];
    const peerHosts = [
      { serverId: "peer-a", label: "West host", registeredLabel: "West host" },
      { serverId: "peer-b", label: "East host", registeredLabel: "East host" },
    ];

    const result = buildWorkItems(baseInput({
      pullRequests: prView([pr, { ...pr }]),
      holds: new Map<string, MergeHold>(),
      sessions: [localMatching],
      trackedDecisions: { items: [ledgerRemote], diagnostics: [] },
      peers,
      peerHosts,
    }));

    expect(result.totalCount).toBe(1);
    expect(result.items).toHaveLength(1);
    const item = result.items[0]!;
    expect(item.kind).toBe("pull");
    // Remote peer running on this PR's branch moves a ready PR to in-progress.
    expect(item.status).toBe("in-progress");
    expect(item.decisionCount).toBe(0);
    expect(item.sessions.map(s => s.id)).toEqual([
      "worker-local",
      "worker-remote-branch",
      "worker-judged",
      "worker-ledger",
    ]);
    expect(item.projectLabel).toBe("Alpha");
  });

  test("counts active decisions without double counting ledger merge cards and lifts draft PRs on non-merge decisions", () => {
    const readyPr = makePr({ number: 11, title: "Ready PR" });
    const draftPr = makePr({ number: 12, title: "Draft PR", headBranch: "feat/draft", lane: "progress", reason: "draft" });
    const mergeCard = makeLedger({
      id: "merge-11",
      key: "ledger-merge-11",
      kind: "merge",
      mergeTarget: { repo: "owner/alpha", number: 11 },
      matchedPull: { repo: "owner/alpha", number: 11 },
    });
    const waitingMergeCard = makeLedger({
      id: "merge-12",
      key: "ledger-merge-12",
      kind: "merge",
      mergeTarget: { repo: "owner/alpha", number: 12 },
      matchedPull: null,
    });
    const questionCard = makeLedger({
      id: "ask-12",
      key: "ledger-ask-12",
      kind: "answer",
      pullTarget: { repo: "owner/alpha", number: 12 },
    });

    const result = buildWorkItems(baseInput({
      pullRequests: prView([readyPr, draftPr]),
      trackedDecisions: { items: [mergeCard, waitingMergeCard, questionCard], diagnostics: [] },
    }));

    const readyItem = result.items.find(i => i.pull?.number === 11)!;
    expect(readyItem.status).toBe("for-review");
    expect(readyItem.decisionCount).toBe(1);

    const draftItem = result.items.find(i => i.pull?.number === 12)!;
    // Active non-merge decision card lifts the draft PR to for-review, and waiting merge card is not counted.
    expect(draftItem.status).toBe("for-review");
    expect(draftItem.decisionCount).toBe(1);
  });

  test("includes assigned work sessions without an open PR, excludes coordinator and PR-covered sessions", () => {
    const pr = makePr({ number: 20, headBranch: "feat/covered" });
    const covered = makeSession({
      id: "worker-covered",
      title: "Covered worker",
      assignment: { hostId: "local", label: "Board host", assignedAt: "2026-12-03T04:00:00Z" } as SessionRow["assignment"],
      workspacePull: { kind: "branch", repo: "owner/alpha", branch: "feat/covered" },
    });
    const standalone = makeSession({
      id: "worker-standalone",
      title: "Standalone assigned worker",
      lane: "running",
      assignment: { hostId: "local", label: "Board host", assignedAt: "2026-12-03T04:30:00Z" } as SessionRow["assignment"],
      workspacePull: { kind: "pr", repo: "owner/alpha", number: 99 },
    });
    const coordinator = makeSession({
      id: "coord-1",
      title: "Coordinator",
      lane: "idle",
      assignment: { hostId: "local", label: "Board host", assignedAt: "2026-12-03T03:00:00Z" } as SessionRow["assignment"],
    });
    const unassigned = makeSession({
      id: "worker-unassigned",
      title: "Ad-hoc chat",
      lane: "idle",
    });

    const result = buildWorkItems(baseInput({
      pullRequests: prView([pr]),
      sessions: [covered, standalone, coordinator, unassigned],
    }));

    expect(result.items.map(i => i.kind)).toEqual(["pull", "session"]);
    expect(result.items[0]!.pull).toEqual({ repo: "owner/alpha", number: 20 });
    expect(result.items[0]!.sessions.map(s => s.id)).toEqual(["worker-covered"]);

    const sessionItem = result.items[1]!;
    expect(sessionItem.kind).toBe("session");
    expect(sessionItem.status).toBe("in-progress");
    expect(sessionItem.sessions.map(s => s.id)).toEqual(["worker-standalone"]);
    expect(sessionItem.pull).toEqual({
      repo: "owner/alpha",
      number: 99,
    });
  });

  test("includes recently merged/closed PRs within 7 days, excludes stale or still-open PRs, prefers MERGED", () => {
    const stillOpen = makePr({ number: 30, title: "Still open" });
    const recentMerged = makeReply({
      key: "hist-1",
      projectId: "proj-alpha",
      title: "Shipped PR",
      at: new Date(NOW - 2 * 60 * 60 * 1000).toISOString(),
      pullMerge: { repo: "owner/alpha", number: 31, mergeCommit: "2".repeat(40), mergedAt: new Date(NOW - 2 * 60 * 60 * 1000).toISOString() } as ReplyEntry["pullMerge"],
    });
    const duplicateClosedNewer = makeReply({
      key: "hist-2",
      projectId: "proj-alpha",
      title: "Shipped PR (closed event)",
      at: new Date(NOW - 1 * 60 * 60 * 1000).toISOString(),
      pullSettled: { repo: "owner/alpha", number: 31, state: "CLOSED" },
    });
    const recentClosed = makeReply({
      key: "hist-3",
      projectId: "proj-beta",
      title: "Abandoned PR",
      at: new Date(NOW - 24 * 60 * 60 * 1000).toISOString(),
      pullSettled: { repo: "owner/beta", number: 32, state: "CLOSED" },
    });
    const tooOld = makeReply({
      key: "hist-4",
      projectId: "proj-alpha",
      title: "Old PR",
      at: new Date(NOW - WORK_DONE_WINDOW_MS - 1000).toISOString(),
      pullMerge: { repo: "owner/alpha", number: 33, mergeCommit: "3".repeat(40), mergedAt: new Date(NOW - WORK_DONE_WINDOW_MS - 1000).toISOString() } as ReplyEntry["pullMerge"],
    });
    const openHistory = makeReply({
      key: "hist-5",
      projectId: "proj-alpha",
      title: "Still open history",
      at: new Date(NOW - 1000).toISOString(),
      pullSettled: { repo: "owner/alpha", number: 30, state: "CLOSED" },
    });

    const result = buildWorkItems(baseInput({
      pullRequests: prView([stillOpen]),
      replyHistory: [recentMerged, duplicateClosedNewer, recentClosed, tooOld, openHistory],
    }));

    const settled = result.items.filter(i => i.kind === "settled");
    expect(settled).toHaveLength(2);
    const pr31 = settled.find(i => i.pull?.number === 31)!;
    expect(pr31.status).toBe("done");
    const pr32 = settled.find(i => i.pull?.number === 32)!;
    expect(pr32.status).toBe("canceled");
  });

  test("applies project filters while preserving totalCount for empty-state handling", () => {
    const alphaPr = makePr({ number: 40, projectIds: ["proj-alpha"] });
    const betaPr = makePr({ repo: "owner/beta", headRepo: "owner/beta", number: 41, projectIds: ["proj-beta"] });

    const filtered = buildWorkItems(baseInput({
      pullRequests: prView([alphaPr, betaPr]),
      inFilter: id => id === "proj-alpha",
    }));
    expect(filtered.totalCount).toBe(2);
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0]!.pull?.number).toBe(40);

    const noneMatched = buildWorkItems(baseInput({
      pullRequests: prView([alphaPr]),
      inFilter: id => id === "proj-beta",
    }));
    expect(noneMatched.totalCount).toBe(1);
    expect(noneMatched.items).toHaveLength(0);
  });

  test("groupWorkItems orders statuses, defaults, and rows", () => {
    const blockedPr = makePr({ number: 50, title: "Blocked PR", lane: "review", reason: "checks-failed", updatedAt: "2026-12-03T01:00:00Z" });
    const newerInProgress = makePr({ number: 51, title: "Draft PR", lane: "progress", reason: "draft", updatedAt: "2026-12-03T05:00:00Z" });
    const readyPr = makePr({ number: 52, title: "Ready PR", lane: "review", reason: "ready", updatedAt: "2026-12-03T02:00:00Z" });
    const queuedSession = makeSession({
      id: "worker-queued",
      title: "Queued task",
      lane: "idle",
      assignment: { hostId: "local", label: "Board host", assignedAt: "2026-12-03T04:00:00Z" } as SessionRow["assignment"],
    });
    const mergedEntry = makeReply({
      key: "hist-53",
      projectId: "proj-alpha",
      title: "Done PR",
      at: new Date(NOW - 1000).toISOString(),
      pullMerge: { repo: "owner/alpha", number: 53, mergeCommit: "4".repeat(40), mergedAt: new Date(NOW - 1000).toISOString() } as ReplyEntry["pullMerge"],
    });

    const { items } = buildWorkItems(baseInput({
      pullRequests: prView([newerInProgress, blockedPr, readyPr]),
      sessions: [queuedSession],
      replyHistory: [mergedEntry],
    }));

    const groups = groupWorkItems(items);
    expect(groups.map(g => g.status)).toEqual(["in-progress", "for-review", "queued", "done"]);
    expect(groups.find(g => g.status === "in-progress")!.defaultExpanded).toBe(true);
    expect(groups.find(g => g.status === "done")!.defaultExpanded).toBe(false);

    // Within in-progress, blocked items come before unblocked items even when older.
    const inProgress = groups.find(g => g.status === "in-progress")!.items;
    expect(inProgress.map(i => i.pull?.number)).toEqual([50, 51]);
  });
});
