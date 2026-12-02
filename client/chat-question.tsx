import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useAgent, useComposers, useRpc } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { applyBlockChoice, blockPicks, blockQuestionLabel } from "../shared/question-block";
import { chatCardView, chatQuestionState, type BoardReplyMessage, type ChatQuestion, type ChatQuestionState } from "../shared/chat-question";
import { withRequest } from "./card-input";
import { Button } from "./controls";
import { HistoryMarkdown } from "./history-markdown";
import { BoardLanguageProvider, useBoardLanguage } from "./language";

type Props = PluginTimelineItemProps<ChatQuestion>;

// A session message that ended in a question block, drawn in the session's own conversation: the text, then each
// question with its options. Choosing an option writes its line into the session's input, as on the board card; the
// input's text says what is chosen, and nothing is sent until the person sends it.
function Body({ agentId, item, theme }: Props) {
  const { t } = useBoardLanguage();
  const c = theme.colors;
  const { text, block } = item.data;
  const composer = useComposers({ agentId })[0];
  const prompt = composer?.prompt ?? "";
  // Whether the person already answered, asked again when the session starts or stops a turn (an answer starts one).
  // Not on every update: a running session updates often and each card would read its record again.
  const readState = useRpc(chatQuestionState);
  const activity = useAgent(agentId, agent => agent.status);
  const [answer, setAnswer] = useState<ChatQuestionState>({ state: "unknown" });
  // The answer the person reopened the options for. A later answer (another question answered) folds again.
  const [reopened, setReopened] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void readState({ sessionId: agentId, key: item.data.key }).then(next => { if (active) setAnswer(next); }).catch(() => {});
    return () => { active = false; };
  }, [readState, agentId, item.data.key, activity]);
  const typed = composer ? blockPicks(prompt, block) : {};
  // The whole block folds once every question has a choice. Until then each answered question folds on its own and the
  // others stay open to choose from.
  const { seen, answered, folded, done: doneList, picks } = chatCardView(answer, block, typed, reopened);
  const done = (index: number) => doneList[index];
  const fill = (next: string) => {
    if (!composer) return;
    // Paseo writes into the input on screen only while that input is live; otherwise the text goes to the saved draft
    // and the input on screen stays empty. Focus first so the input is live, then write (2026-11-26: the card showed
    // A chosen while the input looked empty).
    const write = () => composer.setPrompt(next);
    void composer.focus().then(write, write);
  };
  return <View style={{ gap: 12 }}>
    {!!text && <HistoryMarkdown theme={theme} source={text} />}
    <View style={{ gap: 10, padding: 12, borderWidth: 1, borderRadius: 10, borderColor: c.border, backgroundColor: c.surface1 }}>
      {answered && <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
        {!answered.complete ? t("일부 답함", "Partly answered")
          : answered.viaBoard ? t("보드에서 답함", "Answered from the board") : t("답함", "Answered")}
      </Text>}
      {block.questions.map((question, index) => {
        const label = blockQuestionLabel(question);
        // Folded, a question shows only the options the answer chose.
        const closed = done(index);
        const shown = closed ? question.options.filter(option => picks[index]?.includes(option.key)) : question.options;
        return <View key={index} style={{ gap: 6 }}>
          <HistoryMarkdown theme={theme} source={label} heading />
          {!closed && !!question.options.length && <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
            {question.multi ? t("여러 개 선택", "Choose any that apply") : t("하나 선택", "Choose one")}
          </Text>}
          {shown.map(option => {
            const checked = picks[index]?.includes(option.key) ?? false;
            const title = option.key + " · " + option.text;
            return <Pressable key={option.key} accessibilityRole={question.multi ? "checkbox" : "radio"}
              accessibilityLabel={label + " · " + title} accessibilityState={{ checked, disabled: !composer }} aria-checked={checked}
              disabled={!composer || closed} onPress={() => fill(applyBlockChoice(prompt, block, index, option.key))}
              style={{ gap: 4, padding: 8, borderWidth: 1, borderRadius: 7, borderColor: checked ? c.accent : c.border, backgroundColor: checked ? c.surface2 : c.surface0 }}>
              <Text style={{ color: c.foreground, fontWeight: checked ? "700" : "500" }}>
                {checked ? "✓ " : ""}{title}{option.recommended ? " · " + t("추천", "Recommended") : ""}
              </Text>
              {!closed && ([[t("고르면", "Outcome"), option.does], [t("장점", "Benefits"), option.pros], [t("대가", "Trade-offs"), option.cons]] as const)
                .map(([name, detail]) => detail ? <Text key={name} style={{ color: c.foregroundMuted, fontSize: 12 }}>{name} · {detail}</Text> : null)}
            </Pressable>;
          })}
        </View>;
      })}
      {!!answered && <View style={{ gap: 6 }}>
        <View style={{ flexDirection: "row" }}>
          <Button theme={theme} label={t("선택지 다시 보기", "Show the options")} onPress={() => setReopened(seen)} />
        </View>
      </View>}
      {Object.keys(typed).some(index => !done(Number(index))) && <Text accessibilityLiveRegion="polite" style={{ color: c.statusWarning, fontSize: 12 }}>
        {t("입력창에 넣었습니다. 아직 보내지 않았습니다. 입력창에서 보내야 세션에 전달됩니다.",
          "Written into the input, not sent yet. Send it from the input to reach the session.")}
      </Text>}
      {!folded && !!block.recommend && <View style={{ flexDirection: "row", gap: 6, alignItems: "baseline" }}>
        <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "600", flexShrink: 0 }}>{t("추천", "Recommendation")}</Text>
        <View style={{ flexShrink: 1 }}><HistoryMarkdown theme={theme} source={block.recommend} /></View>
      </View>}
      {folded ? null : composer
        ? !!block.recommendedReply && !prompt.includes(block.recommendedReply) && <View style={{ flexDirection: "row" }}>
          <Button theme={theme} label={t("추천 답 넣기", "Use recommendation")} onPress={() => fill(withRequest(prompt, block.recommendedReply!))} />
        </View>
        : <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
          {t("이 세션이 열려 있을 때 선택지를 고를 수 있습니다. 보드 카드에서도 답할 수 있습니다.",
            "Options can be chosen while this session is open. You can also answer from the board card.")}
        </Text>}
    </View>
  </View>;
}

export function ChatQuestionMessage(props: Props) {
  return <BoardLanguageProvider><Body {...props} /></BoardLanguageProvider>;
}

// A reply the board sent for a card, in the session's conversation: the person's words, with the board's heading and
// context folded away behind a toggle.
function ReplyBody({ item, theme }: PluginTimelineItemProps<BoardReplyMessage>) {
  const { t } = useBoardLanguage();
  const [raw, setRaw] = useState(false);
  const c = theme.colors;
  return <View style={{ alignSelf: "flex-end", maxWidth: "95%", padding: 12, gap: 6, borderRadius: 12, backgroundColor: c.surface2 }}>
    <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
      {item.data.kind === "request" ? t("보드에서 보낸 요청", "Request sent from the board")
        : item.data.kind === "question" ? t("보드에서 보낸 질문", "Question sent from the board") : t("보드에서 보낸 답", "Reply sent from the board")}
      {item.data.heading ? " · " + item.data.heading : ""}
    </Text>
    {/* What the reply answers, so a reply to an old question still reads on its own. */}
    {!raw && item.data.asked.length > 0 && <View style={{ gap: 2, paddingLeft: 8, borderLeftWidth: 2, borderColor: c.border }}>
      <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
        {item.data.kind === "reply" ? t("답한 질문", "Answering") : t("카드 질문", "Card question")}
      </Text>
      {item.data.asked.map((line, index) => <Text key={index} selectable style={{ color: c.foregroundMuted, fontSize: 13 }}>
        {/^\+\d+$/.test(line) ? t(`외 ${line.slice(1)}개`, `${line.slice(1)} more`) : line}
      </Text>)}
    </View>}
    <Text selectable style={{ color: c.foreground, lineHeight: 21 }}>{raw ? item.data.text : item.data.answer}</Text>
    <Pressable accessibilityRole="button" onPress={() => setRaw(v => !v)}>
      <Text style={{ color: c.foregroundMuted, fontSize: 12, textDecorationLine: "underline" }}>{raw ? t("답만 보기", "Show the answer only") : t("보낸 원문 보기", "Show the full message")}</Text>
    </Pressable>
  </View>;
}

export function BoardReplyMessageView(props: PluginTimelineItemProps<BoardReplyMessage>) {
  return <BoardLanguageProvider><ReplyBody {...props} /></BoardLanguageProvider>;
}
