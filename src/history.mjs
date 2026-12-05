import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { count, iso, makeTokenUsage } from './model.mjs';

const dayMs = 86_400_000;

export function historyRange(account, now) {
  const days = count(account.options.historyDays) ?? 7;
  return { start: now - Math.max(1, Math.min(days, 30)) * dayMs, end: now };
}

export function eventTime(value) {
  const date = iso(value);
  return date ? Date.parse(date) : null;
}

export async function readHistoryEvents({ root, roots = [root], matches, makeReader, range, signal, inspect }) {
  const rows = [];
  let partial = false;
  let visited = 0;

  async function walk(dir, depth) {
    if (depth > 8 || signal.aborted || visited >= 12_000) { partial = true; return; }
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (error) { if (error.code !== 'ENOENT') partial = true; return; }
    for (const entry of entries) {
      if (signal.aborted || visited++ >= 12_000) { partial = true; return; }
      const filename = join(dir, entry.name);
      if (entry.isDirectory()) await walk(filename, depth + 1);
      else if (entry.isFile() && matches(filename)) await read(filename);
    }
  }

  async function read(filename) {
    try {
      const info = await stat(filename);
      if (info.mtimeMs < range.start) return;
      if (info.size > 80 * 1024 * 1024) { partial = true; return; }
      const input = createReadStream(filename, { encoding: 'utf8', signal });
      const lines = createInterface({ input, crlfDelay: Infinity });
      const readEvent = makeReader();
      try {
        for await (const line of lines) {
          if (!line.trim()) continue;
          let data;
          try { data = JSON.parse(line); } catch { partial = true; continue; }
          inspect?.(data);
          const event = readEvent(data);
          if (event?.timestamp >= range.start && event.timestamp <= range.end) rows.push(event);
        }
      } finally { input.destroy(); }
    } catch { partial = true; }
  }

  for (const dir of roots) await walk(dir, 0);
  return { rows, partial };
}

export async function readHistory(options) {
  const { rows, partial } = await readHistoryEvents(options);
  const { scope, range } = options;
  return rows.length ? makeTokenUsage({ scope, startAt: range.start, endAt: range.end, rows, partial }) : null;
}
