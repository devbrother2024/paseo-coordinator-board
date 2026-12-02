# Spec: 세션 대화의 질문 카드와 보드 답 말풍선

Intent: [intent.md](intent.md)
승인: 2026-12-02 유지관리자(세션)
상태: 구현됨 (PR #75, #76, #77, #78, #80, #84)

## 1. 범위

세션 대화 화면의 플러그인 타임라인 항목 둘(질문 카드, 보드 답 말풍선)과, 질문 카드가 부르는 답 확인 RPC. 이 폴더를 만든 이유: 서버와 화면 사이의 RPC 계약(`board.chat-question-state`)이 생기고 바뀌었다(intent/README "언제 만드나"의 계약 항목).

## 2. 동작 계약

### 2.1 타임라인 변환 (`index.client.tsx`, `shared/chat-question.ts`)

- `assistant_message`: 다 쓴 글(`phase: "complete"`)이 맞는 `board-question` 블록으로 끝나면 `board-question-message` v1 항목 `{ key, text, block }`으로 바꾼다. `key`는 글 전체로 만든 이름(`messageKey`), `text`는 블록을 뺀 글이다. 쓰는 중인 글, 블록이 없거나 틀린 글은 그대로 둔다. `board-question` 글자가 없으면 펜스를 훑지 않는다.
- `user_message`: 보드 답의 꼴(`[Coordinator Board · …]` 줄, JSON 한 줄, 빈 줄, 사람 글)이면 `board-reply-message` v1 항목 `{ heading, answer, text, asked }`로 바꾼다. `asked`는 카드 정보 `questions[].text`를 한 줄씩(제어 문자 제거, 160자), 답 글이 이미 담은 것은 빼고, 셋까지와 남은 개수(`+N`). 사진이 붙은 보드 답은 사진 항목이 같은 방식으로 사람 글만 보인다.

### 2.2 답 확인 RPC `board.chat-question-state`

- 입력: `{ sessionId (1~256자), key (1~64자) }`.
- 서버(`server/operations.ts`): 그 세션 기록의 최근 128개 항목을 읽어 `questionAnswer(entries, key)`를 돌려준다. 읽지 못하면 `unknown`.
- 출력(`chatQuestionStateSchema`):
  - `{ state: "open" }`: 그 글은 있고, 선택지를 가리킨 사람 글이 아직 없다.
  - `{ state: "unknown" }`: 그 글이 읽은 범위 밖이거나 블록을 읽지 못했다.
  - `{ state: "answered", reply, viaBoard, picks }`: `picks`는 질문 번호(문자열)별로 고른 키(#84에서 더함). 질문마다 그 질문의 선택지를 가리킨 첫 사람 글에서만 읽는다. `reply`는 그 글들을 줄로 이은 것(4,000자), `viaBoard`는 첫 답 글이 보드 답이었는지.
- 답으로 세는 글(`answerPicks`): 카드가 쓰는 줄(`Q1 · 질문: A · 선택지`), 질문 id 뒤의 키(`Q1은 A`, `Q1: A로`, `Q1 A`), 질문이 하나일 때 키만 있거나 키 뒤에 문장부호·조사(로, 으로, 안)가 붙은 글. 키가 다른 글자·숫자에 붙거나(`A2UI`, `Q10`) 키 뒤에 낱말이 오면(`A quick question`) 세지 않는다. 다른 세션이 보낸 메시지는 `user_message`가 아니라 세지 않는다.

### 2.3 화면 (`client/chat-question.tsx`, 상태 계산은 `chatCardView`)

- 답 확인은 카드가 뜰 때와 세션 상태(쉬는 중, 일하는 중)가 바뀔 때 다시 부른다.
- 답한 질문은 고른 선택지만 보이고 접힌다. 모든 질문에 답이 있으면 블록 전체가 접히고 추천 줄과 **추천 답 넣기**가 빠진다. 머리에 **보드에서 답함**, **답함**, **일부 답함** 중 하나.
- **선택지 다시 보기**는 누른 그 답(`picks`)에만 적용된다. 다른 질문에 새 답이 오면 다시 접힌다. 다시 보는 동안에도 보낸 선택은 체크로 남는다.
- 선택지를 누르면 입력창에 초점을 준 뒤 줄을 쓴다(Paseo는 살아 있는 입력창에만 화면에 쓴다). 입력창에 아직 답하지 않은 질문의 줄이 있으면 "아직 보내지 않았습니다"를 보인다.

### 2.4 호환

- RPC는 같은 플러그인 안의 화면과 서버 사이 계약이고 둘은 한 설치 ZIP으로 함께 바뀐다. 설치가 바뀌는 순간 옛 화면이 새 서버를 부르면 출력에 모르는 칸(`picks`)이 더해질 뿐이다. 새 화면이 옛 서버를 부르면 `picks`가 없어 출력 검증에 실패하고, 화면은 그 오류를 무시해 `unknown`(접지 않음, 고를 수 있음)으로 남는다. 어느 쪽도 답하지 않은 질문을 답함으로 보이지 않는다.
- 저장하는 데이터는 없다. 타임라인 항목은 그릴 때마다 다시 만든다.

## 3. 경계와 실패 처리

- 대화 화면 카드는 아무것도 보내지 않는다. 입력창에 쓰기만 한다.
- 입력창을 찾지 못하면(세션이 닫혔거나 이 클라이언트가 모르는 세션) 선택지를 누를 수 없고 보드 카드에서 답할 수 있다고 안내한다.
- 기록 읽기 실패, 범위 밖, 블록을 다시 읽지 못함은 모두 `unknown`이고 카드는 열린 채로 남는다.

## 4. 요구사항과 시험

| 요구 | 내용 | 시험 |
|---|---|---|
| R1 | 다 쓴 글의 블록만 카드가 되고, 쓰는 중·블록 없음·틀린 블록·다른 펜스 속 블록은 그대로 | `test/chat-question.test.ts` "a finished message ending in a question block…", "a message without a valid block…" |
| R2 | 선택지를 가리킨 글만 답이고, 다른 요청·되묻는 글·글로만 쓴 보드 답은 아니다 | 같은 파일 "a question message is answered by the first message…", "which option a reply names" |
| R3 | 부분 답은 그 질문만 접고 뒤에 온 다른 질문의 답도 센다 | 같은 파일 "a reply to one question of two leaves the other open…" |
| R4 | 같은 질문의 나중 답은 첫 답을 덮지 않고, 다시 보기는 다음 답까지만 | 같은 파일 "a later reply never replaces a question's first answer…" |
| R5 | 접힌 카드에 답 글을 다시 싣지 않고, 고른 선택지가 없으면 접지 않는다 | 같은 파일 "a folded question shows the chosen options…" |
| R6 | 보드 답은 사람 글과 답한 질문만 보이고 원문은 펼쳐서 | 같은 파일 "only the board's own reply shape…", "a board reply in the conversation…", "a board reply says which question it answers…" |
| R7 | 출력 검증이 화면과 서버에서 같은 스키마 | 같은 파일의 `chatQuestionStateSchema.safeParse` 확인 |
| R8 | 화면: 카드, 입력창 줄 채우기, 미전송 표시, 접힘과 다시 보기 | 설치 뒤 세션 대화에서 확인 |

## 5. 버린 설계

- 답 상태에 고른 값을 싣지 않고 화면이 `reply`를 다시 읽기: 이어 붙인 글에서 나중 보드 줄이 이겼다.
- 블록 전체 한 번 접기: 부분 답에서 남은 질문이 숨었다.
- 질문 뒤 첫 사람 글을 답으로 보기: 무관한 글에 접혔다.

## 6. 열린 질문 (제안 답)

- 기록 128개 밖의 오래된 질문: 지금은 `unknown`으로 열어 둔다(제안: 그대로. 답을 손에 쥐지 않고 접지 않는다).
