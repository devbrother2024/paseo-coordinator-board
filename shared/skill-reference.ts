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

export function searchSkills<T extends {name: string; description: string}>(skills: T[], query: string, limit = 8, recent: string[] = []): T[] {
  const q = query.toLowerCase();
  return skills.map(skill => {
    const name = skill.name.toLowerCase();
    const score = name === q ? 0 : name.startsWith(q) ? 1 : name.split(/[-_]/).some(part => part.startsWith(q)) ? 2 : name.includes(q) ? 3 : skill.description.toLowerCase().includes(q) ? 4 : 5;
    return {skill, score};
  }).filter(item => item.score < 5).sort((a,b) => a.score-b.score || (recent.indexOf(a.skill.name) < 0 ? Infinity : recent.indexOf(a.skill.name)) - (recent.indexOf(b.skill.name) < 0 ? Infinity : recent.indexOf(b.skill.name)) || a.skill.name.localeCompare(b.skill.name)).slice(0,limit).map(item => item.skill);
}

export function highlightSkill(text: string, query: string) {
  if (!query) return [{text, match:false}];
  const parts: {text:string; match:boolean}[] = [];
  let start = 0;
  const lower = text.toLowerCase(), q = query.toLowerCase();
  for (let at = lower.indexOf(q); at >= 0; at = lower.indexOf(q, start)) {
    if (at > start) parts.push({text:text.slice(start,at),match:false});
    start = at + q.length;
    parts.push({text:text.slice(at,start),match:true});
  }
  if (start < text.length) parts.push({text:text.slice(start),match:false});
  return parts;
}
export function rememberSkill(recent: string[], name: string) { return [name, ...recent.filter(x => x !== name)].slice(0, 30); }
