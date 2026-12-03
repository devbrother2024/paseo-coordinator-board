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

- PR-2에서 도입한 선택적 작업 저장소(`tasks.json`)와 기존 외부 프로젝트 트래커 중 무엇을 정본으로 삼을지는 다중 프로바이더 시험 뒤 결정한다.

---

## 7. PR-2 확장 계약: 작업 저장소, 상위·하위 롤업, 화면 직접 편집

승인: 2026-12-03 유지관리자(세션)
상태: 승인

### 7.1 범위

- 2단계(PR-2)는 별도 파일 `tasks.json` 저장소(`shared/tasks.ts`, `server/tasks.ts`), 상위·하위 작업 1단계 구조와 상태 롤업, 화면에서 작업 만들기·편집, 세션이나 PR에서 **task로 만들기**, 설정의 **열린 PR 모두 가져오기**를 다룬다.
- `scope.json`과 `shared/coordinator-contract.ts`(코디네이터 도구 계약 1번)는 변경하지 않는다. 코디네이터 도구 연동은 PR-3 범위다.

### 7.2 저장 형식 (`$PASEO_HOME/plugin-data/coordinator-board/tasks.json`)

```json
{
  "version": 1,
  "prefix": "T",
  "next": 3,
  "tasks": [
    {
      "key": "T-1",
      "title": "작업 제목",
      "description": "",
      "externalNote": "현재 상태 한 줄 메모",
      "internalNote": "",
      "status": "in-progress",
      "statusBy": "person",
      "statusRule": "rollup",
      "projectId": "proj-alpha",
      "parent": null,
      "tags": [],
      "links": {
        "sessions": [{ "sessionId": "worker-1", "serverId": "host-b", "role": "worker", "by": "person" }],
        "pulls": [{ "repo": "owner/alpha", "number": 12, "by": "person" }],
        "documents": [],
        "urls": [],
        "decisions": []
      },
      "dismissed": [],
      "version": 1,
      "createdAt": "2026-12-03T01:00:00.000Z",
      "updatedAt": "2026-12-03T01:00:00.000Z"
    }
  ]
}
```

- **버전과 마이그레이션 여지**: 최상위 `version: 1`을 두고 `parseStoredTasks`를 거쳐 읽는다. 현재 버전보다 큰 `version`을 만나면 `fileError: "unsupported-version"`을 돌려주고 쓰기를 거부해 신버전 파일을 덮어쓰지 않는다.
- **깨진 항목 격리**: `tasks` 배열을 항목별로 `taskSchema.safeParse`한다. 깨진 항목은 건너뛰고 `skippedCount`로만 보고하며, 읽을 수 있는 나머지 작업은 정상 표시한다. 건너뛴 항목의 `key` 번호도 `next` 계산에 반영해 번호 충돌을 막는다.
- **원자적 저장과 경로 안전**: 임시 파일(`flag: "wx"`, `mode: 0o600`)에 쓴 뒤 `renameSync`로 교체한다. `openNoFollowSync`와 `lstatSync`로 심볼릭 링크 대상에 대한 읽기와 쓰기를 모두 거부한다(`fileError: "unsafe-path"`, `error: "file-unwritable"`).
- **제어·양방향 문자 정제**: `title`, `externalNote`, 가져온 PR 제목은 저장 전에 제어 문자와 양방향 제어 문자를 공백으로 치환하고 최대 200자로 자른다. 문서 경로는 정규화된 상대 경로만, URL은 `http(s)`만 허용한다.
- **낙관적 동시성**: 수정 시 `expectedVersion`이 현재 `version`과 다르면 `{ ok: false, error: "conflict", current }`를 돌려주어 초안을 보존한 채 최신 내용을 확인하게 한다.
- **상한**: 활성 작업 최대 2,000건(`MAX_ACTIVE_TASKS`).

### 7.3 상위·하위 작업과 롤업 (`shared/tasks.ts`)

- **깊이 1단계 제한**: 이미 `parent`가 있는 작업 아래에 자식을 둘 수 없고, 이미 자식이 있는 작업을 다른 작업의 하위로 옮길 수 없으며, 자기 자신을 상위로 지정할 수 없다.
- **상위 작업은 PR 금지**: 자식이 있는 작업은 `links.pulls`를 가질 수 없고(`parent-cannot-have-pulls`), 이미 PR이 연결된 작업 아래에는 자식을 둘 수 없다.
- **상위 상태 롤업 순서(`rollupTaskStatus`)**:
  1. 모든 자식이 `canceled` → `canceled`
  2. 모든 자식이 `done` 또는 `canceled` → `done`
  3. 자식 중 `in-progress`가 하나라도 있으면 → `in-progress`
  4. 자식 중 `for-review`가 하나라도 있으면 → `for-review`
  5. `done`과 `queued`(또는 `canceled`)가 섞였으면 → `in-progress`
  6. 그 밖은 → `queued`
- 자식이 있는 상위 작업의 상태는 직접 수정할 수 없다(`parent-status-derived`). 자식 생성·수정·이동 시 영향받는 상위 작업의 `status`(`statusBy: "rule"`, `statusRule: "rollup"`)와 `closedAt`이 함께 갱신된다.

### 7.4 RPC 계약 (`shared/tasks.ts`, `index.server.ts`)

- `board.tasks`: 저장된 작업 목록, `prefix`, `skippedCount`, `fileError` 조회.
- `board.save-task`: 작업 생성(`key` 생략, `title` 필수)과 수정(`key`, `expectedVersion` 필수). 결과는 `{ ok: true, task }` 또는 `{ ok: false, error, current? }`.
- `board.import-open-pull-tasks`: 열린 PR 목록을 받아 아직 어떤 작업에도 연결되지 않은 PR만 작업으로 일괄 생성(멱등, 이미 연결된 PR은 `skippedExisting`으로 집계).

### 7.5 화면 병합, 중복 제거, 편집 (`client/work-items.ts`, `client/task-items.ts`, `client/work-list.tsx`, `client/task-editor.tsx`)

- **발견된 줄과의 중복 제거**: 저장된 작업(하위 작업 포함)에 연결된 PR(`pullKey`)과 세션(`[serverId, sessionId]`)은 PR-1의 발견된 줄에서 빼고 저장된 작업 한 줄로 합친다. 저장된 작업 줄에는 연결된 PR·세션의 실시간 칩, 막힘 표시, 활성 결정 건수(`trackedCoverage`로 이중 집계 방지)를 함께 표시한다.
- **작업 만들기와 편집**: **작업** 섹션 머리에서 **새 작업**, 각 저장된 작업 줄에서 **편집**과 **하위 작업 추가**를 연다. 하위 작업은 상위 작업 아래 들여 쓰고 상위에 `완료/전체`(`done/total`) 배지를 보인다.
- **세션이나 PR에서 task로 만들기**: 발견된 작업 줄, 세션 칸반 카드, PR 카드에서 이미 연결된 작업이 없으면 **task로 만들기**(PR-1 상태 규칙으로 초기 상태를 채움)를, 이미 연결되어 있으면 `T-n · 작업` 편집 버튼을 보인다.
- **열린 PR 모두 가져오기**: 설정 화면에서 아직 작업에 연결되지 않은 열린 PR 수를 보여 주고 한 번에 가져온다.

### 7.6 PR-2 요구사항과 시험

| 요구 | 내용 | 시험 |
|---|---|---|
| R8 | 상위·하위 롤업(`rollupTaskStatus`)이 6단계 우선순위와 `done/total` 집계를 정확히 계산하고, 고아·자기참조 상위를 안전하게 무시한다 | `test/task-rollup.test.ts`: `rollupTaskStatus` 묶음 |
| R9 | `TaskStore`가 단조 키 생성(`T-1`, `T-2`), `closedAt` 생명주기, 낙관적 동시성 충돌(`conflict` + `current`), `0o600` 원자적 쓰기를 보장한다 | `test/tasks.test.ts`: `creates tasks...`, `rejects stale expectedVersion...` |
| R10 | 깊이 1단계 제한, 상위 작업 PR 금지, 상위 상태 직접 수정 거부, 자식 변경 시 상위 롤업 동기화가 서버에서 강제된다 | `test/tasks.test.ts`: `enforces parent/child depth 1...` |
| R11 | 깨진 항목 하나가 나머지 유효 작업 로드를 막지 않고 `skippedCount`와 키 번호 충돌 방지를 유지하며, 신버전·깨진 JSON·심볼릭 링크는 덮어쓰지 않고 거부한다 | `test/tasks.test.ts`: `skips individual corrupted task records...`, `refuses to overwrite...`, `rejects symbolic links...` |
| R12 | 열린 PR 일괄 가져오기가 멱등하게 동작하고 제어·양방향 문자를 정제하며, 서버 RPC가 `scope.json`과 코디네이터 도구 계약을 건드리지 않는다 | `test/tasks.test.ts`: `imports open pull requests idempotently...`, `server registration exposes task RPCs...`, `test/coordinator-contract.test.ts` |
| R13 | 저장된 작업(상위·하위 포함)과 발견된 PR·세션 줄이 중복 없이 한 줄로 합쳐지고, 프로젝트 필터에서 자식이 맞으면 상위 작업이 롤업과 함께 유지된다 | `test/work-items.test.ts`: `merges saved tasks with discovered PRs and sessions...`, `keeps parent task visible under project filter...` |
| R14 | 세션·PR·발견된 작업에서 만드는 초안이 PR-1 상태 규칙(`sessionWorkStatus`, `pullWorkStatus`)을 재사용하고, 한국어 오류 문구에 em dash가 없다 | `test/task-rollup.test.ts`: `parsePullInput and client task helpers` 묶음 |

### 7.7 PR-2 버린 설계

- **`scope.json` 안에 `tasks` 키를 넣는 방식**: `scope.json`은 이미 호스트 설정·판단·이력이 모여 있어 크고, 어떤 변경이든 전체 파일을 다시 쓴다. 별도 `tasks.json`으로 분리해 롤백 시 구버전 보드가 파일을 무시하게 하고 `scope.json` 회귀 위험을 없앴다.
- **PR-2에서 코디네이터 `board_action`에 `list_tasks`·`save_task`를 같이 넣는 방식**: 저장소·편집 UI 검증과 코디네이터 도구 안내·배정 자동 생성(PR-3)을 분리해야 리뷰와 되돌리기가 작고 명확하다.

