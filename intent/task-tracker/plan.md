# Plan: 작업 상태 5단계 규칙과 작업 목록 미리보기 (PR-1)

Spec: [spec.md](spec.md)
승인: 2026-12-03 유지관리자(세션, 2026-12-03 14:22 KST 개편 계획 추천안 일괄 승인)
상태: 승인

## 단위

세션 경로로 한 브랜치, 한 PR(`base: next`)에 PR-1 범위를 올린다. 후속 단계(PR-2 작업 저장·편집)는 별도 PR로 이어 간다.

1. **문서**: `intent/task-tracker/{intent.md,spec.md,plan.md}`, `intent/README.md` 목록 추가.
2. **상태 규칙 모듈(R1~R5)**: `shared/work-status.ts`, `test/work-status.test.ts`.
3. **작업 목록 조합 로직(R6~R7)**: `client/work-items.ts`, `test/work-items.test.ts`.
4. **작업 미리보기 화면 및 보드 연결**: `client/work-list.tsx`, `client/board.tsx`.
5. **배포 목록과 사용자 안내**: `scripts/package_release.py`, `README.md`, `OVERVIEW.md`.

## 순서

1. `shared/work-status.ts`와 `client/work-items.ts`를 구현하고 `client/work-list.tsx`를 `client/board.tsx`의 **최근 결정 기록**과 **프로젝트별 진행** 사이에 연결한다.
2. `intent/task-tracker/` 문서와 `intent/README.md`, `README.md`, `OVERVIEW.md`, `scripts/package_release.py`를 갱신한다.
3. `test/work-status.test.ts`와 `test/work-items.test.ts`를 작성해 R1~R7을 검증한다.
4. 전체 타입 검사, 테스트, 배포 ZIP 검사, 공개 저장소 위생 검사를 통과시킨 뒤 PR을 연다.

## 검증

- `npm run typecheck`
- `npm test`
- `npm run package:zip` 뒤 `unzip -tq dist/coordinator-board-<version>.zip`
- 격리된 Paseo 환경(또는 안전한 로컬 설치·복구 절차 확인 뒤)에서 플러그인 로드 및 화면 동작 확인

## 위험과 확인할 것

- `client/board.tsx`, `README.md`, `OVERVIEW.md`를 건드리는 진행 중 외부 PR과 충돌하지 않도록 수정 위치가 겹치지 않는지 diff로 확인한다.
- PR-1은 읽기 전용 미리보기이므로 버전 번호(`package.json`, `package-lock.json`)와 코디네이터 도구 계약(`shared/coordinator-contract.ts`)을 바꾸지 않는다.
- 작업이 없는 환경에서는 **작업 미리보기** 섹션이 빈 껍데기로 남지 않고 숨겨져야 한다.

---

## PR-2 단위: 작업 저장소, 상위·하위 롤업, 화면 편집 (진행 중)

PR-1은 PR #89로 `next`에 병합되었다. PR-2는 `origin/next`에서 새 브랜치로 진행한다.

### 단위

1. **스키마와 롤업(R8, R14)**: `shared/tasks.ts`, `test/task-rollup.test.ts`.
2. **작업 저장소와 RPC(R9~R12)**: `server/tasks.ts`, `index.server.ts`, `test/tasks.test.ts`.
3. **목록 병합·중복 제거와 초안 계산(R13, R14)**: `client/work-items.ts`, `client/task-items.ts`, `test/work-items.test.ts`.
4. **작업 편집 모달과 화면 연결**: `client/task-editor.tsx`, `client/work-list.tsx`, `client/project-kanban.tsx`, `client/pull-requests.tsx`, `client/board.tsx`, `index.client.tsx`.
5. **패키지 목록과 문서**: `scripts/package_release.py`, `intent/task-tracker/{spec.md,plan.md}`, `intent/README.md`, `README.md`, `OVERVIEW.md`.

### 순서

1. `shared/tasks.ts`에 버전이 있는 작업 스키마, 롤업 함수, RPC 정의를 추가하고 `server/tasks.ts`에 원자적·심볼릭 링크 거부·부분 손상 복구 저장소를 구현한다.
2. `index.server.ts`에 `board.tasks`, `board.save-task`, `board.import-open-pull-tasks` 핸들러를 등록한다(`scope.json`과 코디네이터 도구 계약은 건드리지 않는다).
3. `client/work-items.ts`와 `client/task-items.ts`에 저장된 작업과 발견된 PR·세션의 중복 제거 병합과 초안 생성 로직을 구현한다.
4. `client/task-editor.tsx`, `client/work-list.tsx`, `client/project-kanban.tsx`, `client/pull-requests.tsx`, `client/board.tsx`, `index.client.tsx`를 연결한다.
5. `test/task-rollup.test.ts`, `test/tasks.test.ts`, `test/work-items.test.ts`를 작성하고 문서와 배포 목록을 갱신한다.

### 검증

- `npm run typecheck`
- `npm test` (`test/coordinator-contract.test.ts` 포함)
- `npm run package:zip` 뒤 `unzip -tq dist/coordinator-board-<version>.zip`
- 격리된 Paseo(`--home <임시 폴더>`)에서 `paseo plugin install .` 및 로드 확인(운영 `~/.paseo`에는 배포하지 않음)

### 위험과 확인할 것

- 저장된 작업(하위 작업 포함)과 PR-1 발견된 줄에 같은 PR이나 세션이 중복 표시되지 않는지 시험으로 고정한다.
- 깨진 항목이 섞인 `tasks.json`이나 신버전 `version: 2`, 심볼릭 링크가 있어도 보드가 멈추거나 파일을 덮어쓰지 않는지 확인한다.
- `package.json` 버전과 `shared/coordinator-contract.ts` 계약 번호를 올리지 않는다.

