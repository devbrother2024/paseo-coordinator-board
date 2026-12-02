import { useDecisionInteraction } from "./decision-editing";
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import { changedDecisionMessage, sendDecision, type DecisionInput } from "../shared/decision-actions";
import { ADVICE_WAIT_MS, adviceStatus, requestRecommendation } from "../shared/recommendation";
import { HistoryMarkdown } from "./history-markdown";
import { DecisionReplyInput } from "./decision-reply";
import { SendButton } from "./send-input";
import { sessionReplyDraft } from "./decision-reply-state";
import { decisionSummary, questionFolds as titleFolds, questionParts } from "./decision-summary";
import { Button, CardHeader, SessionChip, type Theme } from "./controls";
import { useBoardLanguage } from "./language";
import type { Card } from "./model";
import { PhotoComposer, usePhotoDraft } from "./photo-composer";
import { QuestionContext } from "./question-context";
import { choiceRequest, decisionChoiceNotice } from "./choice-display";
import { foldsAsk } from "./card-steps";
import { cardInputPlaceholder, sendWords, withRequest } from "./card-input";
import { applyBlockChoice, blockPicks, blockQuestionLabel } from "../shared/question-block";
import { closeKeptQuestion } from "../shared/kept-question";
import { keptQuestionNotice, olderQuestions } from "./kept-question";

type Action = DecisionInput["action"];
type CoordinationDraft = { text: string; recipientId: string };
export type DecisionReceipt = { projectId: string; sessionId: string; version: string; source: string; project: string; recipient: string | null; recipientId: string; action: Action; answer?: string };
const wrap = { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 };
const korean = { reply: "답장", question: "질문", coordinate: "조율 요청" };
const english = { reply: "reply", question: "question", coordinate: "coordination request" };

export function ReceiptText({ receipt, theme }: { receipt: DecisionReceipt; theme: Theme }) {
  const { t } = useBoardLanguage();
  const name = receipt.recipient || t("코디네이터 세션", "coordinator session");
  const kind = receipt.action;
  return <Text accessibilityLiveRegion="polite" selectable style={{ color: theme.colors.statusSuccess }}>
    {receipt.project} · {receipt.source} · {kind === "reply" ? t(`${name}에 보냈습니다.`, `Sent to ${name}.`) : t(`${name}에 ${korean[kind]}을 보냈습니다.`, `Sent a ${english[kind]} to ${name}.`)}
  </Text>;
}

export function DecisionActions({ card, theme, hostLabel, coordinator, coordinatorTitle, open, onSent, onQueued, onClosed, receipt, clarification: renderClarification, pendingRequests, priorityLabel, embedded = false }: {
  card: Card; theme: Theme; hostLabel?: string; coordinator: string | null; coordinatorTitle?: string; open?: (id: string) => void;
  onQueued?: () => void; onClosed?: () => void; onSent: (result: DecisionReceipt) => void; receipt?: DecisionReceipt; pendingRequests?: ReactNode; priorityLabel?: string; embedded?: boolean;
  // "history" is the earlier questions and answers, shown with the card's evidence. "ask" is the question box of an
  // approval request card, the only thing the board can send from that card.
  clarification?: (part: "ask" | "history") => ReactNode;
}) {
  const { t, language } = useBoardLanguage();
  const { session } = card;
  const decision = session.decision;
  const c = theme.colors;
  const send = useRpc(sendDecision);
  const askRecommendation = useRpc(requestRecommendation);
  const closeQuestion = useRpc(closeKeptQuestion);
  const kept = keptQuestionNotice(session);
  const [showMethods, setShowMethods] = useState(false);
  const [reviewedReply, setReviewedReply] = useState<string | null>(null);
  const [replyOverflows, setReplyOverflows] = useState<boolean>();
  const [showEvidence, setShowEvidence] = useState(false);
  const [askOpen, setAskOpen] = useState(false);
  const [olderOpen, setOlderOpen] = useState(false);
  const [questionOpen, setQuestionOpen] = useState(false);
  const [titleHeights, setTitleHeights] = useState<{ fullHeight?: number; shownHeight?: number }>({});
  const [requestedFrom, setRequestedFrom] = useState<string | null>(null);
  const [requestedAt, setRequestedAt] = useState<number | null>(null);
  const [asked, setAsked] = useState(0);
  const [, setTick] = useState(0);
  // Re-render when the wait for a requested recommendation runs out.
  useEffect(() => {
    if (requestedAt === null) return;
    const left = ADVICE_WAIT_MS - (Date.now() - requestedAt);
    if (left <= 0) return;
    const timer = setTimeout(() => setTick(n => n + 1), left + 50);
    return () => clearTimeout(timer);
  }, [requestedAt]);
  const recommendationKey = useRef({ recipient: "", key: "" });
  const [selection, setSelection] = useState<number | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [coordination, setCoordination] = useState<CoordinationDraft | null>(null);
  const replyPhotos = usePhotoDraft();
  const editorPhotos = usePhotoDraft();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<[string, string] | null>(null);
  const pending = useRef(false);
  const retry = useRef({ payload: "", key: "" });
  const delivered = useRef("");
  const chosen = selection === null ? null : decision?.options?.[selection];
  const proposed = chosen?.reply || (decision?.needsInput ? undefined : decision?.recommendation);
  const reply = sessionReplyDraft(proposed, draft, reviewedReply, !!replyPhotos.photos.length, replyOverflows);
  const sendReply = { disabled: busy || replyPhotos.blocked || !reply.canSend, onPress: () => void submit("reply", reply.text, session.id, replyPhotos) };
  const inputFocus = useDecisionInteraction(!!coordination || (draft !== null && draft !== (proposed ?? "")) ||
    selection !== null || !!reviewedReply || busy || replyPhotos.blocked || !!replyPhotos.photos.length ||
    editorPhotos.blocked || !!editorPhotos.photos.length);
  const { headline, formal, evidence } = decisionSummary(card, t);
  // The header keeps the project and how long the card has waited. The session and host move to the evidence.
  const marker = [session.projectTitle, priorityLabel].filter(Boolean).join(" · ");
  const origin = [session.title, hostLabel && t(`실행 호스트 · ${hostLabel}`, `Host · ${hostLabel}`), session.sourceProjectTitle && t(`원래 소속 ${session.sourceProjectTitle}`, `From ${session.sourceProjectTitle}`)].filter(Boolean).join(" · ");
  const words = sendWords("decision", "session");
  const named = (label: string) => ({ label, accessibilityLabel: `${session.title} · ${label}` });

  function selectReply(index: number | null) {
    setSelection(index); setDraft(null); setReviewedReply(null); setShowMethods(false); setError(null);
  }
  async function submit(action: Action, text: string, recipientId: string, attachments?: ReturnType<typeof usePhotoDraft>) {
    const photos = attachments?.latest.current ?? [];
    if (!decision || formal || (!text.trim() && !photos.length) || pending.current || attachments?.blocksSubmit()) return;
    if (recipientId !== (action === "coordinate" ? coordinator : session.id)) {
      setError(["받는 세션이 바뀌었습니다. 대상을 다시 선택해 주세요.", "The recipient changed. Choose the recipient again."]); return;
    }
    const input = { projectId: session.projectId, sessionId: session.id, version: decision.version, action, recipientId, text };
    const payload = JSON.stringify([input, photos.map(photo => photo.id)]);
    if (delivered.current === payload) { setError(["이 카드에서 같은 내용을 이미 보냈습니다.", "You already sent this message from this card."]); return; }
    if (retry.current.payload !== payload) retry.current = { payload, key: "decision-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) };
    pending.current = true; setBusy(true); setError(null);
    try {
      const result = await send({ ...input, requestKey: retry.current.key, ...(photos.length ? { images: photos.map(photo => photo.image) } : {}) });
      if (!result.ok || result.recipientId !== recipientId) {
        setError(["영수증의 수신자를 확인할 수 없습니다. 원래 세션을 확인해 주세요.", "The receipt does not confirm the recipient. Check the original session."]); return;
      }
      if (result.queued) { onQueued?.(); return; }
      delivered.current = payload; attachments?.clear(); setCoordination(null);
      if (action === "reply") setDraft("");
      onSent({ projectId: session.projectId, sessionId: session.id, version: decision.version, recipientId: result.recipientId,
        project: session.projectTitle, source: session.title, recipient: action === "coordinate" ? coordinatorTitle || recipientId : session.title, action, answer: text.trim() || undefined });
    } catch (error) {
      if (error instanceof Error && error.message.includes(changedDecisionMessage)) {
        setError(["질문이나 받는 세션이 바뀌었습니다. 최신 카드를 확인해 주세요.",
          "The question or recipient changed. Check the latest card."]);
        return;
      }
      setError(["전송을 확인하지 못했습니다. 최신 카드와 받는 세션을 확인한 뒤 다시 시도해 주세요.",
        "Delivery was not confirmed. Check the latest card and recipient before retrying."]);
    } finally { pending.current = false; setBusy(false); }
  }
  // Closing a question as handled is recorded on this host only. Nothing is sent to the session.
  async function closeKept(key: string) {
    if (!kept || pending.current) return;
    pending.current = true; setBusy(true); setError(null);
    try {
      await closeQuestion({ sessionId: session.id, key });
      onClosed?.();
    } catch {
      setError(["질문을 닫지 못했습니다. 보드를 새로 고친 뒤 다시 시도해 주세요.", "Could not close the question. Refresh the board and try again."]);
    } finally { pending.current = false; setBusy(false); }
  }
  async function requestAdvice() {
    if (!decision || formal || !coordinator || decision.recommendation || decision.needsInput || pending.current || adviceSent) return;
    // A request asked again after the wait ran out is a new request, not a retry of the first.
    if (recommendationKey.current.recipient !== coordinator || advice === "late") {
      recommendationKey.current = { recipient: coordinator, key: "advice-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2) };
    }
    pending.current = true; setBusy(true); setError(null);
    try {
      const result = await askRecommendation({ projectId: session.projectId, sessionId: session.id,
        version: decision.version, coordinator, language, requestKey: recommendationKey.current.key,
        ...(advice === "late" ? { attempt: Math.min(asked + 1, 20) } : {}) });
      if (!result.ok || result.recipientId !== coordinator) throw Error();
      setRequestedFrom(coordinator);
      setRequestedAt(Date.now());
      setAsked(n => advice === "late" ? n + 1 : 1);
    } catch {
      setError(["추천 요청을 확인하지 못했습니다. 최신 카드와 코디네이터를 확인해 주세요.",
        "Could not confirm the recommendation request. Check the current card and coordinator."]);
    } finally { pending.current = false; setBusy(false); }
  }

  const targetChanged = !!coordination && coordination.recipientId !== coordinator;
  const sendCoordination = {
    disabled: busy || editorPhotos.blocked || targetChanged || (!coordination?.text.trim() && !editorPhotos.photos.length),
    onPress: () => { if (coordination) void submit("coordinate", coordination.text, coordination.recipientId, editorPhotos); },
  };
  const canCoordinate = !!coordinator && coordinator !== session.id;
  const choiceNotice = formal ? null : decisionChoiceNotice(decision);
  // A coordinator card that names options without carrying them goes back to the coordinator through the usual request box.
  const completion = decision?.source === "coordinator" && canCoordinate ? choiceRequest(choiceNotice, true) : null;
  // A session that named options without explaining them is asked in the card's own input. The person still sends it.
  const explanation = decision?.source === "conversation" ? choiceRequest(choiceNotice, false) : null;
  // A question block the session ended its message with. Its options fill the input, and the input's text says what is chosen.
  const block = formal ? undefined : decision?.block;
  const picks = block ? blockPicks(reply.text, block) : {};
  const fill = (text: string) => { setSelection(null); setReviewedReply(null); setError(null); setDraft(text); };
  const canRestore = !!decision?.recommendation && !decision.needsInput && (selection !== null || draft !== null);
  const sourceExcerpts = evidence.filter(text => text !== headline);
  const needsInputText = !proposed && !!decision?.needsInput && decision.needsInput !== headline ? decision.needsInput : "";
  const needsInputFolds = foldsAsk([needsInputText]);
  // A question the board found in the session's message shows its request sentence as the title, like a ledger card.
  const split = !formal && decision?.source === "conversation";
  const parts = split ? questionParts(headline) : { lead: "", title: headline, body: "" };
  const bodyFolds = foldsAsk([parts.body]);
  // The title keeps two lines. When that cuts it off, it opens with the body.
  const questionFolds = titleFolds({ bodyFolds, ...(split ? titleHeights : {}) });
  const measureTitle = (key: "fullHeight" | "shownHeight") => (event: LayoutChangeEvent) => {
    const height = event.nativeEvent.layout.height;
    setTitleHeights(prior => prior[key] === height ? prior : { ...prior, [key]: height });
  };
  const context = [parts.lead, decision?.contextMarkdown].filter(Boolean).join("\n\n") || undefined;
  const advice = !!coordinator && requestedFrom === coordinator ? adviceStatus(requestedAt, Date.now()) : "none";
  const adviceSent = advice === "waiting";
  const disclose = (label: string, expanded: boolean, onPress: () => void) =>
    <Pressable accessibilityRole="button" accessibilityLabel={named(label).accessibilityLabel} accessibilityState={{ expanded }}
      style={{ paddingVertical: 6, paddingHorizontal: 3 }} onPress={onPress}>
      <Text style={{ color: c.foregroundMuted, fontSize: 13, textDecorationLine: "underline" }}>{label}</Text>
    </Pressable>;
  return <View style={{ gap: 7, ...(embedded && { paddingTop: 10, borderTopWidth: 1, borderColor: c.border }) }}>
    <CardHeader theme={theme} text={marker}>
      {open && <SessionChip theme={theme} label={t("작업 세션 열기", "Open work session")} accessibilityLabel={named(t("작업 세션 열기", "Open work session")).accessibilityLabel} onPress={() => open(session.id)} />}
    </CardHeader>
    {kept?.line && <Text style={{ color: c.statusWarning, fontSize: 12, fontWeight: "600" }}>{t(...kept.line)}</Text>}
    {split ? <View>
      {/* The full title, laid out unseen at the same width, tells whether two lines cut it off. */}
      <View pointerEvents="none" aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
        style={{ position: "absolute", left: 0, right: 0, top: 0, opacity: 0 }} onLayout={measureTitle("fullHeight")}>
        <HistoryMarkdown theme={theme} source={parts.title} heading />
      </View>
      {/* While open the title is shown in full, so keep the height measured with two lines. */}
      <View onLayout={questionOpen ? undefined : measureTitle("shownHeight")}>
        <HistoryMarkdown theme={theme} source={parts.title} heading preview={!questionOpen} />
      </View>
    </View> : <HistoryMarkdown theme={theme} source={parts.title} heading />}
    {(!!parts.body || questionFolds) && <View style={{ alignItems: "flex-start", gap: 2 }}>
      {!!parts.body && <HistoryMarkdown theme={theme} source={parts.body} preview={bodyFolds && !questionOpen} />}
      {questionFolds && disclose(questionOpen ? t("접기", "Less") : t("더 보기", "More"), questionOpen, () => setQuestionOpen(v => !v))}
    </View>}
    {!formal && decision && <QuestionContext theme={theme} title={session.title} choices={decision.choices} context={context} notice={choiceNotice} />}
    {!!kept?.older.length && <View style={{ gap: 4 }}>
      <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "600" }}>{t("이 세션의 다른 결정", "Other decisions in this session")}</Text>
      {olderQuestions(kept.older, olderOpen).shown.map(item => <Text key={item.key} selectable style={{ color: c.foreground, fontSize: 13 }}>{item.question}</Text>)}
      {(() => { const more = olderQuestions(kept.older, olderOpen).more; return more && disclose(t(...more), olderOpen, () => setOlderOpen(v => !v)); })()}
    </View>}
    {completion && !coordination && <View style={wrap}>
      <Button theme={theme} {...named(t(...completion.label))} disabled={busy || replyPhotos.reading}
        onPress={() => { setError(null); setCoordination({ recipientId: coordinator!, text: t(...completion.text) }); }} />
    </View>}
    {/* A closed session is resting: a reply wakes it, so the card keeps its input (2026-12-01). A session the board can no
        longer find (archived, deleted, unreachable) takes no reply: the card says so and how to close it. */}
    {kept?.blocked ? <Text style={{ color: c.foregroundMuted }}>
      {kept.blocked === "gone"
        ? t("세션이 보관·삭제됐거나 연결할 수 없어 답을 보낼 수 없습니다. 처리됐으면 근거·이력 보기의 처리된 것으로 직접 닫기로 닫아 주세요.",
          "The session was archived, deleted or cannot be reached, so no reply can be sent. If it was handled, close it with Close as handled yourself under Evidence and history.")
        : t("세션이 오류로 멈춰 답을 보낼 수 없습니다. 작업 세션을 열어 오류를 확인해 주세요. 처리됐으면 근거·이력 보기의 처리된 것으로 직접 닫기로 닫아 주세요.",
          "The session stopped on an error, so no reply can be sent. Open the work session to check the error. If it was handled, close it with Close as handled yourself under Evidence and history.")}
    </Text> : <>
    {kept?.resting && !formal && decision && <Text style={{ color: c.foregroundMuted }}>
      {t("세션이 쉬고 있습니다. 답을 보내면 세션이 다시 깨어나 받습니다.",
        "The session is resting. Sending a reply wakes it up to take the reply.")}
    </Text>}
    {formal || !decision ? formal && (pendingRequests ?? <Text style={{ color: c.foregroundMuted }}>
      {t("승인 요청은 작업 세션에서 확인해 주세요.", "Review the approval request in the work session.")}
    </Text>) : <>

      {!coordination && <>
        {!!needsInputText && <View style={{ alignItems: "flex-start", gap: 2 }}>
          <HistoryMarkdown theme={theme} source={needsInputText} preview={needsInputFolds && !askOpen} />
          {needsInputFolds && disclose(askOpen ? t("접기", "Less") : t("더 보기", "More"), askOpen, () => setAskOpen(v => !v))}
        </View>}
        {block && <View style={{ gap: 10 }}>
          {block.questions.map((question, index) => {
            const label = blockQuestionLabel(question);
            return <View key={index} style={{ gap: 6 }}>
              {(block.questions.length > 1 || label !== headline) && <HistoryMarkdown theme={theme} source={label} heading />}
              {!!question.options.length && <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                {question.multi ? t("여러 개 선택", "Choose any that apply") : t("하나 선택", "Choose one")}
              </Text>}
              {question.options.map(option => {
                const checked = picks[index]?.includes(option.key) ?? false;
                const title = option.key + " · " + option.text;
                return <Pressable key={option.key} accessibilityRole={question.multi ? "checkbox" : "radio"}
                  accessibilityLabel={session.title + " · " + label + " · " + title} accessibilityState={{ checked, disabled: busy }} aria-checked={checked}
                  disabled={busy} onPress={() => fill(applyBlockChoice(reply.text, block, index, option.key))}
                  style={{ gap: 4, padding: 8, borderWidth: 1, borderRadius: 7, borderColor: checked ? c.accent : c.border, backgroundColor: checked ? c.surface2 : c.surface0 }}>
                  <Text style={{ color: c.foreground, fontWeight: checked ? "700" : "500" }}>
                    {checked ? "✓ " : ""}{title}{option.recommended ? " · " + t("추천", "Recommended") : ""}
                  </Text>
                  {showEvidence && ([[t("고르면", "Outcome"), option.does], [t("장점", "Benefits"), option.pros], [t("대가", "Trade-offs"), option.cons]] as const)
                    .map(([name, text]) => text ? <Text key={name} style={{ color: c.foregroundMuted, fontSize: 12 }}>{name} · {text}</Text> : null)}
                </Pressable>;
              })}
            </View>;
          })}
          {!!block.recommend && <View style={{ ...wrap, alignItems: "baseline", flexWrap: "nowrap" }}>
            <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "600", flexShrink: 0 }}>{t("추천", "Recommendation")}</Text>
            <View style={{ flexShrink: 1 }}><HistoryMarkdown theme={theme} source={block.recommend} /></View>
          </View>}
          {!!block.recommendedReply && !reply.text.includes(block.recommendedReply) && <View style={wrap}>
            <Button theme={theme} disabled={busy} {...named(t("추천 답 넣기", "Use recommendation"))} onPress={() => fill(withRequest(reply.text, block.recommendedReply!))} />
          </View>}
        </View>}
        {explanation && <View style={wrap}>
          <Button theme={theme} disabled={busy} {...named(t(...explanation.label))} onPress={() => fill(withRequest(reply.text, t(...explanation.text)))} />
        </View>}
        {!!decision.options?.length && <View style={wrap}>{decision.options.map((option, index) =>
          <Button key={index} theme={theme} label={option.label} selected={selection === index}
            accessibilityLabel={named(t("선택", "Choose") + " · " + option.label).accessibilityLabel} disabled={busy}
            onPress={() => selectReply(index)} />)}</View>}
        <PhotoComposer theme={theme} draft={replyPhotos} disabled={busy}>
          <DecisionReplyInput {...inputFocus} send={sendReply} theme={theme} value={reply.text} onChangeText={setDraft}
            accessibilityLabel={named(t("보낼 내용", "Message text")).accessibilityLabel}
            placeholder={t(...cardInputPlaceholder.decision)}
            maxLength={24000} disabled={busy} reviewRequired={reply.needsReview} onReview={() => setReviewedReply(proposed ?? null)} onOverflowChange={setReplyOverflows} />
        </PhotoComposer>
        <View style={{ ...wrap, alignItems: "center" }}>
          <SendButton theme={theme} label={t(...words.label)} accessibilityLabel={named(t(...words.name)).accessibilityLabel} send={sendReply} selected={!sendReply.disabled} />
          {words.to && <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t(...words.to)}</Text>}
        </View>
        <View style={{ ...wrap, alignItems: "center" }}>
          {!proposed && !decision.needsInput && coordinator && (adviceSent
            ? <Text accessibilityLiveRegion="polite" style={{ color: c.statusSuccess }}>{t("추천 요청됨 · 코디네이터 답변 대기", "Recommendation requested · Awaiting coordinator")}</Text>
            : <>
              {advice === "late" && <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                {t("코디네이터가 아직 추천을 남기지 않았습니다.", "The coordinator has not left a recommendation yet.")}
              </Text>}
              <Button theme={theme} {...named(advice === "late" ? t("추천 다시 요청", "Ask again") : t("코디네이터에 추천 요청", "Ask coordinator for a recommendation"))}
                disabled={busy} onPress={() => void requestAdvice()} />
            </>)}
          {(canRestore || canCoordinate) && disclose(showMethods ? t("다른 방법 접기", "Hide alternatives") : t("다른 방법", "Other actions"), showMethods, () => setShowMethods(v => !v))}
        </View>
        {showMethods && <View style={wrap}>
          {canRestore && <Button theme={theme} {...named(t("추천 답장으로 돌아가기", "Restore suggested reply"))} disabled={busy} onPress={() => selectReply(null)} />}
          {canCoordinate && <Button theme={theme} {...named(t("코디네이터에 조율 요청", "Ask coordinator to coordinate"))} disabled={busy || replyPhotos.reading}
            onPress={() => { setError(null); setCoordination({ recipientId: coordinator, text: "" }); }} />}
        </View>}
      </>}
      {coordination && <View style={{ gap: 7 }}>
        <Text style={{ color: c.foregroundMuted }}>{t("받는 곳", "Recipient")} · {targetChanged ? coordination.recipientId : coordinatorTitle || coordinator}</Text>
        {targetChanged && <Text style={{ color: c.statusWarning }}>{t("코디네이터가 교체되었습니다. 취소하고 새 수신자를 확인해 주세요.", "The coordinator changed. Cancel and check the new recipient.")}</Text>}
        <PhotoComposer theme={theme} disabled={busy || targetChanged} draft={editorPhotos}>
          <DecisionReplyInput {...inputFocus} send={sendCoordination} theme={theme} accessibilityLabel={named(t("조율 요청 내용", "Coordination request text")).accessibilityLabel}
            placeholder={t("조율 요청 내용을 입력하세요", "Write your coordination request")} value={coordination.text}
            disabled={busy || targetChanged} maxLength={24000} onChangeText={text => setCoordination({ ...coordination, text })} />
        </PhotoComposer>
        <View style={wrap}>
          <SendButton theme={theme} {...named(busy ? t("전송 중…", "Sending…") : t("코디네이터에 조율 요청 보내기", "Send request to coordinator"))} send={sendCoordination} />
          <Button theme={theme} {...named(t("취소", "Cancel"))} disabled={busy || editorPhotos.reading} onPress={() => { setCoordination(null); setError(null); editorPhotos.clear(); }} />
        </View>
      </View>}
    </>}
    </>}
    {(formal || !decision) && renderClarification?.("ask")}
    <View style={{ alignItems: "flex-start", gap: 4 }}>
      {disclose(showEvidence ? t("근거·이력 접기", "Hide evidence and history") : t("근거·이력 보기", "Evidence and history"), showEvidence, () => setShowEvidence(v => !v))}
      {showEvidence && !!origin && <Text selectable style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("작업 세션", "Work session")} · {origin}</Text>}
      {showEvidence && decision?.recommendationReason && <View style={{ gap: 3 }}>
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("추천 이유", "Reason for recommendation")}</Text>
        <HistoryMarkdown theme={theme} source={decision.recommendationReason} />
      </View>}
      {showEvidence && sourceExcerpts.map(text => <HistoryMarkdown key={text} theme={theme} source={text} muted />)}
      {showEvidence && renderClarification?.("history")}
      {showEvidence && !!kept?.verdictEvidence && <Text selectable style={{ color: c.foregroundMuted, fontSize: 12 }}>
        {t("코디네이터 판단 근거", "Coordinator's evidence")} · {kept.verdictEvidence}
      </Text>}
      {/* Closing it yourself stays possible, out of the way: the coordinator judges whether a question was handled. */}
      {showEvidence && kept && <Pressable accessibilityRole="button" accessibilityLabel={named(t("처리된 것으로 직접 닫기", "Close as handled yourself")).accessibilityLabel}
        disabled={busy} style={{ paddingVertical: 4, paddingHorizontal: 3 }} onPress={() => void closeKept(kept.key)}>
        <Text style={{ color: c.foregroundMuted, fontSize: 12, textDecorationLine: "underline" }}>{t("처리된 것으로 직접 닫기", "Close as handled yourself")}</Text>
      </Pressable>}
    </View>
    {receipt && <ReceiptText receipt={receipt} theme={theme} />}
    {!!error && <Text accessibilityLiveRegion="polite" selectable style={{ color: c.statusDanger }}>{t(...error)}</Text>}
  </View>;
}
