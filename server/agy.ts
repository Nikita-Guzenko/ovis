/** Agy's append-only step ledger, reduced in physical order before shared paging. */
import { constants as sqliteConstants, Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ConversationPart, ConversationTurn } from "../shared/protocol.ts";
import { trimOutput } from "./tool-output.ts";
import { toolSummary } from "./transcript-records.ts";

const MAX_ENTRIES = 100_000;
const MAX_LINE = 16 * 1024 * 1024;
const LEDGER_SCAN_BYTES = 32 * 1024 * 1024;
export const AGY_CATALOG_MAX_BYTES = 256 * 1024 * 1024;
const SNAPSHOT_COPY_CHUNK = 2 * 1024 * 1024;
const TOOL_INPUT_CHARS = 2000;
const TOOL_INPUT_ARRAY_LIMIT = 8;
const TOOL_INPUT_METADATA_KEYS = new Set(["Path", "TargetFile", "AbsolutePath", "file_path", "path", "notebook_path", "CommandLine", "command", "cmd", "toolSummary", "description", "summary", "intent", "url", "URL", "Role", "TypeName"]);
const hash = (value: string): string => createHash("sha256").update(value).digest("base64url");
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
export class AgyUnavailable extends Error { constructor() { super("Agy history is unavailable"); } }
interface Step { index: number; start: number; end: number; type: string; status: string; digest: string; activity?: "working" | "idle" }
interface Index { identity: string; size: number; changed: string; scanned: number; revision: string; steps: Step[]; visible: Step[]; retired: Set<number> }
const indexes = new Map<string, Index>();
const catalogCache = new Map<string, { signature: string; indices: Set<number> }>();
export function forgetAgyState(path?: string): void {
  if (path === undefined) {
    indexes.clear();
    catalogCache.clear();
  } else {
    indexes.delete(path);
    catalogCache.delete(agyDatabasePath(path));
  }
}

function statPart(filePath: string, required: boolean): string {
  try {
    const stat = statSync(filePath, { bigint: true });
    if (!stat.isFile() || realpathSync(filePath) !== filePath) throw new AgyUnavailable();
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    if (error instanceof AgyUnavailable || required) throw new AgyUnavailable();
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "absent";
    throw new AgyUnavailable();
  }
}

function catalogSignature(dbPath: string): string {
  return [
    statPart(dbPath, true),
    statPart(`${dbPath}-wal`, false),
    statPart(`${dbPath}-shm`, false),
    statPart(`${dbPath}-journal`, false),
  ].join("|");
}

function trimInputValue(value: unknown, strLimit: number, depth = 0, key?: string): unknown {
  if (typeof value === "string") {
    const limit = key !== undefined && TOOL_INPUT_METADATA_KEYS.has(key) ? Math.max(strLimit, 512) : strLimit;
    return value.length <= limit ? value : `${value.slice(0, limit)}\n… trimmed (${value.length} chars)`;
  }
  if (Array.isArray(value)) {
    if (depth > 4) return `[${value.length} items]`;
    const items = value.slice(0, TOOL_INPUT_ARRAY_LIMIT).map((item) => trimInputValue(item, strLimit, depth + 1));
    if (value.length > TOOL_INPUT_ARRAY_LIMIT) items.push(`… ${value.length - TOOL_INPUT_ARRAY_LIMIT} more items`);
    return items;
  }
  if (value !== null && typeof value === "object") {
    if (depth > 4) return "{…}";
    const trimmed: Record<string, unknown> = {};
    for (const [entryKey, entryValue] of Object.entries(value)) trimmed[entryKey] = trimInputValue(entryValue, strLimit, depth + 1, entryKey);
    return trimmed;
  }
  return value;
}

/** Keeps serialized tool inputs bounded while preserving valid JSON and file/command metadata keys. */
export function trimToolInput(input: Record<string, unknown>): string {
  const raw = JSON.stringify(input);
  if (raw.length <= TOOL_INPUT_CHARS) return raw;
  for (const strLimit of [800, 300, 120]) {
    const compact = JSON.stringify(trimInputValue(input, strLimit));
    if (compact.length <= TOOL_INPUT_CHARS) return compact;
  }
  return JSON.stringify(trimInputValue(input, 80));
}

/** The catalog beside this resolved native ledger; also watched for saved rewinds. */
export function agyDatabasePath(path: string): string {
  const sessionDir = dirname(dirname(dirname(path)));
  return join(dirname(dirname(sessionDir)), "conversations", `${basename(sessionDir)}.db`);
}

/** The database supplies only the active indices, never payloads or guessed numeric statuses. */
export function agyCatalog(path: string, beforeOpen?: () => void): Set<number> {
  const dbPath = agyDatabasePath(path);
  if (beforeOpen === undefined) {
    const signature = catalogSignature(dbPath);
    const cached = catalogCache.get(dbPath);
    if (cached?.signature === signature) {
      catalogCache.delete(dbPath);
      catalogCache.set(dbPath, cached);
      return new Set(cached.indices);
    }
  }
  let db: Database | undefined;
  let fd: number | undefined;
  const sideFds: number[] = [];
  let snapshot: string | undefined;
  try {
    if (realpathSync(dbPath) !== dbPath) throw new AgyUnavailable();
    const readFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
    fd = openSync(dbPath, readFlags);
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw new AgyUnavailable();
    const header = Buffer.alloc(20);
    const walBefore = existsSync(`${dbPath}-wal`), shmBefore = existsSync(`${dbPath}-shm`);
    const wal = readSync(fd, header, 0, 20, 0) === 20 && header[18] === 2 && header[19] === 2;
    const files = [{ path: dbPath, fd, stat: before }];
    beforeOpen?.();
    // Every source open is immutable, even if a writer switches journal modes
    // after the header read. Only the private snapshot may create side files.
    // An incomplete WAL pair therefore exposes checkpointed rows only.
    let immutable = true;
    const descriptor = process.platform === "linux" || (process.platform === "darwin" && immutable) ? `/dev/fd/${fd}` : null;
    let name = descriptor ?? dbPath;
    if (wal && walBefore && shmBefore) {
      // A readonly SQLite open can create -wal even with readonly_shm=1. Never open
      // a live source that way: recover its WAL only beside a bounded private copy.
      for (const suffix of ["-wal", "-shm"]) {
        const path = `${dbPath}${suffix}`;
        const sideFd = openSync(path, readFlags);
        sideFds.push(sideFd);
        const stat = fstatSync(sideFd, { bigint: true });
        if (!stat.isFile()) throw new AgyUnavailable();
        files.push({ path, fd: sideFd, stat });
      }
      const snapshotFiles = files.slice(0, 2);
      if (snapshotFiles.reduce((bytes, file) => bytes + file.stat.size, 0n) > BigInt(AGY_CATALOG_MAX_BYTES)) throw new AgyUnavailable();
      snapshot = mkdtempSync(join(tmpdir(), "ovis-agy-catalog-"));
      name = join(snapshot, "catalog.db");
      for (const [index, file] of snapshotFiles.entries()) {
        const target = openSync(index === 0 ? name : `${name}-wal`, "wx", 0o600);
        try {
          const size = Number(file.stat.size);
          const bytes = Buffer.alloc(Math.min(SNAPSHOT_COPY_CHUNK, Math.max(1, size)));
          let offset = 0;
          while (offset < size) {
            const read = readSync(file.fd, bytes, 0, Math.min(bytes.length, size - offset), offset);
            if (!read) throw new AgyUnavailable();
            let written = 0;
            while (written < read) {
              const count = writeSync(target, bytes, written, read - written);
              if (!count) throw new AgyUnavailable();
              written += count;
            }
            offset += read;
          }
        } finally { closeSync(target); }
      }
      immutable = false;
    }
    const flags = sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI;
    db = new Database(immutable ? `${pathToFileURL(name).href}?immutable=1` : name,
      descriptor === null || snapshot !== undefined ? flags | sqliteConstants.SQLITE_OPEN_NOFOLLOW : flags);
    const opened = statSync(dbPath, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || realpathSync(dbPath) !== dbPath) throw new AgyUnavailable();
    db.exec("PRAGMA busy_timeout = 100");
    const rows = db.query<{ idx: number }, []>(`SELECT idx FROM steps ORDER BY idx LIMIT ${MAX_ENTRIES + 1}`).all();
    let stableForCache = beforeOpen === undefined;
    for (const file of files) {
      const after = statSync(file.path, { bigint: true }), pinned = fstatSync(file.fd, { bigint: true });
      if (after.dev !== file.stat.dev || after.ino !== file.stat.ino || realpathSync(file.path) !== file.path) throw new AgyUnavailable();
      if (file.path.endsWith("-wal")) {
        if (pinned.size < file.stat.size) throw new AgyUnavailable();
        if (pinned.size !== file.stat.size || pinned.mtimeNs !== file.stat.mtimeNs || pinned.ctimeNs !== file.stat.ctimeNs) stableForCache = false;
      } else {
        if (pinned.size !== file.stat.size || pinned.mtimeNs !== file.stat.mtimeNs || pinned.ctimeNs !== file.stat.ctimeNs) throw new AgyUnavailable();
      }
    }
    if (existsSync(`${dbPath}-wal`) !== walBefore || existsSync(`${dbPath}-shm`) !== shmBefore
      || (!wal && existsSync(`${dbPath}-journal`))) throw new AgyUnavailable();
    if (rows.length > MAX_ENTRIES || rows.some((row) => !Number.isSafeInteger(row.idx) || row.idx < 0)) throw new AgyUnavailable();
    const indices = new Set(rows.map((row) => row.idx));
    if (stableForCache) {
      try {
        const finalSig = catalogSignature(dbPath);
        const dbSig = `${before.dev}:${before.ino}:${before.size}:${before.mtimeNs}:${before.ctimeNs}`;
        const walFile = files.find((file) => file.path.endsWith("-wal"));
        const shmFile = files.find((file) => file.path.endsWith("-shm"));
        const walPart = walFile ? `${walFile.stat.dev}:${walFile.stat.ino}:${walFile.stat.size}:${walFile.stat.mtimeNs}:${walFile.stat.ctimeNs}` : null;
        const shmPart = shmFile ? `${shmFile.stat.dev}:${shmFile.stat.ino}:${shmFile.stat.size}:${shmFile.stat.mtimeNs}:${shmFile.stat.ctimeNs}` : null;
        const parts = finalSig.split("|");
        const matchesSnapshot = parts[0] === dbSig
          && (walPart === null ? (!walBefore ? parts[1] === "absent" : true) : parts[1] === walPart)
          && (shmPart === null ? (!shmBefore ? parts[2] === "absent" : true) : parts[2] === shmPart)
          && (wal || parts[3] === "absent");
        if (matchesSnapshot) {
          catalogCache.delete(dbPath);
          catalogCache.set(dbPath, { signature: finalSig, indices });
          if (catalogCache.size > 16) catalogCache.delete(catalogCache.keys().next().value!);
        }
      } catch { /* skip caching if side files changed right after verification */ }
    }
    return new Set(indices);
  } catch { throw new AgyUnavailable(); }
  finally {
    db?.close();
    for (const sideFd of sideFds) closeSync(sideFd);
    if (fd !== undefined) closeSync(fd);
    if (snapshot !== undefined) rmSync(snapshot, { recursive: true, force: true });
  }
}

function entry(line: string): Record<string, unknown> {
  let value: Record<string, unknown>;
  try { value = record(JSON.parse(line)); } catch { throw new AgyUnavailable(); }
  if (!Number.isSafeInteger(value.step_index) || (value.step_index as number) < 0 || typeof value.type !== "string") throw new AgyUnavailable();
  return value;
}

export interface AgyProjection { segments: { start: number; end: number }[]; promptStarts: number[]; revision: string; indices: number[]; activity: "working" | "idle" }
export function agyProjection(path: string, fd: number): AgyProjection {
  const stat = fstatSync(fd);
  const identity = `${stat.dev}:${stat.ino}`;
  const changed = `${stat.mtimeMs}:${stat.ctimeMs}`;
  let index = indexes.get(path);
  if (!index || index.identity !== identity || stat.size < index.size || (stat.size === index.size && changed !== index.changed)) {
    index = { identity, size: stat.size, changed, scanned: 0, revision: randomUUID(), steps: [], visible: [], retired: new Set() };
  }
  index.size = stat.size; index.changed = changed;
  indexes.delete(path); indexes.set(path, index);
  if (indexes.size > 16) indexes.delete(indexes.keys().next().value!);
  let position = index.scanned;
  let carry: Buffer[] = [];
  let carried = 0;
  const end = Math.min(stat.size, position + LEDGER_SCAN_BYTES);
  while (position < end) {
    const chunk = Buffer.alloc(Math.min(64 * 1024, end - position));
    const read = readSync(fd, chunk, 0, chunk.length, position);
    if (!read) throw new AgyUnavailable();
    const bytes = chunk.subarray(0, read);
    let start = 0;
    for (let newline = bytes.indexOf(10); newline !== -1; newline = bytes.indexOf(10, start)) {
      if (carried + newline - start > MAX_LINE) throw new AgyUnavailable();
      const line = (carried ? Buffer.concat([...carry, bytes.subarray(start, newline)]) : bytes.subarray(start, newline)).toString("utf8");
      const lineStart = position + start - carried;
      const lineEnd = position + newline + 1;
      carry = []; carried = 0;
      const value = entry(line);
      const number = value.step_index as number;
      if (index.steps.length && number <= index.steps.at(-1)!.index) {
        while (index.steps.length && index.steps.at(-1)!.index >= number) index.steps.pop();
      }
      // DONE completes one exported step, not the turn. In the native 1.3.3 trace,
      // a planner response with tools continues work; its tool-free answer ends it.
      // Reasoning is exported after the planner finishes, so it cannot prove Thinking.
      const activity = value.status !== "DONE" ? undefined
        : value.type === "USER_INPUT" ? "working"
        : value.type === "PLANNER_RESPONSE"
          ? (Array.isArray(value.tool_calls) && value.tool_calls.length > 0) || typeof value.content !== "string" || !value.content.trim() ? "working" : "idle"
          : undefined;
      index.steps.push({ index: number, start: lineStart, end: lineEnd, type: value.type as string, status: String(value.status ?? ""), digest: hash(line), activity });
      if (index.steps.length > MAX_ENTRIES) throw new AgyUnavailable();
      index.scanned = lineEnd;
      start = newline + 1;
    }
    if (start < bytes.length) { carry.push(bytes.subarray(start)); carried += bytes.length - start; }
    if (carried > MAX_LINE) throw new AgyUnavailable();
    position += read;
  }
  if (position < stat.size) throw new AgyUnavailable();
  const catalog = agyCatalog(path);
  // Native idle rewind updates the DB before any replacement ledger lines arrive.
  // DB-only steps are normal; equality or a strict prefix would reject healthy logs.
  const physicalStarts = new Set(index.steps.map((step) => step.start));
  for (const start of index.retired) if (!physicalStarts.has(start)) index.retired.delete(start);
  // Once the active DB removed a displayed step, its old bytes cannot return merely
  // because the replacement DB row precedes the replacement export. Never-published
  // lagging steps remain eligible. The set is bounded by the active physical index.
  for (const step of index.visible) if (!catalog.has(step.index) && physicalStarts.has(step.start)) index.retired.add(step.start);
  const retained = index.steps.filter((step) => catalog.has(step.index) && !index.retired.has(step.start));
  const visible = retained.at(-1)?.status !== "DONE" ? retained.slice(0, -1) : retained;
  // A DB snapshot can lag an exported append. Keep the physical index intact so the
  // next poll can admit it. Only changes to already published spans invalidate paging.
  if (index.visible.some((step, at) => visible[at]?.start !== step.start || visible[at]?.end !== step.end)) index.revision = randomUUID();
  index.visible = visible;
  const segments: AgyProjection["segments"] = [];
  const promptStarts: number[] = [], indices: number[] = [];
  let length = 0;
  let activity: AgyProjection["activity"] = "idle";
  for (const step of visible) {
    if (step.activity !== undefined) activity = step.activity;
    indices.push(step.index);
    if (step.type === "USER_INPUT" && step.status === "DONE") promptStarts.push(length);
    const previous = segments.at(-1);
    if (previous?.end === step.start) previous.end = step.end;
    else segments.push({ start: step.start, end: step.end });
    length += step.end - step.start;
  }
  return { segments, promptStarts, revision: index.revision, indices, activity };
}

/** Keep one fd through projection and page reads, and reject a cut during the read. */
export function withAgyHistory<T>(path: string, read: (projection: AgyProjection, fd: number) => T): T {
  const fd = openSync(path, "r");
  try {
    if (realpathSync(path) !== path) throw new AgyUnavailable();
    const before = fstatSync(fd);
    const projection = agyProjection(path, fd);
    const result = read(projection, fd);
    const after = statSync(path), pinned = fstatSync(fd);
    const current = agyCatalog(path);
    if (before.dev !== after.dev || before.ino !== after.ino || pinned.size < before.size
      || (pinned.size === before.size && (pinned.mtimeMs !== before.mtimeMs || pinned.ctimeMs !== before.ctimeMs))
      || projection.indices.some((index) => !current.has(index))) throw new AgyUnavailable();
    return result;
  } finally { closeSync(fd); }
}

/** A USER_INPUT step's prompt, without the request wrapper Agy adds around it. */
export function agyUserText(text: string): string {
  if (!text.startsWith("<USER_REQUEST>")) return text;
  const end = text.lastIndexOf("</USER_REQUEST>");
  if (end < 0) return text;
  const suffix = text.slice(end + "</USER_REQUEST>".length);
  if (!/^\s*<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/.test(suffix)) return text;
  return text.slice("<USER_REQUEST>".length, end).replace(/^\n|\n$/g, "");
}
function outputRef(path: string, step: Step): string {
  const index = indexes.get(path)!;
  return `agy:${hash(JSON.stringify([path, index.identity, index.revision, step.start, step.digest]))}`;
}
export function parseAgyTranscript(text: string, path?: string): ConversationTurn[] {
  const turns: ConversationTurn[] = [];
  const steps = path ? new Map(indexes.get(path)?.visible.map((step) => [step.index, step])) : undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const value = entry(line);
    if (value.status !== "DONE") continue;
    const content = typeof value.content === "string" ? value.content : "";
    const ts = typeof value.created_at === "string" ? value.created_at : null;
    if (value.type === "USER_INPUT") { turns.push({ role: "user", ts, parts: [{ kind: "text", text: agyUserText(content) }] }); continue; }
    if (value.type !== "PLANNER_RESPONSE" && value.type !== "GENERIC") continue;
    const parts: ConversationPart[] = [];
    if (value.type === "GENERIC") {
      if (!content) continue;
      // Native exports provide no call ID. Keep this result independent of planner calls.
      const part: Extract<ConversationPart, { kind: "tool" }> = { kind: "tool", name: "Tool output", summary: `Step ${value.step_index}`, input: "", output: "" };
      const step = steps?.get(value.step_index as number);
      trimOutput(part, content, path && step ? outputRef(path, step) : `agy:${hash(line)}`);
      parts.push(part);
    } else {
      if (content) parts.push({ kind: "text", text: content });
      for (const call of Array.isArray(value.tool_calls) ? value.tool_calls : []) {
        const tool = record(call), input = record(tool.args);
        if (typeof tool.name !== "string") continue;
        const mapped = { ...input, command: input.CommandLine, file_path: input.AbsolutePath ?? input.TargetFile };
        parts.push({ kind: "tool", name: tool.name, summary: toolSummary(tool.name, mapped), input: trimToolInput(input), output: "" });
      }
    }
    if (!parts.length) continue;
    const previous = turns.at(-1);
    if (previous?.role === "assistant") { previous.parts.push(...parts); previous.end_ts = ts ?? undefined; }
    else turns.push({ role: "assistant", ts, end_ts: ts ?? undefined, parts });
  }
  return turns;
}

export interface AgyAskQuestion {
  question: string;
  options: string[];
  isMultiSelect: boolean;
}

const ASK_QUESTION_TAIL_BYTES = 512 * 1024;
const ASK_QUESTION_FULL_TAIL_BYTES = 2 * 1024 * 1024;

function parseAskQuestionsArg(raw: unknown): AgyAskQuestion[] {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try { parsed = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(parsed)) return [];
  const questions: AgyAskQuestion[] = [];
  for (const item of parsed) {
    const q = record(item);
    const question = typeof q.question === "string" ? q.question.trim() : "";
    const options = Array.isArray(q.options) ? q.options.filter((opt): opt is string => typeof opt === "string" && opt.trim().length > 0).map((opt) => opt.trim()) : [];
    if (!question || options.length === 0) continue;
    questions.push({ question, options, isMultiSelect: q.is_multi_select === true });
  }
  return questions;
}

function readPendingAgyAskQuestion(path: string, tailBytes: number): { result: { call: string; questions: AgyAskQuestion[] } | null; truncatedAsk: boolean } {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return { result: null, truncatedAsk: false };
  }
  try {
    const stat = fstatSync(fd);
    const start = Math.max(0, stat.size - tailBytes);
    const len = stat.size - start;
    if (len <= 0) return { result: null, truncatedAsk: false };
    const buf = Buffer.alloc(len);
    const read = readSync(fd, buf, 0, len, start);
    if (read <= 0) return { result: null, truncatedAsk: false };
    let text = buf.subarray(0, read).toString("utf8");
    if (start > 0) {
      const firstNewline = text.indexOf("\n");
      if (firstNewline < 0) return { result: null, truncatedAsk: false };
      text = text.slice(firstNewline + 1);
    }
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!.trim();
      if (!line) continue;
      let value: Record<string, unknown>;
      try { value = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (value.type === "USER_INPUT") return { result: null, truncatedAsk: false };
      if (value.type === "GENERIC" && value.status === "DONE" && typeof value.content === "string" && /(?:^|\n)A1:\s/.test(value.content)) {
        return { result: null, truncatedAsk: false };
      }
      if (value.type === "PLANNER_RESPONSE") {
        const calls = Array.isArray(value.tool_calls) ? value.tool_calls : [];
        let sawAskCall = false;
        for (let j = calls.length - 1; j >= 0; j -= 1) {
          const tool = record(calls[j]);
          if (tool.name !== "ask_question") continue;
          sawAskCall = true;
          const args = record(tool.args);
          const questions = parseAskQuestionsArg(args.questions);
          if (questions.length > 0) {
            return { result: { call: `${String(value.step_index ?? "")}:${String(value.created_at ?? "")}`, questions }, truncatedAsk: false };
          }
        }
        const truncated = Array.isArray(value.truncated_fields) && value.truncated_fields.includes("tool_calls");
        return { result: null, truncatedAsk: sawAskCall || truncated };
      }
    }
    return { result: null, truncatedAsk: false };
  } catch {
    return { result: null, truncatedAsk: false };
  } finally {
    closeSync(fd);
  }
}

/** Latest unanswered ask_question call from an Agy transcript tail, if any. */
export function pendingAgyAskQuestion(path: string): { call: string; questions: AgyAskQuestion[] } | null {
  const first = readPendingAgyAskQuestion(path, ASK_QUESTION_TAIL_BYTES);
  if (first.result) return first.result;
  if (first.truncatedAsk && path.endsWith("/transcript.jsonl")) {
    const fullPath = path.replace(/\/transcript\.jsonl$/, "/transcript_full.jsonl");
    return readPendingAgyAskQuestion(fullPath, ASK_QUESTION_FULL_TAIL_BYTES).result;
  }
  return null;
}

export function agyToolOutput(path: string, ref: string): string | null {
  if (!/^agy:[A-Za-z0-9_-]{43}$/.test(ref)) return null;
  try {
    return withAgyHistory(path, (projection, fd) => {
      const visible = new Set(projection.indices);
      for (const step of indexes.get(path)!.visible) {
        if (step.type !== "GENERIC" || !visible.has(step.index) || outputRef(path, step) !== ref) continue;
        const bytes = Buffer.alloc(step.end - step.start);
        if (readSync(fd, bytes, 0, bytes.length, step.start) !== bytes.length) return null;
        const value = entry(bytes.toString("utf8"));
        const text = typeof value.content === "string" ? value.content : "";
        return text.length > 2_000_000 ? `${text.slice(0, 2_000_000)}\n… trimmed` : text;
      }
      return null;
    });
  } catch { return null; }
}
