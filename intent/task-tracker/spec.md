# Spec: 작업 상태 5단계 규칙과 작업 목록 미리보기 (PR-1)

Intent: [intent.md](intent.md)
승인: 2026-12-03 유지관리자(세션, 2026-12-03 14:22 KST 개편 계획 추천안 일괄 승인)
상태: 승인

## 1. 범위

- 1단계(PR-1)는 읽기 전용 작업 목록 미리보기와 순수 상태 규칙 모듈만 다룬다.
- 이 폴더를 만든 이유: 여러 PR로 나누는 작업(읽기 전용 미리보기 → 선택적 작업 저장·편집 → 코디네이터 연동)이며, 5상태 정의와 `검토 대기` 경계에 설계 갈림길이 있어 버린 대안을 남겨야 한다.
- 이번 PR은 데이터 저장 형식, `shared/contract.ts`, `shared/coordinator-contract.ts`, 서버 전송 경로를 변경하지 않는다.

## 2. 동작 계약

### 2.1 표준 작업 상태 (`shared/work-status.ts`)

5가지 상태와 목록 표시 순서는 다음과 같다.

| 상태 코드 | 한국어 | 영어 | 기본 펼침 | 의미 |
|---|---|---|---|---|
| `in-progress` | 진행 중 | In Progress | 펼침 | 작업 세션 또는 PR 작업이 진행 중 |
| `for-review` | 검토 대기 | For Review | 펼침 | 사람이 검토, 답변, 승인, 병합을 결정할 차례 |
| `queued` | 대기 | Queued | 펼침 | 배정됐거나 시작을 기다리는 작업 |
| `done` | 완료 | Done | 접힘 | 병합 또는 완료 확인이 끝난 작업 |
| `canceled` | 취소 | Canceled | 접힘 | 병합 없이 닫히거나 취소된 작업 |

상태 판정 결과는 `WorkStatusSignal = { status: WorkStatus; blocked?: true; reason: readonly [string, string] }` 형태다.

### 2.2 상태 판정 규칙 (`shared/work-status.ts`)

1. **`pullWorkStatus(pr, options)`** (열린 PR 대상):
   - 연결된 작업 세션이 그 PR 브랜치에서 실행 중(`options.hold === "running"` 또는 `options.runningOnBranch === true`)이면, PR이 병합 준비 상태여도 `in-progress`로 둔다.
   - `pr.reason === "unknown"`: `options.fallbackStatus ?? "in-progress"` + `blocked: true`(알 수 없는 사유로 잘못된 상태 전환 금지).
   - `pr.reason === "review-required"`: 검사 통과 후 사람 리뷰를 기다리는 상태이므로 `for-review`.
   - `pr.reason === "ready"`:
     - `pr.gate`가 `"needs-changes"`, `"blocked"`, `"change-requested"`이면 `in-progress` + `blocked: true`.
     - `pr.gate`가 `"awaiting"`, `"stale"`, `"in-progress"`이면 `in-progress`.
     - 그 외 `pr.lane === "review"`(병합 준비)이면 `for-review`, 아니면 `in-progress`.
   - `pr.reason`이 `"checks-failed"`, `"conflict"`, `"changes-requested"`, `"blocked"`이면 `in-progress` + `blocked: true`.
   - 그 외(`"draft"`, `"checks-pending"`, `"computing"`, `"auto-merge"`)는 `in-progress`.

2. **`settledPullWorkStatus(state)`** (닫힘/병합 확인된 PR 대상):
   - `"MERGED"` → `done`
   - `"CLOSED"` → `canceled`

3. **`sessionWorkStatus(session)`** (PR이 없는 작업 세션 또는 연결 세션 대상):
   - `nativePending === true` → `for-review` (응답 대기).
   - `lane === "human"` → `for-review` (내 결정 대기).
   - `lane === "done"` → `done`.
   - `lane === "running"` → `in-progress`.
   - `lane === "review"` → `stoppedOnError`이면 `in-progress` + `blocked: true`, 아니면 `for-review`(세션 결과 확인 필요).
   - `lane === "idle"` → `queued`.
   - `lane === "unknown"` → `in-progress`(상태 확인 중).

4. **`combineWorkStatus(pullSignal, linkedSessions, options)`**:
   - 연결된 세션 중 `nativePending`이 있으면 해당 세션의 `for-review` 신호를 우선한다.
   - 연결된 세션 중 `lane === "human"`이 있으면 해당 세션의 `for-review` 신호를 우선한다.
   - `options?.hasDecisionCard`가 참이고 `pullSignal.status !== "for-review"`이면 `for-review`(결정 카드 대기)로 올린다.
   - 그 외에는 `pullSignal`을 그대로 쓴다.

### 2.3 스냅샷에서 작업 목록 구성 (`client/work-items.ts`)

`buildWorkItems({ pullRequests, holds, sessions, notes, trackedDecisions, replyHistory, peers, peerHosts, coordinator, hostId, hostLabel, folders, inFilter, projectName, now })`는 기존 보드 스냅샷을 읽기 전용으로 해석해 `{ items: WorkItem[]; totalCount: number }`를 돌려준다.

1. **열린 PR 작업(`kind: "pull"`)**:
   - `pullKey(pr.repo, pr.number)` 기준으로 중복을 제거한다(여러 관리 프로젝트가 같은 저장소를 공유해도 1건).
   - 연결 세션 수집: 같은 워크스페이스 PR 브랜치의 로컬 세션, 원격 실행 `peers`, 코디네이터가 지정한 `judgment.ownerSessionId`(로컬·원격), 원장 병합 카드가 가리키는 세션(`ledgerPullSession`). 실행 중인 `peers`에서 단일 호스트로 확정되지 않은 원격 세션 후보는 임의로 첫 호스트를 고르지 않고 `remoteTarget`으로 남겨, 화면에서 `findRemoteWorkSessionState`로 호스트를 확정한 뒤에만 열 수 있게 한다(확정 전·미확인·중복 후보는 비활성 텍스트로 표시).
   - 활성 결정 카드(`placeMergeCards(records, pullRequests, holds).deciding`) 중 이 PR 또는 연결 세션에 해당하는 카드를 찾아 `hasNonMergeDecision`과 `decisionCount`를 계산한다. `trackedCoverage`를 써서 원장 카드의 `matchedPull`·`matchedSessionId`로 실제 덮인 항목만 중복에서 빼고, 덮이지 않은 PR 결정과 연결 세션 결정(권한 대기·사람 응답 대기)은 각각 따로 더한다.
2. **PR이 없는 배정 작업 세션(`kind: "session"`)**:
   - `sessions` 중 코디네이터가 아니고, 이미 열린 PR 작업에 묶이지 않았으며, `assignment`가 있는 세션을 작업 항목으로 올린다.
   - `gh` 조회 실패 등으로 열린 PR 목록에 없더라도 `session.workspacePull`이 있으면 PR 링크를 유지한다.
   - 활성 결정 카드가 걸린 세션은 `for-review`로 올린다.
3. **최근 완료·취소 PR(`kind: "settled"`)**:
   - `replyHistory`에서 `pullMerge` 또는 `pullSettled` 항목 중 `now - Date.parse(entry.at) <= 7일(604,800,000ms)`인 항목만 수집한다.
   - 아직 `pullRequests`에 열려 있는 PR은 제외한다.
   - 같은 `pullKey`가 여러 이력에 있으면 `MERGED`를 `CLOSED`보다 우선하고, 같은 상태면 최신 기록을 남긴다.
4. **필터와 정렬**:
   - `totalCount`는 프로젝트 필터 적용 전 전체 작업 수다.
   - `items`는 `projectIds.some(inFilter)`로 걸러낸 목록이다.
   - 각 항목은 `decisionCount` 내림차순 → `blocked` 우선 → `updatedAt` 내림차순 → 제목 순으로 정렬하고, `groupWorkItems(items)`가 `WORK_STATUS_LIST_ORDER` 순으로 묶는다.

### 2.4 화면 표시 (`client/work-list.tsx`, `client/board.tsx`)

- **내 결정**과 **최근 결정 기록** 아래, **프로젝트별 진행** 위에 배치한다.
- `totalCount === 0`이면 섹션 자체를 렌더하지 않는다.
- `totalCount > 0`이고 필터 결과 `items.length === 0`이면 "선택한 프로젝트에 표시할 작업이 없습니다." 안내만 보인다.
- 상태 묶음마다 헤더(상태 색 점, 라벨, 건수, 접기/펼치기, 상태 설명)를 두고, `done`과 `canceled`는 기본 접힘, 나머지는 기본 펼침으로 시작한다.
- 한 묶음에 항목이 8건을 넘으면 처음 8건과 `N건 더 보기` 버튼을 보인다.
- 각 작업 줄은 제목, 상태 사유, 막힘/결정 건수 배지, 프로젝트 이름, PR 링크(`GitHubPullLink`), 연결된 로컬·원격 세션 열기 칩을 표시한다.
- React Native 기본 요소와 기존 `controls.tsx`만 사용해 웹·모바일 모두에서 동작한다.

## 3. 경계와 실패 처리

- `gh`가 없거나 저장소 조회가 실패해 `pullRequests`가 비어 있어도, 배정된 작업 세션과 `replyHistory`의 최근 병합 이력은 그대로 표시된다.
- PR의 `reason === "unknown"`은 기존 상태를 임의로 `for-review`나 `done`으로 바꾸지 않고 `in-progress` + `blocked: true`로 남긴다.
- 같은 세션이 로컬 `snapshot.sessions`와 원격 `peers`에 동시에 나타나면 `JSON.stringify([serverId, id])` 키로 중복을 제거한다.
- 로컬 세션이 보관·삭제됐거나 원격 열기 콜백이 없으면 세션 칩은 깨지지 않고 비활성·생략 처리한다.

## 4. 요구사항과 시험

| 요구 | 내용 | 시험 |
|---|---|---|
| R1 | 5가지 표준 작업 상태 메타와 표시 순서(`in-progress`, `for-review`, `queued`, `done`, `canceled`)가 한국어·영어 라벨과 설명을 갖추고 한국어 문구에 em dash가 없다 | `test/work-status.test.ts`: `WORK_STATUS_META and order cover all 5 statuses cleanly` |
| R2 | 열린 PR의 모든 사유(`ready`, `review-required`, `draft`, `checks-pending`, `computing`, `auto-merge`, `checks-failed`, `conflict`, `changes-requested`, `blocked`, `unknown`)와 게이트(`awaiting`, `stale`, `in-progress`, `needs-changes`, `blocked`, `change-requested`), 실행 중 보류(`hold: "running"`, `runningOnBranch`)가 규칙대로 5상태와 `blocked`로 판정된다 | `test/work-status.test.ts`: `pullWorkStatus maps every reason, gate, hold, and running branch` |
| R3 | `settledPullWorkStatus`가 `MERGED` → `done`, `CLOSED` → `canceled`로 판정한다 | `test/work-status.test.ts`: `settledPullWorkStatus maps MERGED and CLOSED` |
| R4 | `sessionWorkStatus`가 모든 세션 레인, `nativePending`, `stoppedOnError`를 규칙대로 판정한다 | `test/work-status.test.ts`: `sessionWorkStatus maps lanes, permissions, and errors` |
| R5 | `combineWorkStatus`가 연결 세션의 권한 요청·사람 응답 대기 및 활성 비병합 결정 카드로 작업을 `for-review`로 올린다 | `test/work-status.test.ts`: `combineWorkStatus lifts to for-review on human turn or decision card` |
| R6 | `buildWorkItems`가 열린 PR 중복 제거, 로컬·원격·코디네이터 지정·원장 세션 연결, 활성 결정 카드 건수(병합 카드 이중 집계 방지), PR 없는 배정 세션, 7일 이내 병합·닫힘 PR, 프로젝트 필터(`totalCount` vs `items`)를 정확히 계산한다 | `test/work-items.test.ts`: `buildWorkItems` 테스트 묶음 |
| R7 | `groupWorkItems`가 상태 순서·기본 펼침 여부·우선순위 정렬(결정 건수 → 막힘 → 최신 시각)을 지키고, 배포 패키지에 새 파일이 포함된다 | `test/work-items.test.ts`: `groupWorkItems orders statuses, defaults, and rows`, `npm run package:zip` + `unzip -tq` |

## 5. 버린 설계

- **서버 스냅샷(`shared/contract.ts`)에 `workItems` 필드를 추가하는 방식**: PR-1은 클라이언트에서 이미 갖고 있는 `Snapshot`, `holds`, `peers`만으로 완전히 계산 가능하다. RPC 계약을 건드리지 않아 구버전·신버전 경계 위험이 없다.
- **`tracked-decisions.json`의 모든 카드를 그대로 작업 항목으로 나열하는 방식**: 원장 카드는 작업의 "결정" 단위이지 작업 자체가 아니다. 원장 카드는 기존 **내 결정**에 그대로 두고, 작업 목록에서는 연결된 PR·세션의 상태 상승(`for-review`)과 `결정 N건` 배지로 반영한다.

## 6. 열린 질문 (제안 답)

- PR-2에서 도입할 선택적 작업 저장소(`tasks.json`)와 기존 외부 프로젝트 트래커 중 무엇을 정본으로 삼을지는 다중 프로바이더 시험 뒤 결정한다(현재는 읽기 전용 미리보기만 제공).
