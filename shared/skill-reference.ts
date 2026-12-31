export function skillRange(text: string, cursor = text.length) {
  const left = /(?:^|\s)\$([a-zA-Z0-9_-]*)$/.exec(text.slice(0, cursor));
  if (!left) return undefined;
  const suffix = /^[a-zA-Z0-9_-]*/.exec(text.slice(cursor))?.[0] ?? "";
  return { prefix: left[1], start: cursor - left[1].length - 1, end: cursor + suffix.length };
}
export function skillPrefix(text: string, cursor = text.length) { return skillRange(text, cursor)?.prefix; }
export function insertSkill(text: string, name: string, cursor = text.length) {
  const range = skillRange(text, cursor);
  if (!range) return text;
  return text.slice(0, range.start) + "$" + name + ( /^\s/.test(text.slice(range.end)) ? "" : " ") + text.slice(range.end);
}
