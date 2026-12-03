import type { Note, SessionRow } from "../shared/contract";
import { displayLane } from "../shared/decision-count";
import type { MergeHold } from "../shared/merge-hold";
import { placeMergeCards } from "../shared/merge-card-place";
import type { ProjectFolders } from "../shared/project-folders";
import type { PullRequestItem, PullRequestView } from "../shared/prs";
import type { ReplyEntry } from "../shared/reply-history";
import { pullKey, trackedCoverage, type TrackedDecision, type TrackedDecisionView } from "../shared/tracked-decisions";
import { childrenByParent, taskRollups, type TaskRecord, type TaskRollup } from "../shared/tasks";
import { combineWorkStatus, pullWorkStatus, sessionWorkStatus, settledPullWorkStatus, WORK_STATUS_LIST_ORDER, WORK_STATUS_META, type BilingualText, type SessionStatusInput, type WorkStatus } from "../shared/work-status";
import { matchesWorkspace } from "../shared/workspace-pull";
import { judgedOwnerSession, ledgerPullSession } from "./pull-work-session";
import type { RemoteGroup } from "./remote-running";
import type { RemoteWorkSession, WorkSessionHost } from "./tracked-session-targets";

export const WORK_DONE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type WorkSessionChipState = "running" | "human" | "idle" | "closed" | "error" | "unknown";

export type WorkSessionChip = {
  key: string;
  id: string;
  serverId?: string;
  remote: boolean;
  // True when a saved task links a session not currently present on this host/peers.
  unavailable?: boolean;
  // Unverified remote candidate hosts; must resolve via findRemoteWorkSessionState before navigating.
  remoteTarget?: RemoteWorkSession;
  title: string;
  hostLabel?: string;
  provider?: string | null;
  model?: string | null;
  running: boolean;
  state: WorkSessionChipState;
};

export function workSessionChipStateLabel(state: WorkSessionChipState): BilingualText {
  switch (state) {
    case "running": return ["진행 중", "Running"];
    case "human": return ["결정 대기", "Waiting"];
    case "error": return ["오류", "Error"];
    case "closed": return ["대화 종료", "Closed"];
    case "idle": return ["대기", "Idle"];
    case "unknown": return ["상태 미확인", "Status unknown"];
  }
}

export function resolveWorkSessionChip(
  chip: WorkSessionChip,
  match: { host: WorkSessionHost; running: boolean },
): WorkSessionChip {
  const { remoteTarget: _target, ...rest } = chip;
  return {
    ...rest,
    key: JSON.stringify([match.host.serverId, chip.id]),
    serverId: match.host.serverId,
    hostLabel: match.host.label,
    running: match.running,
    // Remote lookup only confirms whether the session is running; non-running may be idle, waiting, error, or closed.
    state: match.running ? "running" : "unknown",
  };
}

export type WorkItem = {
  key: string;
  kind: "task" | "pull" | "session" | "settled";
  title: string;
  status: WorkStatus;
  blocked?: boolean;
  reason: BilingualText;
  projectIds: (string | null)[];
  projectLabel: string;
  pull?: { repo: string; number: number };
  pulls?: { repo: string; number: number }[];
  sessions: WorkSessionChip[];
  decisionCount: number;
  updatedAt?: string;
  task?: TaskRecord;
  taskKey?: string;
  externalNote?: string;
  rollup?: TaskRollup;
  children?: WorkItem[];
};

export type WorkItemsInput = {
  pullRequests?: PullRequestView;
  holds?: ReadonlyMap<string, MergeHold>;
  sessions: readonly SessionRow[];
  notes: Readonly<Record<string, Note>>;
  trackedDecisions?: TrackedDecisionView;
  replyHistory?: readonly ReplyEntry[];
  peers?: readonly RemoteGroup[];
  peerHosts?: readonly WorkSessionHost[];
  coordinator?: string | null;
  hostId?: string;
  hostLabel: string;
  folders?: ProjectFolders;
  tasks?: readonly TaskRecord[];
  inFilter: (projectId: string | null) => boolean;
  projectName: (projectId: string | null) => string;
  now?: number;
};

export type WorkItemSummary = {
  items: WorkItem[];
  totalCount: number;
  openPullItems: WorkItem[];
};

function chipState(session: SessionRow, lane: SessionRow["lane"] | "done"): WorkSessionChip["state"] {
  if (lane === "running") return "running";
  if (lane === "human") return "human";
  if (session.stoppedOnError || session.status === "error") return "error";
  if (session.status === "closed") return "closed";
  if (session.status === "idle") return "idle";
  return "unknown";
}

function localChip(session: SessionRow, notes: Readonly<Record<string, Note>>, hostId: string | undefined, hostLabel: string): WorkSessionChip {
  const lane = displayLane(session, notes[session.id]);
  const serverId = session.serverId;
  return {
    key: JSON.stringify([serverId ?? hostId ?? "", session.id]),
    id: session.id,
    ...(serverId ? { serverId } : {}),
    remote: false,
    title: session.title,
    hostLabel: session.assignment?.label ?? (serverId ? undefined : hostLabel),
    provider: session.runtime ?? session.provider ?? null,
    model: session.model,
    running: lane === "running",
    state: chipState(session, lane),
  };
}

function sessionStatusInput(session: SessionRow, notes: Readonly<Record<string, Note>>): SessionStatusInput {
  return {
    lane: displayLane(session, notes[session.id]),
    stoppedOnError: session.stoppedOnError,
    nativePending: session.nativePending,
    status: session.status,
  };
}

function decisionMatchesPull(item: TrackedDecision, pr: PullRequestItem): boolean {
  const matchesTarget = (target: { repo: string; number: number } | null | undefined) =>
    !!target && target.repo === pr.repo && target.number === pr.number && (!item.projectId || pr.projectIds.includes(item.projectId));
  return matchesTarget(item.matchedPull) || matchesTarget(item.mergeTarget) || matchesTarget(item.pullTarget);
}

function latestIso(dates: readonly (string | undefined)[]): string | undefined {
  let latest: string | undefined;
  let latestMs = -Infinity;
  for (const value of dates) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      latest = value;
    }
  }
  return latest;
}

function buildAllWorkItems(input: Omit<WorkItemsInput, "inFilter">): {
  all: WorkItem[];
  openPullReadyForReview: Set<string>;
  matchesFilter: (item: WorkItem, inFilter: (id: string | null) => boolean) => boolean;
} {
  const {
    pullRequests, holds = new Map(), sessions, notes, trackedDecisions, replyHistory = [],
    peers = [], peerHosts = [], coordinator, hostId, hostLabel, folders = {}, projectName, now = Date.now(),
  } = input;

  const assignedRemoteKeys = new Set(sessions.filter(s => s.serverId).map(s => JSON.stringify([s.serverId, s.id])));
  const records = trackedDecisions?.items ?? [];
  const decidingRecords = placeMergeCards(records, pullRequests, holds).deciding;
  const coveredSessionKeys = new Set<string>();
  const openPullKeys = new Set<string>();
  const openPullReadyForReview = new Set<string>();
  const all: WorkItem[] = [];

  for (const pr of pullRequests?.items ?? []) {
    const pKey = pullKey(pr.repo, pr.number);
    if (openPullKeys.has(pKey)) continue;
    openPullKeys.add(pKey);

    const chips: WorkSessionChip[] = [];
    const chipKeys = new Set<string>();
    const linkedSessionIds = new Set<string>();
    const linkedSessions: { id: string; input: SessionStatusInput }[] = [];
    const activityDates: (string | undefined)[] = [pr.updatedAt];
    let runningOnBranch = false;

    const addLocal = (s: SessionRow, onBranch: boolean) => {
      const chip = localChip(s, notes, hostId, hostLabel);
      if (chipKeys.has(chip.key)) return;
      chipKeys.add(chip.key);
      chips.push(chip);
      linkedSessionIds.add(s.id);
      coveredSessionKeys.add(chip.key);
      linkedSessions.push({ id: s.id, input: sessionStatusInput(s, notes) });
      activityDates.push(s.activityAt);
      if (onBranch && chip.running) runningOnBranch = true;
    };

    for (const s of sessions) {
      if (!pr.projectIds.includes(s.projectId) || !matchesWorkspace(pr, s.workspacePull)) continue;
      addLocal(s, true);
    }

    for (const { host, rows } of peers) {
      for (const row of rows) {
        const remoteKey = JSON.stringify([host.serverId, row.sessionId]);
        if (assignedRemoteKeys.has(remoteKey)) continue;
        if (!pr.projectIds.includes(row.projectId) || !matchesWorkspace(pr, row.workspacePull)) continue;
        if (chipKeys.has(remoteKey)) continue;
        chipKeys.add(remoteKey);
        chips.push({
          key: remoteKey,
          id: row.sessionId,
          serverId: host.serverId,
          remote: true,
          title: row.title || row.sessionId.slice(0, 8),
          hostLabel: host.label,
          running: true,
          state: "running",
        });
        linkedSessionIds.add(row.sessionId);
        runningOnBranch = true;
      }
    }

    if (pr.judgment?.ownerSessionId) {
      const ownerHost = pr.judgment.ownerSessionHost;
      const owner = sessions.find(s =>
        s.id === pr.judgment?.ownerSessionId && (!ownerHost ? !s.serverId : s.serverId === ownerHost),
      ) ?? (!ownerHost ? sessions.find(s => s.id === pr.judgment?.ownerSessionId) : undefined);
      if (owner) {
        addLocal(owner, matchesWorkspace(pr, owner.workspacePull));
      }
    }

    const fromLedger = ledgerPullSession(pr, records, { hostId, hostLabel, sessions, hosts: peerHosts, folders }, linkedSessionIds);
    if (fromLedger?.kind === "local") {
      const ledgerLocal = sessions.find(s => s.id === fromLedger.id);
      if (ledgerLocal) {
        addLocal(ledgerLocal, matchesWorkspace(pr, ledgerLocal.workspacePull));
      }
    }

    const remoteCandidates = [
      judgedOwnerSession(pr, peerHosts, linkedSessionIds),
      fromLedger?.kind === "remote" ? fromLedger : undefined,
    ];
    for (const remoteOwner of remoteCandidates) {
      if (!remoteOwner || !remoteOwner.hosts.length || linkedSessionIds.has(remoteOwner.id)) continue;
      // Remote assigned sessions are also present in snapshot.sessions; attach that snapshot row directly
      // so it keeps full session state and is excluded from standalone session work items.
      const snapshotMatch = sessions.find(s =>
        s.id === remoteOwner.id && !!s.serverId && remoteOwner.hosts.some(h => h.serverId === s.serverId),
      );
      if (snapshotMatch) {
        addLocal(snapshotMatch, matchesWorkspace(pr, snapshotMatch.workspacePull));
        continue;
      }
      // Only navigate directly when the session is uniquely confirmed running in peers.
      // Otherwise keep remoteTarget unresolved so the UI verifies the host via findRemoteWorkSessionState.
      const peerMatches = remoteOwner.hosts.flatMap(host => {
        const row = peers.find(g => g.host.serverId === host.serverId)?.rows.find(r => r.sessionId === remoteOwner.id);
        return row ? [{ host, row }] : [];
      });
      if (peerMatches.length === 1) {
        const { host: targetHost, row: peerRow } = peerMatches[0]!;
        const remoteKey = JSON.stringify([targetHost.serverId, remoteOwner.id]);
        if (chipKeys.has(remoteKey)) continue;
        chipKeys.add(remoteKey);
        chips.push({
          key: remoteKey,
          id: remoteOwner.id,
          serverId: targetHost.serverId,
          remote: true,
          title: peerRow.title || remoteOwner.id.slice(0, 8),
          hostLabel: targetHost.label,
          running: true,
          state: "running",
        });
      } else {
        const candidateKey = JSON.stringify(["remote-candidate", remoteOwner.id, remoteOwner.hosts.map(h => h.serverId)]);
        if (chipKeys.has(candidateKey)) continue;
        chipKeys.add(candidateKey);
        chips.push({
          key: candidateKey,
          id: remoteOwner.id,
          remote: true,
          remoteTarget: remoteOwner,
          title: remoteOwner.id.slice(0, 8),
          running: false,
          state: "unknown",
        });
      }
      linkedSessionIds.add(remoteOwner.id);
    }

    const pullSignal = pullWorkStatus(pr, { hold: holds.get(pKey), runningOnBranch });
    const matchedDeciding = decidingRecords.filter(item => {
      if (item.kind === "merge" && pullSignal.status !== "for-review") return false;
      return decisionMatchesPull(item, pr) || (!!item.sessionId && linkedSessionIds.has(item.sessionId)) || (!!item.matchedSessionId && linkedSessionIds.has(item.matchedSessionId));
    });
    const hasNonMergeDecision = matchedDeciding.some(item => item.kind !== "merge");
    const signal = combineWorkStatus(pullSignal, linkedSessions.map(entry => entry.input), { hasDecisionCard: hasNonMergeDecision });

    const covered = trackedCoverage(matchedDeciding);
    const prDecision = pullSignal.status === "for-review" && pr.lane === "review" && !covered.pullKeys.has(pKey) ? 1 : 0;
    if (pullSignal.status === "for-review" && pr.lane === "review") openPullReadyForReview.add(pKey);
    const sessionDecisions = linkedSessions.filter(entry =>
      (entry.input.lane === "human" || entry.input.nativePending) && !covered.sessionIds.has(entry.id),
    ).length;
    const decisions = matchedDeciding.length + prDecision + sessionDecisions;

    all.push({
      key: "pr:" + pKey,
      kind: "pull",
      title: pr.title,
      status: signal.status,
      ...(signal.blocked ? { blocked: true } : {}),
      reason: signal.reason,
      projectIds: [...pr.projectIds],
      projectLabel: projectName(pr.projectIds[0] ?? null),
      pull: { repo: pr.repo, number: pr.number },
      sessions: chips,
      decisionCount: decisions,
      updatedAt: latestIso(activityDates),
    });
  }

  for (const s of sessions) {
    const sessionKey = JSON.stringify([s.serverId ?? hostId ?? "", s.id]);
    if (!s.assignment || s.id === coordinator || coveredSessionKeys.has(sessionKey)) continue;
    const statusInput = sessionStatusInput(s, notes);
    const matchedDecisions = decidingRecords.filter(item => item.matchedSessionId === s.id || item.sessionId === s.id);
    const baseSignal = sessionWorkStatus(statusInput);
    const signal = matchedDecisions.length && baseSignal.status !== "for-review"
      ? { status: "for-review" as const, reason: ["결정 카드 대기", "Waiting on decision card"] as const }
      : baseSignal;
    const covered = trackedCoverage(matchedDecisions);
    const sessionDecision = (statusInput.lane === "human" || statusInput.nativePending) && !covered.sessionIds.has(s.id) ? 1 : 0;
    const decisions = matchedDecisions.length + sessionDecision;
    const pull = s.workspacePull?.kind === "pr" ? { repo: s.workspacePull.repo, number: s.workspacePull.number } : undefined;
    all.push({
      key: "session:" + JSON.stringify([s.serverId ?? hostId ?? "", s.id]),
      kind: "session",
      title: s.title,
      status: signal.status,
      ...(signal.blocked ? { blocked: true } : {}),
      reason: signal.reason,
      projectIds: [s.projectId],
      projectLabel: projectName(s.projectId),
      ...(pull ? { pull } : {}),
      sessions: [localChip(s, notes, hostId, hostLabel)],
      decisionCount: decisions,
      updatedAt: s.activityAt,
    });
  }

  const settledByPull = new Map<string, { repo: string; number: number; state: "MERGED" | "CLOSED"; title: string; projectIds: Set<string | null>; at: string; ms: number }>();
  const cutoff = now - WORK_DONE_WINDOW_MS;
  for (const entry of replyHistory) {
    const ms = Date.parse(entry.at);
    if (!Number.isFinite(ms) || ms < cutoff) continue;
    const pullRef = entry.pullMerge
      ? { repo: entry.pullMerge.repo, number: entry.pullMerge.number, state: "MERGED" as const }
      : entry.pullSettled
        ? { repo: entry.pullSettled.repo, number: entry.pullSettled.number, state: entry.pullSettled.state }
        : null;
    if (!pullRef) continue;
    const pKey = pullKey(pullRef.repo, pullRef.number);
    if (openPullKeys.has(pKey)) continue;
    const existing = settledByPull.get(pKey);
    if (!existing) {
      settledByPull.set(pKey, {
        ...pullRef,
        title: entry.title,
        projectIds: new Set([entry.projectId]),
        at: entry.at,
        ms,
      });
    } else {
      existing.projectIds.add(entry.projectId);
      // Prefer MERGED over CLOSED, or the newer timestamp for the same state.
      if ((pullRef.state === "MERGED" && existing.state !== "MERGED") || (pullRef.state === existing.state && ms > existing.ms)) {
        existing.state = pullRef.state;
        existing.title = entry.title;
        existing.at = entry.at;
        existing.ms = ms;
      }
    }
  }

  for (const [pKey, entry] of settledByPull) {
    const signal = settledPullWorkStatus(entry.state);
    const projectIds = [...entry.projectIds];
    all.push({
      key: "settled:" + pKey,
      kind: "settled",
      title: entry.title,
      status: signal.status,
      reason: signal.reason,
      projectIds,
      projectLabel: projectName(projectIds[0] ?? null),
      pull: { repo: entry.repo, number: entry.number },
      sessions: [],
      decisionCount: 0,
      updatedAt: entry.at,
    });
  }

  const matchesFilter = (item: WorkItem, inFilter: (id: string | null) => boolean) =>
    item.projectIds.some(inFilter);

  return { all, openPullReadyForReview, matchesFilter };
}

function sortWorkItems(items: WorkItem[]): WorkItem[] {
  return [...items].sort((a, b) => {
    if (b.decisionCount !== a.decisionCount) return b.decisionCount - a.decisionCount;
    const aBlocked = a.blocked ? 1 : 0;
    const bBlocked = b.blocked ? 1 : 0;
    if (bBlocked !== aBlocked) return bBlocked - aBlocked;
    const aMs = a.updatedAt ? Date.parse(a.updatedAt) : -Infinity;
    const bMs = b.updatedAt ? Date.parse(b.updatedAt) : -Infinity;
    if (bMs !== aMs) return bMs - aMs;
    return a.title.localeCompare(b.title);
  });
}

function buildSavedTaskItems(
  input: Omit<WorkItemsInput, "inFilter">,
  discovered: readonly WorkItem[],
  openPullReadyForReview: ReadonlySet<string>,
): {
  topLevel: WorkItem[];
  coveredPullKeys: Set<string>;
  coveredSessionKeys: Set<string>;
} {
  const {
    tasks = [],
    pullRequests,
    holds = new Map(),
    sessions,
    notes,
    trackedDecisions,
    peers = [],
    peerHosts = [],
    hostId,
    hostLabel,
    projectName,
  } = input;
  if (!tasks.length) {
    return { topLevel: [], coveredPullKeys: new Set(), coveredSessionKeys: new Set() };
  }

  const records = trackedDecisions?.items ?? [];
  const decidingRecords = placeMergeCards(records, pullRequests, holds).deciding;
  const openPrByKey = new Map<string, PullRequestItem>();
  for (const pr of pullRequests?.items ?? []) {
    const pKey = pullKey(pr.repo, pr.number);
    if (!openPrByKey.has(pKey)) openPrByKey.set(pKey, pr);
  }

  const discoveredByPull = new Map<string, WorkItem>();
  for (const item of discovered) {
    if (!item.pull) continue;
    const pKey = pullKey(item.pull.repo, item.pull.number);
    if (!discoveredByPull.has(pKey) || item.kind === "pull") {
      discoveredByPull.set(pKey, item);
    }
  }

  const rollups = taskRollups(tasks);
  const childMap = childrenByParent(tasks);
  const taskKeys = new Set(tasks.map(task => task.key));
  const coveredPullKeys = new Set<string>();
  const coveredSessionKeys = new Set<string>();

  const buildLeafOrParent = (task: TaskRecord): WorkItem => {
    const chips: WorkSessionChip[] = [];
    const chipKeys = new Set<string>();
    const linkedSessionIds = new Set<string>();
    const linkedSessionInputs: { id: string; input: SessionStatusInput }[] = [];
    const activityDates: (string | undefined)[] = [task.updatedAt];

    const pushChip = (chip: WorkSessionChip) => {
      if (chipKeys.has(chip.key)) return;
      chipKeys.add(chip.key);
      chips.push(chip);
      linkedSessionIds.add(chip.id);
      coveredSessionKeys.add(chip.key);
      if (!chip.serverId) coveredSessionKeys.add(JSON.stringify(["", chip.id]));
    };

    for (const link of task.links.sessions) {
      const isLocalHost = !link.serverId || (!!hostId && link.serverId === hostId);
      const targetKey = JSON.stringify([isLocalHost ? (hostId ?? "") : link.serverId!, link.sessionId]);
      coveredSessionKeys.add(targetKey);
      if (isLocalHost) coveredSessionKeys.add(JSON.stringify(["", link.sessionId]));

      const matchedLocal = sessions.find(s =>
        s.id === link.sessionId && (isLocalHost ? !s.serverId : s.serverId === link.serverId),
      );
      if (matchedLocal) {
        const chip = localChip(matchedLocal, notes, hostId, hostLabel);
        pushChip(chip);
        linkedSessionInputs.push({ id: matchedLocal.id, input: sessionStatusInput(matchedLocal, notes) });
        activityDates.push(matchedLocal.activityAt);
        continue;
      }

      if (!isLocalHost && link.serverId) {
        const peerGroup = peers.find(g => g.host.serverId === link.serverId);
        const peerRow = peerGroup?.rows.find(r => r.sessionId === link.sessionId);
        if (peerGroup && peerRow) {
          pushChip({
            key: JSON.stringify([peerGroup.host.serverId, link.sessionId]),
            id: link.sessionId,
            serverId: peerGroup.host.serverId,
            remote: true,
            title: peerRow.title || link.sessionId.slice(0, 8),
            hostLabel: peerGroup.host.label,
            running: true,
            state: "running",
          });
          continue;
        }
        const host = peerHosts.find(h => h.serverId === link.serverId);
        if (host) {
          pushChip({
            key: JSON.stringify(["remote-candidate", link.sessionId, [host.serverId]]),
            id: link.sessionId,
            remote: true,
            remoteTarget: { kind: "remote", id: link.sessionId, hosts: [host] },
            title: link.sessionId.slice(0, 8),
            hostLabel: host.label,
            running: false,
            state: "unknown",
          });
          continue;
        }
      }

      pushChip({
        key: targetKey,
        id: link.sessionId,
        ...(link.serverId && !isLocalHost ? { serverId: link.serverId } : {}),
        remote: !isLocalHost,
        unavailable: true,
        title: link.sessionId.slice(0, 8),
        hostLabel: isLocalHost ? hostLabel : undefined,
        running: false,
        state: "unknown",
      });
    }

    const pulls = task.links.pulls.map(p => ({ repo: p.repo, number: p.number }));
    const linkedDiscovered: WorkItem[] = [];
    for (const pull of pulls) {
      const pKey = pullKey(pull.repo, pull.number);
      coveredPullKeys.add(pKey);
      const disc = discoveredByPull.get(pKey);
      if (disc) {
        linkedDiscovered.push(disc);
        activityDates.push(disc.updatedAt);
        for (const chip of disc.sessions) {
          pushChip(chip);
          const localMatch = sessions.find(s => JSON.stringify([s.serverId ?? hostId ?? "", s.id]) === chip.key);
          if (localMatch && !linkedSessionInputs.some(entry => entry.id === localMatch.id)) {
            linkedSessionInputs.push({ id: localMatch.id, input: sessionStatusInput(localMatch, notes) });
          }
        }
      }
    }

    const rollup = rollups.get(task.key);
    const childRecords = childMap.get(task.key) ?? [];
    const childItems = sortWorkItems(childRecords.map(buildLeafOrParent));
    const status: WorkStatus = rollup ? rollup.status : task.status;

    let blocked = false;
    let decisionCount = 0;
    let reason: BilingualText = WORK_STATUS_META[status].label;

    if (rollup) {
      reason = [`하위 작업 ${rollup.done}/${rollup.total} 완료`, `${rollup.done}/${rollup.total} subtasks done`];
    } else {
      const linkedPullKeys = new Set(pulls.map(p => pullKey(p.repo, p.number)));
      const openPrReadyKeys = new Set<string>();
      for (const pull of pulls) {
        const pKey = pullKey(pull.repo, pull.number);
        if (openPullReadyForReview.has(pKey)) {
          openPrReadyKeys.add(pKey);
        }
      }

      const matchedDeciding = decidingRecords.filter(item => {
        const matchesAnyPull = pulls.some(pull => {
          const pr = openPrByKey.get(pullKey(pull.repo, pull.number));
          if (pr) {
            if (item.kind === "merge" && !openPrReadyKeys.has(pullKey(pr.repo, pr.number))) return false;
            return decisionMatchesPull(item, pr);
          }
          const target = item.matchedPull ?? item.mergeTarget ?? item.pullTarget;
          return !!target && target.repo === pull.repo && target.number === pull.number;
        });
        return matchesAnyPull
          || (!!item.sessionId && linkedSessionIds.has(item.sessionId))
          || (!!item.matchedSessionId && linkedSessionIds.has(item.matchedSessionId));
      });

      const covered = trackedCoverage(matchedDeciding);
      const prDecisions = [...openPrReadyKeys].filter(pKey => !covered.pullKeys.has(pKey)).length;
      const sessionDecisions = linkedSessionInputs.filter(entry =>
        (entry.input.lane === "human" || entry.input.nativePending) && !covered.sessionIds.has(entry.id),
      ).length;
      decisionCount = matchedDeciding.length + prDecisions + sessionDecisions;

      const blockedPull = linkedDiscovered.find(d => d.blocked);
      const firstSessionSignal = linkedSessionInputs.length ? sessionWorkStatus(linkedSessionInputs[0]!.input) : undefined;
      blocked = Boolean(blockedPull || linkedSessionInputs.some(entry => sessionWorkStatus(entry.input).blocked));
      if (linkedDiscovered.length) {
        reason = (blockedPull ?? linkedDiscovered[0]!).reason;
      } else if (firstSessionSignal) {
        reason = firstSessionSignal.reason;
      } else if (linkedPullKeys.size > 0) {
        reason = WORK_STATUS_META[status].label;
      }
    }

    return {
      key: "task:" + task.key,
      kind: "task",
      title: task.title,
      status,
      ...(blocked ? { blocked: true } : {}),
      reason,
      projectIds: [task.projectId],
      projectLabel: projectName(task.projectId),
      ...(pulls[0] ? { pull: pulls[0] } : {}),
      ...(pulls.length ? { pulls } : {}),
      sessions: chips,
      decisionCount,
      updatedAt: latestIso(activityDates),
      task,
      taskKey: task.key,
      ...(task.externalNote ? { externalNote: task.externalNote } : {}),
      ...(rollup ? { rollup } : {}),
      ...(childItems.length ? { children: childItems } : {}),
    };
  };

  const topLevelTasks = tasks.filter(task => !task.parent || !taskKeys.has(task.parent) || task.parent === task.key);
  const topLevel = topLevelTasks.map(buildLeafOrParent);

  return { topLevel, coveredPullKeys, coveredSessionKeys };
}

export function buildWorkItems(input: WorkItemsInput): WorkItemSummary {
  const { inFilter, projectName, ...rest } = input;
  const { all: discovered, openPullReadyForReview, matchesFilter } = buildAllWorkItems({ ...rest, projectName });
  const openPullItems = discovered.filter(item => item.kind === "pull");

  const { topLevel: savedItems, coveredPullKeys, coveredSessionKeys } = buildSavedTaskItems(
    { ...rest, projectName },
    discovered,
    openPullReadyForReview,
  );

  const uncoveredDiscovered = discovered.filter(item => {
    if (item.pull && coveredPullKeys.has(pullKey(item.pull.repo, item.pull.number))) {
      return false;
    }
    if (item.kind === "session") {
      const hasCoveredSession = item.sessions.some(chip =>
        coveredSessionKeys.has(chip.key) || (!chip.serverId && coveredSessionKeys.has(JSON.stringify(["", chip.id]))),
      );
      if (hasCoveredSession) return false;
    }
    return true;
  });

  const combined = [...savedItems, ...uncoveredDiscovered];

  const filtered = combined.flatMap<WorkItem>(item => {
    const selfMatches = matchesFilter(item, inFilter);
    if (item.children?.length) {
      const matchingChildren = item.children.filter(child => matchesFilter(child, inFilter));
      if (!selfMatches && !matchingChildren.length) return [];
      const visibleChildren = selfMatches ? item.children : matchingChildren;
      const matchedProject = item.projectIds.find(inFilter) ?? item.projectIds[0] ?? null;
      const label = projectName(matchedProject);
      return [{
        ...item,
        ...(label === item.projectLabel ? {} : { projectLabel: label }),
        children: visibleChildren,
      }];
    }
    if (!selfMatches) return [];
    const matchedProject = item.projectIds.find(inFilter) ?? item.projectIds[0] ?? null;
    const label = projectName(matchedProject);
    return [label === item.projectLabel ? item : { ...item, projectLabel: label }];
  });

  return {
    items: sortWorkItems(filtered),
    totalCount: combined.length,
    openPullItems,
  };
}

export type WorkStatusGroup = {
  status: WorkStatus;
  items: WorkItem[];
  defaultExpanded: boolean;
};

export function groupWorkItems(items: readonly WorkItem[]): WorkStatusGroup[] {
  const buckets = new Map<WorkStatus, WorkItem[]>();
  for (const status of WORK_STATUS_LIST_ORDER) buckets.set(status, []);
  for (const item of items) buckets.get(item.status)!.push(item);
  return WORK_STATUS_LIST_ORDER
    .map(status => ({
      status,
      items: buckets.get(status)!,
      defaultExpanded: status !== "done" && status !== "canceled",
    }))
    .filter(group => group.items.length > 0);
}
