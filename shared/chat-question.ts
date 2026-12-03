import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { blockPicks, questionBlockSchema, splitQuestionBlock, type QuestionBlock } from "./question-block";

// A session's own conversation draws its message with the code block as written, so a `board-question` block shows
// as raw JSON there. The board replaces a finished message that ends in a valid block with one that shows the text
// and the options, which fill the session's input like the board card does.
export const CHAT_QUESTION_KIND = "board-question-message";
export const chatQuestionSchema = z.object({ key: z.string(), text: z.string(), block: questionBlockSchema });
export type ChatQuestion = z.infer<typeof chatQuestionSchema>;

// The timeline item for a session message, or nothing to leave the message as Paseo draws it. A message still being
// written is left alone: its block may not be closed yet, and the text should not jump while it streams.
export function chatQuestionItem(text: string, phase: "streaming" | "complete") {
  // Every message of every open session passes here on each render, so most leave before the fence scan.
  if (phase !== "complete" || !text.includes("board-question")) return undefined;
  const split = splitQuestionBlock(text.trim());
  if (!split.block) return undefined;
  const data: ChatQuestion = { key: messageKey(text.trim()), text: split.text, block: split.block };
  return { items: [{ type: "plugin" as const, kind: CHAT_QUESTION_KIND, version: 1, data }] };
}

// Names a message by its text, so the board host can find the same message in the session's record. Two FNV-1a
// rounds with different seeds; this is a lookup name, not a security check.
export function messageKey(text: string) {
  let a = 0x811c9dc5, b = 0x050c5d1f;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x01000193) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0") + text.length.toString(16);
}

// A reply the board sent for a card: its heading line, the board's context as JSON, a blank line, then the person's
// words. Anything else is not one.
export function boardReply(text: string): { heading: string; answer: string; asked: string[]; action: string } | null {
  const found = /^\[Coordinator Board · ([^\]\n]*)\]\n(\{[^\n]*\})\n\n([\s\S]*)$/.exec(text);
  if (!found) return null;
  let context: { action?: unknown; questions?: unknown };
  try {
    context = JSON.parse(found[2]);
    if (!context || typeof context !== "object" || typeof context.action !== "string") return null;
  } catch { return null; }
  return { heading: found[1], answer: found[3], asked: askedQuestions(context.questions, found[3]), action: String(context.action).slice(0, 32) };
}

const MAX_ASKED = 3;
const ASKED_LENGTH = 160;

// The questions a board reply answers, from the card information the board sent with it, so a reply to a question asked
// long ago still says what it answers (2026-12-01). One cleaned line each; a question the answer already quotes (the
// line a card choice writes) is not repeated. At most three, then a count.
export function askedQuestions(questions: unknown, answer: string): string[] {
  if (!Array.isArray(questions)) return [];
  const lines: string[] = [];
  for (const item of questions) {
    const raw = item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string" ? (item as { text: string }).text : "";
    const line = raw.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ").replace(/\s+/g, " ").trim();
    if (!line || answer.includes(line)) continue;
    lines.push(line.length > ASKED_LENGTH ? line.slice(0, ASKED_LENGTH - 1) + "…" : line);
  }
  return lines.length > MAX_ASKED ? [...lines.slice(0, MAX_ASKED), "+" + (lines.length - MAX_ASKED)] : lines;
}

export const chatQuestionStateSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("open") }),
  z.object({ state: z.literal("answered"), reply: z.string().max(4000), viaBoard: z.boolean(),
    // The options each question took from the first message that named it, keyed by question index.
    picks: z.record(z.string().regex(/^\d{1,3}$/), z.array(z.string().max(16)).max(8)) }),
  z.object({ state: z.literal("unknown") }),
]);
export type ChatQuestionState = z.infer<typeof chatQuestionStateSchema>;

type Entry = { item: { type: string; text?: string } };

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The options a reply names, by question. Only these count as an answer, so a later message about something else (a
// new request, a pasted clipboard) does not answer the question:
// - the line the board card or the conversation writes (`Q1 · question: A · option`);
// - a question id followed by an option key (`Q1은 A`, `Q1: A로`, `Q1 A`), for each question with an id;
// - for a block with one question, a reply that is an option key alone or starts with one followed by punctuation
//   or a Korean particle (`A`, `A.`, `A로 해`, `B안으로`). A key followed by a word is not one: "A quick question"
//   starts with the article.
export function answerPicks(reply: string, block: QuestionBlock): Record<number, string[]> {
  const picks = blockPicks(reply, block);
  block.questions.forEach((question, index) => {
    if (picks[index] || !question.options.length) return;
    const keys = question.options.map(option => escape(option.key)).join("|");
    const named = question.id
      ? new RegExp("(?:^|[^A-Za-z0-9])" + escape(question.id) + "\\s*(?:은|는|:|·|=|-)?\\s*(" + keys + ")(?![A-Za-z0-9])").exec(reply)
      : null;
    const lead = block.questions.length === 1
      ? new RegExp("^\\s*(" + keys + ")(?=\\s*$|[.,!)]|\\s*(?:로|으로|안))").exec(reply)
      : null;
    const key = (named ?? lead)?.[1];
    if (key) picks[index] = [key];
  });
  return picks;
}

// Whether the person answered a question message, read from the session's recent record. The message is found by
// its key, and its block is read from it. The first later message from the person that names an option is the
// answer; a message that names none (a new request, a follow-up question) leaves the question open. A message not in
// the record read is unknown, and the question stays open to choose from: it is never shown as answered without the
// answer in hand. Messages from other sessions are not the person's and are not in `user_message`.
export function questionAnswer(entries: readonly Entry[], key: string): ChatQuestionState {
  let at = -1;
  entries.forEach((entry, index) => {
    if (entry.item.type === "assistant_message" && typeof entry.item.text === "string" && messageKey(entry.item.text.trim()) === key) at = index;
  });
  if (at < 0) return { state: "unknown" };
  const block = splitQuestionBlock(entries[at].item.text!.trim()).block;
  if (!block) return { state: "unknown" };
  // Each question takes the first later message that names one of its options, so a reply to Q1 and a later reply to Q2
  // both count (Codex on the 0.6.0 release PR: a partial reply folded the whole block and hid Q2's options).
  const picks: Record<string, string[]> = {};
  const replies: string[] = [];
  let viaBoard: boolean | undefined;
  for (const entry of entries.slice(at + 1)) {
    if (entry.item.type !== "user_message" || typeof entry.item.text !== "string") continue;
    const text = entry.item.text.trim();
    const reply = boardReply(text);
    const words = (reply ? reply.answer : text).trim();
    // Picks are read from each message on its own and kept per question, so a later message (a board choice line, say)
    // never replaces the first answer to a question (Bugbot on #84).
    const named = Object.entries(answerPicks(words, block)).filter(([index]) => !picks[index]);
    if (!named.length) continue;
    for (const [index, keys] of named) picks[index] = keys;
    replies.push(words);
    viaBoard ??= !!reply;
  }
  return replies.length ? { state: "answered", reply: replies.join("\n").slice(0, 4000), viaBoard: !!viaBoard, picks } : { state: "open" };
}

export const chatQuestionState = defineRpc({
  name: "board.chat-question-state",
  input: z.strictObject({ sessionId: z.string().min(1).max(256), key: z.string().min(1).max(64) }),
  output: chatQuestionStateSchema,
});

// The board's own replies in a session's conversation show the person's words, not the board's context JSON.
export const BOARD_REPLY_KIND = "board-reply-message";
// `kind` says what the person sent through the card: an answer, a question about the card, or a request to the
// coordinator (coordination, recommendation). Only an answer is labelled as a reply.
export const boardReplyMessageSchema = z.object({ heading: z.string(), answer: z.string(), text: z.string(), asked: z.array(z.string()).max(4),
  kind: z.enum(["reply", "question", "request"]) });
export function boardMessageKind(action: string): "reply" | "question" | "request" {
  return action === "question" ? "question" : action === "coordinate" ? "request" : "reply";
}
export type BoardReplyMessage = z.infer<typeof boardReplyMessageSchema>;

export function boardReplyItem(text: string) {
  const reply = boardReply(text);
  if (!reply) return undefined;
  const data: BoardReplyMessage = { heading: reply.heading, answer: reply.answer, text, asked: reply.asked, kind: boardMessageKind(reply.action) };
  return { items: [{ type: "plugin" as const, kind: BOARD_REPLY_KIND, version: 1, data }] };
}

// What a folded, answered question shows: where the answer came from and the options it chose. The answer's own words
// are not repeated: they are the person's message right below. Without a chosen option it does not fold.
// `complete` when every question with options has a choice; until then the unanswered ones stay open to choose from.
export function foldedAnswer(state: ChatQuestionState, block: QuestionBlock) {
  if (state.state !== "answered") return null;
  const picks: Record<number, string[]> = {};
  for (const [index, keys] of Object.entries(state.picks)) {
    const question = block.questions[Number(index)];
    const known = keys.filter(key => question?.options.some(option => option.key === key));
    if (known.length) picks[Number(index)] = known;
  }
  if (!Object.keys(picks).length) return null;
  const complete = block.questions.every((question, index) => !question.options.length || !!picks[index]);
  return { viaBoard: state.viaBoard, picks, complete };
}

// What the conversation's question card shows. `reopened` is the answer (`seen`) the person pressed Show the options
// for: that answer stays open, but a later one (another question answered) folds again (Bugbot on #84). An answered
// question shows what was sent and folds; an open one shows what the input holds, or what was sent when reopened.
export function chatCardView(state: ChatQuestionState, block: QuestionBlock, typed: Record<number, string[]>, reopened: string | null) {
  const seen = state.state === "answered" ? JSON.stringify(state.picks) : "";
  const sent = foldedAnswer(state, block);
  const answered = reopened === seen ? null : sent;
  const done = block.questions.map((_, index) => !!answered?.picks[index]);
  const picks: Record<number, string[]> = {};
  block.questions.forEach((_, index) => {
    const keys = done[index] ? answered!.picks[index] : typed[index] ?? sent?.picks[index];
    if (keys) picks[index] = keys;
  });
  return { seen, answered, folded: !!answered?.complete, done, picks };
}
