import type { Note, SessionRow } from "../shared/contract";
import { displayLane } from "../shared/decision-count";
import type { MergeHold } from "../shared/merge-hold";
import type { PullRequestItem } from "../shared/prs";
import type { ImportOpenPullTasksInput, SaveTaskError, TaskFileError, TaskRecord } from "../shared/tasks";
import { pullKey } from "../shared/tracked-decisions";
import { pullWorkStatus, sessionWorkStatus, type BilingualText, type WorkStatus } from "../shared/work-status";
import type { WorkItem } from "./work-items";

export type TaskDraft = {
  title: string;
  projectId: string | null;
  status: WorkStatus;
  externalNote?: string;
  description?: string;
  parent?: string | null;
  pulls: { repo: string; number: number }[];
  sessions: { sessionId: string; serverId?: string }[];
};

export function draftFromWorkItem(item: WorkItem): TaskDraft {
  const sessions = item.sessions
    .filter(chip => !chip.remoteTarget)
    .map(chip => ({ sessionId: chip.id, ...(chip.serverId ? { serverId: chip.serverId } : {}) }));
  return {
    title: item.title,
    projectId: item.projectIds[0] ?? null,
    status: item.status,
    pulls: item.pull ? [{ repo: item.pull.repo, number: item.pull.number }] : [],
    sessions,
  };
}

export function draftFromSession(
  session: SessionRow,
  note?: Note,
  options?: { hasDecisionCard?: boolean },
): TaskDraft {
  const lane = displayLane(session, note);
  const base = sessionWorkStatus({
    lane,
    stoppedOnError: session.stoppedOnError,
    nativePending: session.nativePending,
    status: session.status,
  });
  const status: WorkStatus = options?.hasDecisionCard && base.status !== "for-review" ? "for-review" : base.status;
  const pulls = session.workspacePull?.kind === "pr"
    ? [{ repo: session.workspacePull.repo, number: session.workspacePull.number }]
    : [];
  return {
    title: session.title,
    projectId: session.projectId,
    status,
    pulls,
    sessions: [{ sessionId: session.id, ...(session.serverId ? { serverId: session.serverId } : {}) }],
  };
}

export function draftFromPull(
  pr: PullRequestItem,
  options: {
    projectId: string | null;
    hold?: MergeHold;
    runningOnBranch?: boolean;
    sessions?: readonly { sessionId: string; serverId?: string }[];
  },
): TaskDraft {
  const signal = pullWorkStatus(pr, { hold: options.hold, runningOnBranch: options.runningOnBranch });
  return {
    title: pr.title,
    projectId: options.projectId ?? pr.projectIds[0] ?? null,
    status: signal.status,
    pulls: [{ repo: pr.repo, number: pr.number }],
    sessions: options.sessions ? options.sessions.map(s => ({ sessionId: s.sessionId, ...(s.serverId ? { serverId: s.serverId } : {}) })) : [],
  };
}

export function hasChildTasks(tasks: readonly TaskRecord[], key?: string): boolean {
  if (!key) return false;
  return tasks.some(task => task.parent === key);
}

// Depth is 1 level and a parent cannot have PR links.
export function eligibleParentTasks(tasks: readonly TaskRecord[], currentKey?: string): TaskRecord[] {
  if (currentKey && hasChildTasks(tasks, currentKey)) return [];
  return tasks.filter(task =>
    task.key !== currentKey && task.parent === null && task.links.pulls.length === 0,
  );
}

export function taskLookupIndexes(tasks: readonly TaskRecord[], hostId?: string): {
  byPullKey: Map<string, TaskRecord>;
  bySessionKey: Map<string, TaskRecord>;
} {
  const byPullKey = new Map<string, TaskRecord>();
  const bySessionKey = new Map<string, TaskRecord>();
  for (const task of tasks) {
    for (const pull of task.links.pulls) {
      const pKey = pullKey(pull.repo, pull.number);
      if (!byPullKey.has(pKey)) byPullKey.set(pKey, task);
    }
    for (const session of task.links.sessions) {
      const resolvedHost = session.serverId ?? hostId ?? "";
      const sKey = JSON.stringify([resolvedHost, session.sessionId]);
      if (!bySessionKey.has(sKey)) bySessionKey.set(sKey, task);
      if (!session.serverId) {
        const localKey = JSON.stringify(["", session.sessionId]);
        if (!bySessionKey.has(localKey)) bySessionKey.set(localKey, task);
      }
    }
  }
  return { byPullKey, bySessionKey };
}

export function findTaskForSession(
  indexes: ReturnType<typeof taskLookupIndexes>,
  sessionId: string,
  serverId: string | undefined,
  hostId: string | undefined,
): TaskRecord | undefined {
  return indexes.bySessionKey.get(JSON.stringify([serverId ?? hostId ?? "", sessionId]))
    ?? (!serverId ? indexes.bySessionKey.get(JSON.stringify(["", sessionId])) : undefined);
}

export function openPullImportCandidates(
  discoveredPullItems: readonly WorkItem[],
  tasks: readonly TaskRecord[],
): ImportOpenPullTasksInput["pulls"] {
  const linkedPullKeys = new Set<string>();
  for (const task of tasks) {
    for (const pull of task.links.pulls) {
      linkedPullKeys.add(pullKey(pull.repo, pull.number));
    }
  }
  const seen = new Set<string>();
  const candidates: ImportOpenPullTasksInput["pulls"] = [];
  for (const item of discoveredPullItems) {
    if (item.kind !== "pull" || !item.pull) continue;
    const pKey = pullKey(item.pull.repo, item.pull.number);
    if (linkedPullKeys.has(pKey) || seen.has(pKey)) continue;
    seen.add(pKey);
    candidates.push({
      repo: item.pull.repo,
      number: item.pull.number,
      title: item.title,
      projectId: item.projectIds[0] ?? null,
      status: item.status,
      sessions: item.sessions
        .filter(chip => !chip.remoteTarget)
        .map(chip => ({ sessionId: chip.id, ...(chip.serverId ? { serverId: chip.serverId } : {}) })),
    });
  }
  return candidates;
}

export function saveTaskErrorText(error: SaveTaskError): BilingualText {
  switch (error) {
    case "conflict":
      return ["다른 곳에서 이 작업을 먼저 수정했습니다. 최신 내용을 확인해 주세요.", "This task was updated elsewhere. Review the latest version."];
    case "not-found":
      return ["작업을 찾지 못했습니다. 보드를 새로 고쳐 주세요.", "Task not found. Refresh the board."];
    case "limit-reached":
      return ["저장할 수 있는 작업 상한(2,000건)에 도달했습니다.", "Reached the active task limit (2,000)."];
    case "invalid-parent":
      return ["선택한 상위 작업을 찾을 수 없거나 자기 자신을 상위로 둘 수 없습니다.", "The selected parent task is missing or invalid."];
    case "parent-depth":
      return ["상위·하위 작업은 1단계까지만 묶을 수 있습니다.", "Parent and child tasks can only be nested one level deep."];
    case "parent-cannot-have-pulls":
      return ["하위 작업이 있는 상위 작업에는 PR을 연결할 수 없습니다. PR은 하위 작업에 연결해 주세요.", "A parent task with subtasks cannot link pull requests. Link pull requests on child tasks."];
    case "parent-status-derived":
      return ["하위 작업이 있는 상위 작업의 상태는 하위 작업에서 자동으로 계산됩니다.", "A parent task's status is derived automatically from its child tasks."];
    case "invalid-input":
      return ["입력값을 확인해 주세요. 제목과 링크 형식이 올바른지 확인하세요.", "Check the input fields and link formats."];
    case "file-unwritable":
      return ["작업 파일(tasks.json)에 저장할 수 없습니다. 파일 상태와 경로를 확인해 주세요.", "Could not write to tasks.json. Check the file status and path."];
  }
}

export function taskFileErrorText(error: TaskFileError): BilingualText {
  switch (error) {
    case "unsupported-version":
      return ["더 새 버전의 tasks.json 파일이라 읽기 전용 상태입니다. 보드를 업데이트해 주세요.", "tasks.json uses a newer schema version. Update the board before editing tasks."];
    case "corrupted":
      return ["tasks.json 파일을 읽지 못해 작업 저장이 잠겨 있습니다. 파일을 확인해 주세요.", "Could not read tasks.json, so saving tasks is paused. Check the file."];
    case "unsafe-path":
      return ["tasks.json 경로가 안전하지 않아(심볼릭 링크 등) 읽기와 저장을 막았습니다.", "Refused to read or write tasks.json because the path is unsafe (such as a symbolic link)."];
  }
}
