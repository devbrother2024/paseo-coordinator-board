import { expect, test } from "bun:test";
import { askedQuestions, boardMessageKind, chatCardView, chatQuestionStateSchema, BOARD_REPLY_KIND, boardReply, boardReplyItem, boardReplyMessageSchema, CHAT_QUESTION_KIND, answerPicks, foldedAnswer, chatQuestionItem, chatQuestionSchema, messageKey, questionAnswer } from "../shared/chat-question";

const block = "```board-question\n" + JSON.stringify({ questions: [
  { id: "Q1", text: "Where should the cache live?", options: [{ key: "A", text: "Memory", recommended: true }, { key: "B", text: "Disk" }] },
], recommendedReply: "Go with A." }, null, 2) + "\n```";

test("a finished message ending in a question block is drawn as text and options instead of raw JSON", () => {
  const result = chatQuestionItem("I compared two places.\n\nPlease choose one.\n\n" + block + "\n", "complete");
  expect(result?.items).toHaveLength(1);
  const item = result!.items[0];
  expect(item).toMatchObject({ type: "plugin", kind: CHAT_QUESTION_KIND, version: 1 });
  expect(item.data.text).toBe("I compared two places.\n\nPlease choose one.");
  expect(item.data.text).not.toContain("board-question");
  expect(item.data.block.questions[0].options.map(option => option.text)).toEqual(["Memory", "Disk"]);
  expect(item.data.block.recommendedReply).toBe("Go with A.");
  // What the renderer validates is what the transformer wrote.
  expect(chatQuestionSchema.safeParse(item.data).success).toBe(true);
});

test("a message without a valid block, or one still streaming, is left as Paseo draws it", () => {
  expect(chatQuestionItem("No block here.", "complete")).toBeUndefined();
  expect(chatQuestionItem("Text\n\n```board-question\n{ nope\n```", "complete")).toBeUndefined();
  expect(chatQuestionItem("Text\n\n```json\n{}\n```", "complete")).toBeUndefined();
  expect(chatQuestionItem("Text\n\n" + block, "streaming")).toBeUndefined();
  // An example inside another fence is part of that fence, not a question.
  expect(chatQuestionItem("How to ask:\n\n````markdown\n" + block + "\n````", "complete")).toBeUndefined();
});

const asked = "I compared two places.\n\n" + block;
const reply = "[Coordinator Board · app · Cache]\n" + JSON.stringify({ cardId: "c", action: "reply", questions: [] }) + "\n\nQ1 · Where should the cache live?: A · Memory";
const said = (type: string, text: string) => ({ item: { type, text } });

test("a question message is answered by the first message from the person after it", () => {
  const key = chatQuestionItem(asked, "complete")!.items[0].data.key;
  expect(key).toBe(messageKey(asked.trim()));
  // Nothing from the person yet: still open, also with the session's later work in between.
  expect(questionAnswer([said("user_message", "Start"), said("assistant_message", asked)], key)).toEqual({ state: "open" });
  expect(questionAnswer([said("assistant_message", asked), { item: { type: "tool_call" } }], key)).toEqual({ state: "open" });
  // A board reply: the person's words without the board's heading and context.
  expect(questionAnswer([said("assistant_message", asked), said("reasoning", "x"), said("user_message", reply)], key))
    .toEqual({ state: "answered", reply: "Q1 · Where should the cache live?: A · Memory", viaBoard: true, picks: { 0: ["A"] } });
  // A message typed in the session answers it only when it names an option.
  expect(questionAnswer([said("assistant_message", asked), said("user_message", "Q1은 B로 해 주세요")], key))
    .toEqual({ state: "answered", reply: "Q1은 B로 해 주세요", viaBoard: false, picks: { 0: ["B"] } });
  expect(questionAnswer([said("assistant_message", asked), said("user_message", "B로 해")], key))
    .toEqual({ state: "answered", reply: "B로 해", viaBoard: false, picks: { 0: ["B"] } });
  // 2026-11-26: a later request about something else is not an answer; the question stays open.
  const other = "And the second table on the board breaks. Let's check that too.";
  expect(questionAnswer([said("assistant_message", asked), said("user_message", other)], key)).toEqual({ state: "open" });
  expect(questionAnswer([said("assistant_message", asked), said("user_message", "Go with disk")], key)).toEqual({ state: "open" });
  // A board reply in words only (a question about the card) does not answer it either.
  const asking = reply.replace("Q1 · Where should the cache live?: A · Memory", "Why not disk?");
  expect(questionAnswer([said("assistant_message", asked), said("user_message", asking)], key)).toEqual({ state: "open" });
  // A follow-up first, the answer later: the answer is the later one.
  expect(questionAnswer([said("assistant_message", asked), said("user_message", other), said("user_message", "Q1: A")], key))
    .toEqual({ state: "answered", reply: "Q1: A", viaBoard: false, picks: { 0: ["A"] } });
  // The same question asked again later is the one that counts.
  expect(questionAnswer([said("assistant_message", asked), said("user_message", "Hm"), said("assistant_message", asked)], key)).toEqual({ state: "open" });
  // Out of the record read, it is not called answered.
  expect(questionAnswer([said("user_message", "Q1은 A")], key)).toEqual({ state: "unknown" });
});

test("only the board's own reply shape is read as a board reply", () => {
  expect(boardReply(reply)).toEqual({ heading: "app · Cache", answer: "Q1 · Where should the cache live?: A · Memory", asked: [], action: "reply" });
  expect(boardReply("Just words")).toBeNull();
  expect(boardReply("[Coordinator Board · x]\n{not json}\n\nhi")).toBeNull();
  expect(boardReply("[Coordinator Board · x]\n{\"cardId\":\"c\"}\n\nhi")).toBeNull();
  expect(messageKey("a")).not.toBe(messageKey("b"));
});

test("a board reply in the conversation shows the person's words and keeps the full message behind a toggle", () => {
  const item = boardReplyItem(reply)!.items[0];
  expect(item).toMatchObject({ type: "plugin", kind: BOARD_REPLY_KIND, version: 1,
    data: { heading: "app · Cache", answer: "Q1 · Where should the cache live?: A · Memory", text: reply, asked: [], kind: "reply" } });
  expect(boardReplyMessageSchema.safeParse(item.data).success).toBe(true);
  // A message the person typed is left as Paseo draws it.
  expect(boardReplyItem("Go with disk")).toBeUndefined();
});

test("a folded question shows the chosen options, never the answer's own words, and folds only on a choice", () => {
  const question = chatQuestionItem(asked, "complete")!.items[0].data.block;
  expect(foldedAnswer({ state: "answered", reply: "Q1 · Where should the cache live?: A · Memory", viaBoard: true, picks: { 0: ["A"] } }, question))
    .toEqual({ viaBoard: true, picks: { 0: ["A"] }, complete: true });
  expect(foldedAnswer({ state: "answered", reply: "Q1은 B로", viaBoard: false, picks: { 0: ["B"] } }, question)).toEqual({ viaBoard: false, picks: { 0: ["B"] }, complete: true });
  // A pasted clipboard or a follow-up question chooses nothing: the question does not fold.
  const pasted = JSON.stringify({ type: "excalidraw/clipboard", elements: [{ text: "x".repeat(500) }] }) + "\nWhich computer was it?";
  expect(foldedAnswer({ state: "answered", reply: pasted, viaBoard: false, picks: {} }, question)).toBeNull();
  // Keys the block does not have are dropped.
  expect(foldedAnswer({ state: "answered", reply: "x", viaBoard: false, picks: { 0: ["Z"], 7: ["A"] } }, question)).toBeNull();
  expect(foldedAnswer({ state: "open" }, question)).toBeNull();
  expect(foldedAnswer({ state: "unknown" }, question)).toBeNull();
});

test("which option a reply names", () => {
  const two = { questions: [
    { id: "Q1", text: "Cache?", multi: false, options: [{ key: "A", text: "Memory", recommended: false }, { key: "B", text: "Disk", recommended: false }] },
    { id: "Q2", text: "Checks?", multi: false, options: [{ key: "A", text: "Unit", recommended: false }, { key: "B", text: "Lint", recommended: false }] },
  ] };
  expect(answerPicks("Q1은 A, Q2는 B로 해 주세요", two)).toEqual({ 0: ["A"], 1: ["B"] });
  expect(answerPicks("Q2: A", two)).toEqual({ 1: ["A"] });
  // With two questions a bare key does not say which question it answers.
  expect(answerPicks("A로 해", two)).toEqual({});
  // A key glued to other letters or digits is not a choice, nor is Q10 an answer to Q1.
  expect(answerPicks("Q1 AB", two)).toEqual({});
  expect(answerPicks("Q10 A", two)).toEqual({});
  const one = { questions: [two.questions[0]] };
  expect(answerPicks("A", one)).toEqual({ 0: ["A"] });
  expect(answerPicks("B안으로 가자", one)).toEqual({ 0: ["B"] });
  expect(answerPicks("A2UI 세션 얘기인데", one)).toEqual({});
  // An English sentence starting with the article is not a choice (Bugbot on #78).
  expect(answerPicks("A quick question about the cache", one)).toEqual({});
  expect(answerPicks("A 로 해", one)).toEqual({ 0: ["A"] });
  expect(answerPicks("B.", one)).toEqual({ 0: ["B"] });
  expect(answerPicks("이 표가 깨져", one)).toEqual({});
});

test("a reply to one question of two leaves the other open, and a later reply to it counts", () => {
  // Codex on the 0.6.0 release PR: "Q1: A" folded the whole block and hid Q2's options.
  const two = "Two choices.\n\n```board-question\n" + JSON.stringify({ questions: [
    { id: "Q1", text: "Cache?", options: [{ key: "A", text: "Memory" }, { key: "B", text: "Disk" }] },
    { id: "Q2", text: "Checks?", options: [{ key: "A", text: "Unit" }, { key: "B", text: "Lint" }] },
  ] }) + "\n```";
  const twoKey = messageKey(two.trim());
  const twoBlock = chatQuestionItem(two, "complete")!.items[0].data.block;
  const partial = questionAnswer([said("assistant_message", two), said("user_message", "Q1: A")], twoKey);
  expect(foldedAnswer(partial, twoBlock)).toEqual({ viaBoard: false, picks: { 0: ["A"] }, complete: false });
  const both = questionAnswer([said("assistant_message", two), said("user_message", "Q1: A"), said("user_message", "Something else"),
    said("user_message", "Q2는 B로")], twoKey);
  expect(foldedAnswer(both, twoBlock)).toEqual({ viaBoard: false, picks: { 0: ["A"], 1: ["B"] }, complete: true });
  // A later message naming Q1 again does not replace the first answer.
  const again = questionAnswer([said("assistant_message", two), said("user_message", "Q1: A"), said("user_message", "Q1: B, Q2: A")], twoKey);
  expect(foldedAnswer(again, twoBlock)?.picks).toEqual({ 0: ["A"], 1: ["A"] });
});

test("a board reply says which question it answers, unless the answer already quotes it", () => {
  // 2026-12-01: a reply to a question asked long ago ("Q1은 A로 진행해 주세요.") did not say what it answered.
  const context = { cardId: "c", action: "reply", questions: [{ id: "Q1", text: "Q1 · Where should\nthe cache live?" }] };
  const bare = "[Coordinator Board · app · Cache]\n" + JSON.stringify(context) + "\n\nQ1은 A로 진행해 주세요.";
  expect(boardReplyItem(bare)!.items[0].data.asked).toEqual(["Q1 · Where should the cache live?"]);
  // A chosen line already carries the question.
  expect(boardReplyItem(reply.replace('"questions":[]', JSON.stringify({ questions: context.questions }).slice(1, -1)))!.items[0].data.asked).toEqual([]);
  // Long ones are cut, control characters dropped, more than three counted.
  expect(askedQuestions([{ text: "x".repeat(300) }], "")[0]).toHaveLength(160);
  expect(askedQuestions([{ text: "a\u202eb" }], "")).toEqual(["a b"]);
  expect(askedQuestions([1, 2, 3, 4, 5].map(n => ({ text: "Q" + n })), "")).toEqual(["Q1", "Q2", "Q3", "+2"]);
  expect(askedQuestions("nope", "")).toEqual([]);
  expect(boardReplyMessageSchema.safeParse(boardReplyItem(bare)!.items[0].data).success).toBe(true);
});

test("a later reply never replaces a question's first answer, and reopening lasts only until the next answer", () => {
  const two = "Two choices.\n\n```board-question\n" + JSON.stringify({ questions: [
    { id: "Q1", text: "Cache?", options: [{ key: "A", text: "Memory" }, { key: "B", text: "Disk" }] },
    { id: "Q2", text: "Checks?", options: [{ key: "A", text: "Unit" }, { key: "B", text: "Lint" }] },
  ] }) + "\n```";
  const key = messageKey(two.trim());
  const block = chatQuestionItem(two, "complete")!.items[0].data.block;
  // Bugbot on #84: a later board choice line for Q1 outranked the earlier "Q1: A".
  const boardLine = "[Coordinator Board · app · Two]\n" + JSON.stringify({ cardId: "c", action: "reply", questions: [] }) +
    "\n\nQ1 · Cache?: B · Disk\nQ2 · Checks?: B · Lint";
  const state = questionAnswer([said("assistant_message", two), said("user_message", "Q1: A"), said("user_message", boardLine)], key);
  expect(chatQuestionStateSchema.safeParse(state).success).toBe(true);
  expect(foldedAnswer(state, block)?.picks).toEqual({ 0: ["A"], 1: ["B"] });
  // Bugbot on #84: after Show the options, a later answer to the other question folds again.
  const partial = questionAnswer([said("assistant_message", two), said("user_message", "Q1: A")], key);
  const first = chatCardView(partial, block, {}, null);
  expect(first).toMatchObject({ folded: false, done: [true, false], picks: { 0: ["A"] } });
  const reopened = chatCardView(partial, block, {}, first.seen);
  expect(reopened).toMatchObject({ answered: null, done: [false, false], picks: { 0: ["A"] } });
  const later = questionAnswer([said("assistant_message", two), said("user_message", "Q1: A"), said("user_message", "Q2: B")], key);
  expect(chatCardView(later, block, {}, first.seen)).toMatchObject({ folded: true, done: [true, true], picks: { 0: ["A"], 1: ["B"] } });
  // What the input holds shows for an open question.
  expect(chatCardView(partial, block, { 1: ["A"] }, null).picks).toEqual({ 0: ["A"], 1: ["A"] });
});

test("a request the board sent for the person is labelled as a request, not as their answer", () => {
  // 2026-12-02: a recommendation request to the coordinator read as "Reply sent from the board · Answering".
  const request = "[Coordinator Board · app · Cache]\n" + JSON.stringify({ cardId: "c", action: "coordinate", questions: [{ text: "Cache?" }] }) +
    "\n\nReview only this decision card.";
  expect(boardReplyItem(request)!.items[0].data).toMatchObject({ kind: "request", asked: ["Cache?"] });
  expect(boardMessageKind("question")).toBe("question");
  expect(boardMessageKind("reply")).toBe("reply");
  expect(boardMessageKind("anything else")).toBe("reply");
});
