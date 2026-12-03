import type { PluginServerContext } from "@getpaseo/plugin/server";
import { nextRecommendationAttempt, pendingRecommendationPrompt, requestRecommendation } from "../shared/recommendation";
import { messageUuid, type DecisionSender } from "./decisions";

// `attempt` above 1 marks a request asked again after no recommendation came. It also makes the text differ, so the
// sender does not take it for the first request (Bugbot on #85).
export function recommendationPrompt(sessionId: string, language: "ko" | "en", attempt = 1) {
  const target = JSON.stringify({ sessionId });
  const ordinal = (n: number) => n + (n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th");
  const again = attempt > 1
    ? language === "en"
      ? `Asked again (${ordinal(attempt)} time): no recommendation or judgment came for the earlier request. `
      : `다시 요청(${attempt}번째): 앞서 보낸 추천 요청에 추천이나 판단이 아직 없습니다. `
    : "";
  return again + (language === "en"
    ? `Review only this decision card: ${target}. Use read_board_conversation to check the latest source. If a person must decide, use classify_board_conversation to save content.question as one concrete question. Propose one ready-to-send reply in content.recommendation with a brief recommendationReason grounded in the evidence or an established preference. Label it as a proposal, never as the person's decision. If essential information is missing, record exactly what is needed in content.needsInput. If the question names options by label only, such as "B", put every option with what it does in content.options so the card can be decided on the board alone. Don't invent a title, preference, approval or a fact. If the question has already been resolved, classify the evidence accordingly. If this card is a question kept from the session's conversation and nothing is left for the person to decide (it was handled, or it was not a question), close it with the judge_open_question action of board_action: verdict handled with the evidence (which message, reply or card), after finding its key with list_open_questions. A classification alone does not close such a card. This request only updates the card. Do not message the worker or carry out the proposed action.`
    : `결정 카드 한 건만 검토해 주세요. 대상은 ${target}입니다. read_board_conversation으로 최신 발췌를 읽고, 사람 결정이 필요하면 classify_board_conversation의 content.question에 결정할 질문 한 문장을 기록하세요. 대화 근거나 이미 정한 기준으로 추천할 수 있으면 content.recommendation에 바로 보낼 완결된 답장 한 개, recommendationReason에 그 이유를 짧게 적으세요. 사용자가 이미 결정했다고 표현하지 마세요. 질문이 "B"처럼 이름표만 가리키면 모든 선택지와 고르면 달라지는 점을 content.options에 옮겨 보드만 보고 정할 수 있게 하세요. 필수 정보가 부족하면 content.needsInput에 무엇을 알려줘야 하는지 적고 제목·취향·승인·사실을 지어내지 마세요. 이미 해결됐다면 근거에 맞게 분류하세요. 이 카드가 세션 대화에서 남은 질문이고 사람이 정할 것이 없다면(이미 처리됐거나 질문이 아니었다면), board_action의 judge_open_question으로 handled와 근거(어느 글·답·카드인지)를 기록해 닫으세요. 질문 key는 list_open_questions로 찾습니다. 분류만으로는 이런 카드가 닫히지 않습니다. 이번에는 이 카드만 갱신하고 작업자에게 메시지를 보내거나 추천한 행동을 실행하지 마세요.`);
}

export function registerRecommendation(server: PluginServerContext, decisions: DecisionSender) {
  server.handle(requestRecommendation, (input, { paseo }) => {
    const receipts = decisions.receipts();
    const own = messageUuid(input.requestKey);
    const text = pendingRecommendationPrompt(receipts, input.sessionId, input.version, own)
      ?? recommendationPrompt(input.sessionId, input.language,
        nextRecommendationAttempt(receipts, input.sessionId, input.version, own, Date.now()));
    return decisions.send(paseo, {
      projectId: input.projectId,
      sessionId: input.sessionId,
      version: input.version,
      requestKey: input.requestKey,
      recipientId: input.coordinator,
      action: "coordinate",
      text,
    });
  });
}
