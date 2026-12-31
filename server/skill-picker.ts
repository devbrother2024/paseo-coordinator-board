import { readdir, stat, open } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
export async function listSkills(home = homedir()) {
  const names = new Map<string, string>();
  for (const root of [join(home, ".agents", "skills"), join(home, ".codex", "skills")]) {
    for (const name of await readdir(root).catch(() => [])) {
      if (!/^[a-zA-Z0-9_-]+$/.test(name)) continue;
      if (names.has(name)) continue;
      const path = join(root, name, "SKILL.md");
      if (!await stat(path).then(s => s.isFile()).catch(() => false)) continue;
      let description = "";
      try {
        const file = await open(path, "r");
        try {
          const buffer = Buffer.alloc(8192);
          const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
          const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(buffer.subarray(0, bytesRead).toString("utf8"))?.[1];
          description = (/^description:\s*([^\r\n]*)/m.exec(front ?? "")?.[1] ?? "").replace(/^["']|["']$/g, "").slice(0, 240);
        } finally { await file.close(); }
      } catch {}
      names.set(name, description);
    }
  }
  return [...names].sort(([a], [b]) => a.localeCompare(b)).map(([name, description]) => ({ name, description }));
}
