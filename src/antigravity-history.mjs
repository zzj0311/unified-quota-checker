import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeTokenUsage } from './model.mjs';

// Antigravity's ModelUsageStats protobuf, as documented in tokscale's local reader.
function fields(bytes) {
  if (!(bytes instanceof Uint8Array)) return new Map();
  const result = new Map();
  let pos = 0;
  function varint() {
    let value = 0n;
    for (let shift = 0n; pos < bytes.length && shift < 70n; shift += 7n) {
      const byte = bytes[pos++];
      value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
    }
    throw new Error('Invalid protobuf varint.');
  }
  while (pos < bytes.length) {
    const tag = Number(varint());
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (!field || !Number.isSafeInteger(tag)) throw new Error('Invalid protobuf tag.');
    if (wire === 0) result.set(field, varint());
    else if (wire === 2) {
      const length = Number(varint());
      if (length > bytes.length - pos) throw new Error('Invalid protobuf field length.');
      result.set(field, bytes.subarray(pos, pos + length));
      pos += length;
    } else if (wire === 1 || wire === 5) {
      pos += wire === 1 ? 8 : 4;
      if (pos > bytes.length) throw new Error('Invalid protobuf field length.');
    } else throw new Error('Unsupported protobuf field.');
  }
  return result;
}

function integer(value) {
  if (typeof value !== 'bigint' || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

function identifier(value) {
  return value instanceof Uint8Array ? Buffer.from(value).toString('utf8').trim() : '';
}

function timestamp(blob) {
  const time = fields(blob);
  const seconds = integer(time.get(1));
  const nanos = integer(time.get(2)) ?? 0;
  return seconds > 1e9 && seconds < 5e9 && nanos < 1e9 ? seconds * 1000 + Math.floor(nanos / 1e6) : null;
}

export function decodeGeneration(blob) {
  const model = fields(fields(blob).get(1));
  const usage = fields(model.get(4));
  if (![2, 3, 4, 5].some(key => usage.has(key))) return null;
  return {
    input: integer(usage.get(2)) ?? 0, output: integer(usage.get(3)) ?? 0,
    cacheWrite: integer(usage.get(4)) ?? 0, cacheRead: integer(usage.get(5)) ?? 0,
    id: identifier(usage.get(11)), timestamp: timestamp(fields(model.get(9)).get(4)),
  };
}

function readDatabase(db, fileTime, range, rows, seen, deadline) {
  const hasTable = name => db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
  if (!hasTable('gen_metadata')) return false;
  let partial = false;
  let fallback = fileTime;
  const byResponse = new Map();
  const byIndex = new Map();
  if (hasTable('trajectory_metadata_blob')) {
    try { fallback = timestamp(fields(db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get()?.data).get(2)) ?? fileTime; }
    catch { partial = true; }
  }
  if (hasTable('steps')) {
    for (const { metadata } of db.prepare('SELECT metadata FROM steps WHERE step_type = 15 AND metadata IS NOT NULL').iterate()) {
      if (Date.now() >= deadline) return true;
      try {
        const step = fields(metadata);
        const time = timestamp(step.get(1));
        if (time === null) continue;
        const id = identifier(fields(step.get(9)).get(11));
        const index = integer(fields(step.get(20)).get(3));
        if (id) byResponse.set(id, time);
        if (index !== null) byIndex.set(index, time);
      } catch { partial = true; }
    }
  }
  for (const { idx, data } of db.prepare('SELECT idx, data FROM gen_metadata').iterate()) {
    if (Date.now() >= deadline) return true;
    try {
      const row = decodeGeneration(data);
      if (!row || (row.id && seen.has(row.id))) continue;
      const time = byResponse.get(row.id) ?? byIndex.get(idx) ?? row.timestamp;
      if (time === null) partial = true;
      const when = time ?? fallback;
      if (when < range.start || when > range.end) continue;
      if (row.id) seen.add(row.id);
      rows.push(row);
    } catch { partial = true; }
  }
  return partial;
}

export async function antigravityHistory({ roots, range, signal }) {
  const rows = [];
  const seen = new Set();
  const deadline = Date.now() + 3500;
  let partial = false;
  let scanned = 0;
  for (const dir of new Set(roots)) {
    let files;
    try { files = await readdir(dir, { withFileTypes: true }); }
    catch (error) { partial ||= error.code !== 'ENOENT'; continue; }
    for (const file of files) {
      if (signal.aborted || Date.now() >= deadline || scanned >= 1200) { partial = true; break; }
      if (!file.isFile() || !file.name.endsWith('.db')) continue;
      const filename = join(dir, file.name);
      const wal = await stat(`${filename}-wal`).catch(() => null);
      let db;
      try {
        const info = await stat(filename);
        const fileTime = Math.max(info.mtimeMs, wal?.mtimeMs ?? 0);
        if (fileTime < range.start) continue;
        scanned++;
        if (info.size > 100 * 1024 * 1024) { partial = true; continue; }
        const { DatabaseSync } = await import('node:sqlite');
        const uri = pathToFileURL(filename);
        uri.searchParams.set('mode', 'ro');
        if (!wal?.size) uri.searchParams.set('immutable', '1');
        else if (!(await stat(`${filename}-shm`).catch(() => null))) { partial = true; continue; }
        db = new DatabaseSync(uri.href, { readOnly: true });
        const incomplete = readDatabase(db, fileTime, range, rows, seen, deadline);
        partial ||= incomplete;
      } catch { partial = true; }
      finally { db?.close(); }
    }
  }
  return rows.length ? makeTokenUsage({ rows, scope: 'Local Antigravity conversation databases',
    startAt: range.start, endAt: range.end, partial, note: partial ? 'Some rows use session dates or could not be read.' : undefined }) : null;
}
