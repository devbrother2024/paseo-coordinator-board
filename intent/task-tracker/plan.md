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
