import type { SessionRow } from "./contract";
import type { MergeHold } from "./merge-hold";
import type { PullRequestItem } from "./prs";
import { pullStatusWords, unknownStatusWords } from "./pull-judgments";

export const workStatuses = ["queued", "in-progress", "for-review", "done", "canceled"] as const;
export type WorkStatus = (typeof workStatuses)[number];

// Active work comes first in list views; completed and canceled items fold away by default.
export const WORK_STATUS_LIST_ORDER: readonly WorkStatus[] = ["in-progress", "for-review", "queued", "done", "canceled"];

export type BilingualText = readonly [ko: string, en: string];

export const WORK_STATUS_META: Record<WorkStatus, { label: BilingualText; description: BilingualText }> = {
  queued: {
    label: ["대기", "Queued"],
    description: [
      "맡은 세션이 없고 아직 해야 하는 일. 시작 전이거나 멈췄거나 무언가를 기다려 시작하지 못함",
      "No worker is assigned and the work is still needed, whether it has not started, paused, or waits on something before it can start.",
    ],
  },
  "in-progress": {
    label: ["진행 중", "In Progress"],
    description: [
      "작업 세션이 일하는 중이거나, PR 검사나 코디네이터 확인이 도는 중",
      "A work session is running, or PR checks or coordinator review are still in progress.",
    ],
  },
  "for-review": {
    label: ["검토 대기", "For Review"],
    description: [
      "사람 차례. 병합 카드가 올라왔거나, 결정이나 실기 확인이 필요하거나, 결과를 읽어야 함. 검사가 끝나기 전에는 두지 않음",
      "Your turn. A merge card is ready, a decision or check needs you, or a result is waiting for review. Pull requests stay out until checks finish.",
    ],
  },
  done: {
    label: ["완료", "Done"],
    description: [
      "병합됐거나, 결과가 필요한 곳에 전달돼 더 답하거나 정할 사람이 없음",
      "Merged, or delivered with nobody still expected to reply, decide, or act.",
    ],
  },
  canceled: {
    label: ["취소", "Canceled"],
    description: [
      "일부러 접었거나 필요 없어짐",
      "Dropped on purpose or no longer needed.",
    ],
  },
};

export type WorkStatusSignal = {
  status: WorkStatus;
  blocked?: boolean;
  reason: BilingualText;
};

export type PullStatusInput = Pick<PullRequestItem, "lane" | "reason" | "gate" | "judgment" | "detail" | "changeRequest">;

const blockedPullReasons = new Set<PullRequestItem["reason"]>([
  "checks-failed",
  "conflict",
  "changes-requested",
  "blocked",
]);

const blockedPullGates = new Set<NonNullable<PullRequestItem["gate"]>>([
  "needs-changes",
  "blocked",
  "change-requested",
]);

const activePullGates = new Set<NonNullable<PullRequestItem["gate"]>>([
  "awaiting",
  "stale",
  "in-progress",
]);

// Map an open PR's GitHub state, coordinator gate, and branch session activity to the 5-state model.
// For Review is strictly the person's turn: checks must finish, no linked session may be running on the branch,
// and the coordinator gate (when enabled) must be cleared.
export function pullWorkStatus(
  pr: PullStatusInput,
  options?: { hold?: MergeHold; runningOnBranch?: boolean; fallbackStatus?: WorkStatus },
): WorkStatusSignal {
  const running = options?.hold === "running" || options?.runningOnBranch === true;
  if (running) {
    return { status: "in-progress", reason: ["작업 세션 진행 중", "Work session running"] };
  }
  if (pr.reason === "unknown") {
    return {
      status: options?.fallbackStatus ?? "in-progress",
      blocked: true,
      reason: unknownStatusWords(pr.detail),
    };
  }
  const reason = pullStatusWords(pr);
  if (pr.reason === "review-required") {
    return { status: "for-review", reason };
  }
  if (pr.reason === "ready") {
    if (pr.gate && blockedPullGates.has(pr.gate)) {
      return { status: "in-progress", blocked: true, reason };
    }
    if (pr.gate && activePullGates.has(pr.gate)) {
      return { status: "in-progress", reason };
    }
    if (pr.lane === "review") {
      return { status: "for-review", reason };
    }
    return { status: "in-progress", reason };
  }
  if (blockedPullReasons.has(pr.reason)) {
    return { status: "in-progress", blocked: true, reason };
  }
  // draft, checks-pending, computing, auto-merge
  return { status: "in-progress", reason };
}

export function settledPullWorkStatus(state: "MERGED" | "CLOSED"): WorkStatusSignal {
  return state === "MERGED"
    ? { status: "done", reason: ["병합 완료", "Merged"] }
    : { status: "canceled", reason: ["병합 없이 닫힘", "Closed without merging"] };
}

export type SessionStatusInput = {
  lane: SessionRow["lane"] | "done";
  stoppedOnError?: boolean;
  nativePending?: boolean;
  status?: string;
};

export function sessionWorkStatus(input: SessionStatusInput): WorkStatusSignal {
  if (input.nativePending) {
    return { status: "for-review", reason: ["응답 대기", "Awaiting response"] };
  }
  switch (input.lane) {
    case "human":
      return { status: "for-review", reason: ["내 결정 대기", "Waiting for my decision"] };
    case "running":
      return { status: "in-progress", reason: ["작업 세션 진행 중", "Work session running"] };
    case "done":
      return { status: "done", reason: ["완료 근거 기록됨", "Completion recorded"] };
    case "review":
      return input.stoppedOnError
        ? { status: "in-progress", blocked: true, reason: ["오류 확인 필요", "Error needs review"] }
        : { status: "for-review", reason: ["세션 결과 확인 필요", "Review session results"] };
    case "idle":
      return {
        status: "queued",
        reason: input.status === "closed"
          ? ["세션 쉬는 중", "Session resting"]
          : ["다음 요청 대기", "Waiting for next request"],
      };
    case "unknown":
      return { status: "in-progress", reason: ["상태 확인 중", "Checking status"] };
  }
}

// Combine a PR's signal with linked sessions and active decision cards. A linked session explicitly
// waiting on the person (permission request or open question) or an active non-merge decision card
// lifts the work item to For Review even while the PR itself is in progress.
export function combineWorkStatus(
  pullSignal: WorkStatusSignal,
  linkedSessions: readonly SessionStatusInput[],
  options?: { hasDecisionCard?: boolean },
): WorkStatusSignal {
  const native = linkedSessions.find(session => session.nativePending);
  if (native) return sessionWorkStatus(native);
  const human = linkedSessions.find(session => session.lane === "human");
  if (human) return sessionWorkStatus(human);
  if (options?.hasDecisionCard && pullSignal.status !== "for-review") {
    return { status: "for-review", reason: ["결정 카드 대기", "Waiting on decision card"] };
  }
  return pullSignal;
}
