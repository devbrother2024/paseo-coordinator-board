import { describe, expect, test } from "bun:test";
import { WORK_DONE_WINDOW_MS, buildWorkItems, groupWorkItems, resolveWorkSessionChip, workSessionChipStateLabel, type WorkItemsInput } from "../client/work-items";
import { findRemoteWorkSessionState } from "../client/tracked-session-targets";
import type { RemoteGroup } from "../client/remote-running";
import type { SessionRow } from "../shared/contract";
import type { MergeHold } from "../shared/merge-hold";
import type { PullRequestItem, PullRequestView } from "../shared/prs";
import type { ReplyEntry } from "../shared/reply-history";
import type { TaskRecord } from "../shared/tasks";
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

  test("adds independent pending session decisions to PR decision count and excludes only matchedSessionId coverage", () => {
    const readyPr = makePr({ number: 60, title: "Merge ready PR", headBranch: "feat/auth" });
    const permissionSession = makeSession({
      id: "worker-perm",
      title: "Auth worker",
      lane: "human",
      nativePending: true,
      workspacePull: { kind: "pr", repo: "owner/alpha", number: 60 },
    });

    // 1. Merge-ready PR + 1 linked session awaiting permission (no ledger cards) => 2 independent decisions.
    const withoutLedger = buildWorkItems(baseInput({
      pullRequests: prView([readyPr]),
      sessions: [permissionSession],
    }));
    expect(withoutLedger.items[0]!.status).toBe("for-review");
    expect(withoutLedger.items[0]!.decisionCount).toBe(2);

    // 2. Merge ledger card covers PR (matchedPull), NOT the session (matchedSessionId: null) => 2 decisions.
    const mergeCard = makeLedger({
      id: "merge-60",
      key: "ledger-merge-60",
      kind: "merge",
      mergeTarget: { repo: "owner/alpha", number: 60 },
      matchedPull: { repo: "owner/alpha", number: 60 },
      matchedSessionId: null,
    });
    const withMergeLedger = buildWorkItems(baseInput({
      pullRequests: prView([readyPr]),
      sessions: [permissionSession],
      trackedDecisions: { items: [mergeCard], diagnostics: [] },
    }));
    expect(withMergeLedger.items[0]!.decisionCount).toBe(2);

    // 3. Ledger card explicitly covering the session via matchedSessionId avoids double-counting it => 2 (PR + ledger).
    const sessionCoveringCard = makeLedger({
      id: "ask-60",
      key: "ledger-ask-60",
      kind: "answer",
      sessionId: "worker-perm",
      matchedSessionId: "worker-perm",
      pullTarget: { repo: "owner/alpha", number: 60 },
    });
    const withCoveredSession = buildWorkItems(baseInput({
      pullRequests: prView([readyPr]),
      sessions: [permissionSession],
      trackedDecisions: { items: [sessionCoveringCard], diagnostics: [] },
    }));
    expect(withCoveredSession.items[0]!.decisionCount).toBe(2);

    // 4. Standalone assigned session with nativePending + ledger card matching only sessionId vs matchedSessionId.
    const standalone = makeSession({
      id: "worker-solo",
      title: "Solo worker",
      lane: "human",
      nativePending: true,
      assignment: { hostId: "local", label: "Board host", assignedAt: "2026-12-03T04:00:00Z" } as SessionRow["assignment"],
    });
    const uncoveredSoloCard = makeLedger({
      id: "solo-uncovered",
      key: "ledger-solo-uncovered",
      sessionId: "worker-solo",
      matchedSessionId: null,
    });
    const coveredSoloCard = makeLedger({
      id: "solo-covered",
      key: "ledger-solo-covered",
      sessionId: "worker-solo",
      matchedSessionId: "worker-solo",
    });
    expect(buildWorkItems(baseInput({
      sessions: [standalone],
      trackedDecisions: { items: [uncoveredSoloCard], diagnostics: [] },
    })).items[0]!.decisionCount).toBe(2);
    expect(buildWorkItems(baseInput({
      sessions: [standalone],
      trackedDecisions: { items: [coveredSoloCard], diagnostics: [] },
    })).items[0]!.decisionCount).toBe(1);
  });

  test("keeps unverified multi-host remote ledger sessions unresolved instead of picking hosts[0] until lookup confirms", async () => {
    const pr = makePr({ number: 70, title: "Remote ledger PR" });
    const ledgerNoHost = makeLedger({
      id: "merge-70",
      key: "ledger-merge-70",
      kind: "merge",
      mergeTarget: { repo: "owner/alpha", number: 70 },
      matchedPull: { repo: "owner/alpha", number: 70 },
      sessionId: "worker-on-second-host",
    });
    const peerHosts = [
      { serverId: "peer-a", label: "West host", registeredLabel: "West host" },
      { serverId: "peer-b", label: "East host", registeredLabel: "East host" },
    ];

    const result = buildWorkItems(baseInput({
      pullRequests: prView([pr]),
      trackedDecisions: { items: [ledgerNoHost], diagnostics: [] },
      peerHosts,
    }));

    const chip = result.items[0]!.sessions[0]!;
    expect(chip.id).toBe("worker-on-second-host");
    // Must NOT point at peer-a (hosts[0]) before lookup confirms the host.
    expect(chip.serverId).toBeUndefined();
    expect(chip.remote).toBe(true);
    expect(chip.remoteTarget?.hosts.map(h => h.serverId)).toEqual(["peer-a", "peer-b"]);

    // Lookup finds the non-running session on the second host (peer-b) and resolves the chip cleanly.
    // Because remote lookup only reports running vs non-running, non-running must stay "unknown" (never mislabeled "idle").
    const match = await findRemoteWorkSessionState(chip.remoteTarget!, async (host, id) =>
      host === "peer-b" && id === "worker-on-second-host" ? { running: false } : null,
    );
    expect(match).toEqual({ host: peerHosts[1]!, running: false });
    const resolved = resolveWorkSessionChip(chip, match!);
    expect(resolved.serverId).toBe("peer-b");
    expect(resolved.hostLabel).toBe("East host");
    expect(resolved.remoteTarget).toBeUndefined();
    expect(resolved.state).toBe("unknown");
    expect(workSessionChipStateLabel(resolved.state)).toEqual(["상태 미확인", "Status unknown"]);

    const resolvedRunning = resolveWorkSessionChip(chip, { host: peerHosts[1]!, running: true });
    expect(resolvedRunning.state).toBe("running");
    expect(workSessionChipStateLabel(resolvedRunning.state)).toEqual(["진행 중", "Running"]);

    // Ambiguous (found on both hosts) or missing returns undefined so navigation stays disabled.
    const ambiguous = await findRemoteWorkSessionState(chip.remoteTarget!, async () => ({ running: false }));
    expect(ambiguous).toBeUndefined();
    const missing = await findRemoteWorkSessionState(chip.remoteTarget!, async () => null);
    expect(missing).toBeUndefined();

    // When uniquely running in peers on the second host, buildWorkItems links directly to peer-b.
    const runningOnSecond = buildWorkItems(baseInput({
      pullRequests: prView([pr]),
      trackedDecisions: { items: [ledgerNoHost], diagnostics: [] },
      peerHosts,
      peers: [{
        host: { serverId: "peer-b", label: "East host" },
        rows: [{
          sessionId: "worker-on-second-host",
          projectId: "proj-alpha",
          title: "Second host runner",
        } as RemoteGroup["rows"][number]],
      }],
    }));
    const directChip = runningOnSecond.items[0]!.sessions[0]!;
    expect(directChip.serverId).toBe("peer-b");
    expect(directChip.hostLabel).toBe("East host");
    expect(directChip.remoteTarget).toBeUndefined();
    expect(directChip.running).toBe(true);
  });

  test("does not duplicate remote assigned snapshot sessions already linked as PR owner or ledger session", () => {
    const prOwned = makePr({
      number: 80,
      title: "PR owned by remote snapshot session",
      headBranch: "feat/remote-owner",
      judgment: {
        verdict: "ready",
        reason: "Looks good",
        at: "2026-12-03T05:10:00Z",
        ownerSessionId: "remote-assigned-owner",
        ownerSessionHost: "peer-a",
      },
    });
    const prLedger = makePr({
      number: 81,
      title: "PR linked via remote ledger session",
      headBranch: "feat/remote-ledger",
    });
    const remoteOwnerSession = makeSession({
      id: "remote-assigned-owner",
      serverId: "peer-a",
      title: "Remote owner worker",
      lane: "review",
      assignment: { hostId: "peer-a", label: "West host", assignedAt: "2026-12-03T04:00:00Z" } as SessionRow["assignment"],
    });
    const remoteLedgerSession = makeSession({
      id: "remote-assigned-ledger",
      serverId: "peer-b",
      title: "Remote ledger worker",
      lane: "review",
      assignment: { hostId: "peer-b", label: "East host", assignedAt: "2026-12-03T04:10:00Z" } as SessionRow["assignment"],
    });
    const unrelatedRemoteSession = makeSession({
      id: "remote-assigned-solo",
      serverId: "peer-a",
      title: "Standalone remote worker",
      lane: "running",
      assignment: { hostId: "peer-a", label: "West host", assignedAt: "2026-12-03T04:20:00Z" } as SessionRow["assignment"],
    });
    const ledgerCard = makeLedger({
      id: "merge-81",
      key: "ledger-merge-81",
      kind: "merge",
      mergeTarget: { repo: "owner/alpha", number: 81 },
      matchedPull: { repo: "owner/alpha", number: 81 },
      sessionId: "remote-assigned-ledger",
      sessionHost: "peer-b",
    });
    const peerHosts = [
      { serverId: "peer-a", label: "West host", registeredLabel: "West host" },
      { serverId: "peer-b", label: "East host", registeredLabel: "East host" },
    ];

    const result = buildWorkItems(baseInput({
      pullRequests: prView([prOwned, prLedger]),
      sessions: [remoteOwnerSession, remoteLedgerSession, unrelatedRemoteSession],
      trackedDecisions: { items: [ledgerCard], diagnostics: [] },
      peerHosts,
    }));

    // Only 3 items total: PR #80, PR #81, and the unrelated standalone remote worker (zero duplicates).
    expect(result.totalCount).toBe(3);
    expect(result.items.map(i => i.key).sort()).toEqual([
      "pr:owner/alpha#80",
      "pr:owner/alpha#81",
      "session:[\"peer-a\",\"remote-assigned-solo\"]",
    ]);

    const ownedItem = result.items.find(i => i.pull?.number === 80)!;
    expect(ownedItem.sessions.map(s => s.id)).toEqual(["remote-assigned-owner"]);
    expect(ownedItem.sessions[0]!.title).toBe("Remote owner worker");

    const ledgerItem = result.items.find(i => i.pull?.number === 81)!;
    expect(ledgerItem.sessions.map(s => s.id)).toEqual(["remote-assigned-ledger"]);
    expect(ledgerItem.sessions[0]!.title).toBe("Remote ledger worker");
  });

  test("keeps merge-ready PR in for-review when running owner, ledger, or remote snapshot session lacks workspacePull (branch-unknown)", () => {
    const prOwner = makePr({
      number: 90,
      title: "Owner running without workspacePull",
      headBranch: "feat/owner-unknown",
      judgment: {
        verdict: "ready",
        reason: "Verified",
        at: "2026-12-03T05:10:00Z",
        ownerSessionId: "owner-no-ws",
      },
    });
    const prLedger = makePr({
      number: 91,
      title: "Ledger session running without workspacePull",
      headBranch: "feat/ledger-unknown",
    });
    const prRemote = makePr({
      number: 92,
      title: "Remote snapshot session running without workspacePull",
      headBranch: "feat/remote-unknown",
    });
    const ownerRunningNoWs = makeSession({
      id: "owner-no-ws",
      title: "Running owner without workspace",
      status: "running",
      lane: "running",
    });
    const ledgerRunningNoWs = makeSession({
      id: "ledger-no-ws",
      title: "Running ledger worker without workspace",
      status: "running",
      lane: "running",
    });
    const remoteRunningNoWs = makeSession({
      id: "remote-no-ws",
      serverId: "peer-a",
      title: "Running remote worker without workspace",
      status: "running",
      lane: "running",
    });
    const localLedgerCard = makeLedger({
      id: "merge-91",
      key: "ledger-merge-91",
      kind: "merge",
      mergeTarget: { repo: "owner/alpha", number: 91 },
      matchedPull: { repo: "owner/alpha", number: 91 },
      sessionId: "ledger-no-ws",
    });
    const remoteLedgerCard = makeLedger({
      id: "merge-92",
      key: "ledger-merge-92",
      kind: "merge",
      mergeTarget: { repo: "owner/alpha", number: 92 },
      matchedPull: { repo: "owner/alpha", number: 92 },
      sessionId: "remote-no-ws",
      sessionHost: "peer-a",
    });
    const holds = new Map<string, MergeHold>([
      ["owner/alpha#90", "branch-unknown"],
      ["owner/alpha#91", "branch-unknown"],
      ["owner/alpha#92", "branch-unknown"],
    ]);
    const peerHosts = [
      { serverId: "peer-a", label: "West host", registeredLabel: "West host" },
    ];

    const result = buildWorkItems(baseInput({
      pullRequests: prView([prOwner, prLedger, prRemote]),
      holds,
      sessions: [ownerRunningNoWs, ledgerRunningNoWs, remoteRunningNoWs],
      trackedDecisions: { items: [localLedgerCard, remoteLedgerCard], diagnostics: [] },
      peerHosts,
    }));

    for (const number of [90, 91, 92]) {
      const item = result.items.find(i => i.pull?.number === number)!;
      expect(item.status).toBe("for-review");
      expect(item.decisionCount).toBe(1);
    }

    // By contrast, a positive workspacePull match on the same PR branch moves it to in-progress.
    const onBranch = buildWorkItems(baseInput({
      pullRequests: prView([prOwner]),
      sessions: [{
        ...ownerRunningNoWs,
        workspacePull: { kind: "branch", repo: "owner/alpha", branch: "feat/owner-unknown" },
      }],
    }));
    expect(onBranch.items[0]!.status).toBe("in-progress");
    expect(onBranch.items[0]!.decisionCount).toBe(0);
  });

  test("merges saved tasks with discovered PRs and sessions without duplication and preserves parent rollups", () => {
    const prOpen = makePr({
      number: 101,
      title: "Ship task persistence",
      headBranch: "feat/tasks",
      lane: "review",
      reason: "ready",
      gate: "judged",
    });
    const prUncovered = makePr({
      number: 102,
      title: "Unlinked open PR",
      headBranch: "feat/unlinked",
      lane: "progress",
      reason: "checks-pending",
    });
    const branchSession = makeSession({
      id: "worker-pr-101",
      title: "PR 101 worker",
      status: "idle",
      lane: "idle",
      workspacePull: { kind: "branch", repo: "owner/alpha", branch: "feat/tasks" },
      assignment: { hostId: "host-a", label: "Main host", reason: "local" },
    });
    const standaloneSession = makeSession({
      id: "worker-linked-only",
      title: "Standalone linked worker",
      status: "running",
      lane: "running",
      assignment: { hostId: "host-a", label: "Main host", reason: "local" },
    });

    const tasks: TaskRecord[] = [
      {
        key: "T-1",
        title: "Task tracker epic",
        description: "",
        externalNote: "Tracking PR-2 work",
        internalNote: "",
        status: "queued",
        statusBy: "rule",
        statusRule: "rollup",
        projectId: "proj-alpha",
        parent: null,
        tags: [],
        links: { sessions: [], pulls: [], documents: [], urls: [], decisions: [] },
        dismissed: [],
        version: 1,
        createdAt: "2026-12-03T01:00:00Z",
        updatedAt: "2026-12-03T01:00:00Z",
      },
      {
        key: "T-2",
        title: "Storage child task",
        description: "",
        externalNote: "Ready for review",
        internalNote: "",
        status: "for-review",
        statusBy: "person",
        projectId: "proj-alpha",
        parent: "T-1",
        tags: [],
        links: {
          sessions: [],
          pulls: [{ repo: "owner/alpha", number: 101, by: "person" }],
          documents: [],
          urls: [],
          decisions: [],
        },
        dismissed: [],
        version: 1,
        createdAt: "2026-12-03T01:10:00Z",
        updatedAt: "2026-12-03T01:10:00Z",
      },
      {
        key: "T-3",
        title: "Done sibling task",
        description: "",
        externalNote: "",
        internalNote: "",
        status: "done",
        statusBy: "person",
        projectId: "proj-alpha",
        parent: "T-1",
        tags: [],
        links: { sessions: [], pulls: [], documents: [], urls: [], decisions: [] },
        dismissed: [],
        version: 1,
        createdAt: "2026-12-03T01:05:00Z",
        updatedAt: "2026-12-03T01:05:00Z",
      },
      {
        key: "T-4",
        title: "Linked session task",
        description: "",
        externalNote: "",
        internalNote: "",
        status: "in-progress",
        statusBy: "person",
        projectId: "proj-alpha",
        parent: null,
        tags: [],
        links: {
          sessions: [
            { sessionId: "worker-linked-only", role: "worker", by: "person" },
            { sessionId: "archived-session", role: "worker", by: "person" },
          ],
          pulls: [],
          documents: [],
          urls: [],
          decisions: [],
        },
        dismissed: [],
        version: 1,
        createdAt: "2026-12-03T01:20:00Z",
        updatedAt: "2026-12-03T01:20:00Z",
      },
    ];

    const result = buildWorkItems(baseInput({
      pullRequests: prView([prOpen, prUncovered]),
      sessions: [branchSession, standaloneSession],
      tasks,
    }));

    // Top-level items: T-1 (parent), T-4 (session task), and uncovered PR #102.
    // PR #101 is covered by child T-2 and worker-linked-only is covered by T-4 -> no duplicates!
    expect(result.totalCount).toBe(3);
    expect(result.items.map(i => i.key).sort()).toEqual([
      "pr:owner/alpha#102",
      "task:T-1",
      "task:T-4",
    ]);

    const epic = result.items.find(i => i.key === "task:T-1")!;
    expect(epic.status).toBe("for-review");
    expect(epic.rollup).toEqual({ status: "for-review", done: 1, total: 2 });
    expect(epic.children?.map(c => c.taskKey)).toEqual(["T-2", "T-3"]);

    const childWithPr = epic.children!.find(c => c.taskKey === "T-2")!;
    expect(childWithPr.decisionCount).toBe(1);
    expect(childWithPr.sessions.map(s => s.id)).toEqual(["worker-pr-101"]);

    const sessionTask = result.items.find(i => i.key === "task:T-4")!;
    const archivedChip = sessionTask.sessions.find(s => s.id === "archived-session")!;
    expect(archivedChip.unavailable).toBe(true);
    expect(archivedChip.state).toBe("unknown");
  });

  test("keeps parent task visible under project filter when a child matches", () => {
    const tasks: TaskRecord[] = [
      {
        key: "T-1",
        title: "Host-wide epic",
        description: "",
        externalNote: "",
        internalNote: "",
        status: "queued",
        statusBy: "rule",
        statusRule: "rollup",
        projectId: null,
        parent: null,
        tags: [],
        links: { sessions: [], pulls: [], documents: [], urls: [], decisions: [] },
        dismissed: [],
        version: 1,
        createdAt: "2026-12-03T01:00:00Z",
        updatedAt: "2026-12-03T01:00:00Z",
      },
      {
        key: "T-2",
        title: "Beta child",
        description: "",
        externalNote: "",
        internalNote: "",
        status: "in-progress",
        statusBy: "person",
        projectId: "proj-beta",
        parent: "T-1",
        tags: [],
        links: { sessions: [], pulls: [], documents: [], urls: [], decisions: [] },
        dismissed: [],
        version: 1,
        createdAt: "2026-12-03T01:05:00Z",
        updatedAt: "2026-12-03T01:05:00Z",
      },
      {
        key: "T-3",
        title: "Alpha child",
        description: "",
        externalNote: "",
        internalNote: "",
        status: "done",
        statusBy: "person",
        projectId: "proj-alpha",
        parent: "T-1",
        tags: [],
        links: { sessions: [], pulls: [], documents: [], urls: [], decisions: [] },
        dismissed: [],
        version: 1,
        createdAt: "2026-12-03T01:06:00Z",
        updatedAt: "2026-12-03T01:06:00Z",
      },
    ];

    const filtered = buildWorkItems(baseInput({
      tasks,
      inFilter: id => id === "proj-beta",
    }));
    expect(filtered.items).toHaveLength(1);
    expect(filtered.items[0]!.taskKey).toBe("T-1");
    expect(filtered.items[0]!.rollup).toEqual({ status: "in-progress", done: 1, total: 2 });
    expect(filtered.items[0]!.children?.map(c => c.taskKey)).toEqual(["T-2"]);
  });
});
