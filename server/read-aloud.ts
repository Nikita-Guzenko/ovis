/** Local Kokoro Lewis output. Browser requests stay behind index.ts authentication and origin gates. */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isJsonObject, jsonResponse, setRequestRoute } from "./http.ts";
import { loadVoiceCredentials } from "./voice-bridge.ts";

export const READ_ALOUD_MAX_CHARS = 12_000;
const MAX_BODY_BYTES = 80_000;
const MAX_AUDIO_BYTES = 18 * 1024 * 1024;
const MAX_PENDING = 2;
const JOB_TIMEOUT_MS = 120_000;
const IDLE_TIMEOUT_MS = 60_000;

export const HIGH_QUALITY_VOICES: Record<string, { id: string; lang: "ru" | "en"; name: string }> = {
  alexei: { id: "069ff31a-5524-4945-a403-f746ee617507", lang: "ru", name: "Alexei (Executive RU)" },
  sergei: { id: "1e4176b1-3db9-44d6-a601-4fe68b041942", lang: "ru", name: "Sergei (Clear RU)" },
  daria: { id: "25b7aaa6-1670-42dc-b791-419322400803", lang: "ru", name: "Daria (Executive Female RU)" },
  derek: { id: "68fb6747-b6ea-4c44-a18e-4e29921424d3", lang: "en", name: "Derek (Deep Advisor EN)" },
  baritone: { id: "9fb269e7-70fe-4cbe-aa3f-28bdb67e3e84", lang: "en", name: "Steve (Baritone EN)" },
};

export interface SynthesizeOptions {
  text: string;
  voice?: string;
  lang?: string;
}

class SpeechError extends Error {
  constructor(readonly code: string, readonly status: number, message: string) { super(message); }
}
interface PendingAudio {
  resolve: (audio: Buffer) => void;
  reject: (error: SpeechError) => void;
  chunks: Buffer[];
  length: number;
  expected?: number;
  timer: ReturnType<typeof setTimeout>;
}

/** One model per server, serial inference and a small admission queue; no audio or text is persisted. */
export class ReadAloudService {
  private worker: ChildProcessWithoutNullStreams | null = null;
  private pending: PendingAudio | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private count = 0;
  private closed = false;
  private readonly python: string;
  private readonly model: string;
  private readonly voices: string;
  private readonly cartesiaKey: string;
  private readonly cartesiaVoice: string;
  constructor(env: Record<string, string | undefined> = process.env) {
    const cache = join(homedir(), ".cache");
    this.python = env["OVIS_KOKORO_PYTHON"] || join(cache, "hf-kokoro-venv/bin/python");
    this.model = env["OVIS_KOKORO_MODEL"] || join(cache, "hyperframes/tts/models/kokoro-v1.0.onnx");
    this.voices = env["OVIS_KOKORO_VOICES"] || join(cache, "hyperframes/tts/voices/voices-v1.0.bin");
    this.cartesiaKey =
      env["CARTESIA_API_KEY"] ||
      (env === process.env ? (loadVoiceCredentials().cartesiaApiKey ?? "") : "");
    this.cartesiaVoice = env["CARTESIA_VOICE_ID"] || "069ff31a-5524-4945-a403-f746ee617507";
  }
  available(): boolean {
    return Boolean(this.cartesiaKey) || [this.python, this.model, this.voices].every((path) => existsSync(path));
  }
  synthesize(input: string | SynthesizeOptions, signal?: AbortSignal): Promise<{ audio: Buffer; voiceId: string }> {
    if (this.closed) return Promise.reject(new SpeechError("speech_unavailable", 503, "Read aloud is unavailable. Try again."));
    if (!this.available()) return Promise.reject(new SpeechError("speech_unavailable", 503, "Install the local Kokoro runtime or set CARTESIA_API_KEY to enable read aloud."));
    const options: SynthesizeOptions = typeof input === "string" ? { text: input } : input;
    if (this.cartesiaKey) {
      return this.generateCartesia(options, signal);
    }
    if (this.count >= MAX_PENDING) return Promise.reject(new SpeechError("speech_busy", 429, "Read aloud is busy. Try again shortly."));
    this.count++;
    const result = this.tail.catch(() => undefined).then(async () => {
      if (this.closed || signal?.aborted) throw new SpeechError("speech_canceled", 499, "Playback was canceled.");
      const audio = await this.generate(options.text, signal);
      return { audio, voiceId: "bm_lewis" };
    });
    this.tail = result.catch(() => undefined);
    return result.finally(() => { this.count--; });
  }
  private async generateCartesia(options: SynthesizeOptions, signal?: AbortSignal): Promise<{ audio: Buffer; voiceId: string }> {
    const isRussian = /[а-яА-ЯёЁ]/.test(options.text) || options.lang?.toLowerCase().startsWith("ru");
    const lang = isRussian ? "ru" : "en";
    
    // Voice selection:
    // 1. If explicitly specified by key (e.g. 'alexei', 'derek') or valid UUID
    let selectedVoiceId = "";
    if (options.voice) {
      const lower = options.voice.toLowerCase().trim();
      const match = HIGH_QUALITY_VOICES[lower];
      if (match) {
        selectedVoiceId = match.id;
      } else if (/^[0-9a-f-]{36}$/i.test(options.voice)) {
        selectedVoiceId = options.voice;
      }
    }
    // 2. Fallback to appropriate language executive defaults
    if (!selectedVoiceId) {
      selectedVoiceId = isRussian
        ? (HIGH_QUALITY_VOICES["alexei"]?.id ?? "069ff31a-5524-4945-a403-f746ee617507")
        : (this.cartesiaVoice || HIGH_QUALITY_VOICES["derek"]?.id || "68fb6747-b6ea-4c44-a18e-4e29921424d3");
    }

    const res = await fetch("https://api.cartesia.ai/tts/bytes", {
      method: "POST",
      headers: {
        "X-API-Key": this.cartesiaKey,
        "Cartesia-Version": "2024-06-10",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model_id: "sonic-latest",
        transcript: options.text,
        voice: {
          mode: "id",
          id: selectedVoiceId
        },
        output_format: {
          container: "wav",
          encoding: "pcm_s16le",
          sample_rate: 24000
        },
        language: lang
      }),
      signal
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new SpeechError("speech_unavailable", 503, `Cartesia TTS failed: ${errText}`);
    }
    const arrayBuf = await res.arrayBuffer();
    return { audio: Buffer.from(arrayBuf), voiceId: selectedVoiceId };
  }
  private stopWorker(error = new SpeechError("speech_unavailable", 503, "Read aloud failed. Try again.")): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const worker = this.worker;
    this.worker = null;
    const pending = this.pending;
    this.pending = null;
    if (pending) { clearTimeout(pending.timer); pending.reject(error); }
    worker?.kill("SIGKILL");
  }
  private ensureWorker(): ChildProcessWithoutNullStreams {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    if (this.worker) return this.worker;
    const worker = spawn(this.python, ["-u", join(import.meta.dir, "kokoro-worker.py"), this.model, this.voices], { stdio: ["pipe", "pipe", "pipe"] });
    this.worker = worker;
    worker.stderr.resume(); // Dependency messages may contain input; never copy them to server logs.
    worker.on("error", () => { if (this.worker === worker) this.stopWorker(); });
    worker.stdin.on("error", () => { if (this.worker === worker) this.stopWorker(); });
    worker.on("exit", () => { if (this.worker === worker) this.stopWorker(); });
    worker.stdout.on("data", (chunk: Buffer) => {
      const pending = this.pending;
      if (!pending || this.worker !== worker) return;
      pending.chunks.push(chunk);
      pending.length += chunk.length;
      if (pending.length > MAX_AUDIO_BYTES + 4) { this.stopWorker(); return; }
      if (pending.length < 4) return;
      pending.expected ??= Buffer.concat(pending.chunks).readUInt32BE(0);
      const size = pending.expected;
      if (size === 0 || size > MAX_AUDIO_BYTES || pending.length > size + 4) { this.stopWorker(); return; }
      if (pending.length !== size + 4) return;
      const audio = Buffer.concat(pending.chunks, pending.length).subarray(4);
      if (audio.toString("ascii", 0, 4) !== "RIFF" || audio.toString("ascii", 8, 12) !== "WAVE") { this.stopWorker(); return; }
      this.pending = null;
      clearTimeout(pending.timer);
      // 15 Nov 2026: release model memory after inactivity without delaying the next reply.
      this.idle = setTimeout(() => this.stopWorker(), IDLE_TIMEOUT_MS);
      this.idle.unref();
      pending.resolve(audio);
    });
    return worker;
  }
  private generate(text: string, signal?: AbortSignal): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const worker = this.ensureWorker();
      const abort = (): void => this.stopWorker(new SpeechError("speech_canceled", 499, "Playback was canceled."));
      const finish = (): void => signal?.removeEventListener("abort", abort);
      const timer = setTimeout(() => this.stopWorker(new SpeechError("speech_timeout", 504, "Read aloud took too long. Try a shorter reply.")), JOB_TIMEOUT_MS);
      this.pending = { chunks: [], length: 0, timer, resolve: (audio) => { finish(); resolve(audio); }, reject: (error) => { finish(); reject(error); } };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      worker.stdin.write(`${JSON.stringify({ text })}\n`, (error) => { if (error && this.worker === worker) this.stopWorker(); });
    });
  }
  stop(): void { this.closed = true; this.stopWorker(); }
}

/** Cap raw bytes while reading, before JSON.parse can allocate an unbounded string. */
async function requestPayload(request: Request): Promise<SynthesizeOptions> {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) throw new SpeechError("speech_too_large", 413, "Use a shorter reply for read aloud.");
  const reader = request.body?.getReader();
  if (!reader) throw new SpeechError("invalid_request", 400, "Send a JSON object with non-empty text.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > MAX_BODY_BYTES) { await reader.cancel(); throw new SpeechError("speech_too_large", 413, "Use a shorter reply for read aloud."); }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new SpeechError("invalid_request", 400, "Send valid JSON with non-empty text."); }
  if (!isJsonObject(body) || typeof body["text"] !== "string" || !body["text"].trim()) throw new SpeechError("invalid_request", 400, "Send a JSON object with non-empty text.");
  if (body["text"].length > READ_ALOUD_MAX_CHARS) throw new SpeechError("speech_too_large", 413, "Use at most 12000 characters for read aloud.");
  return {
    text: body["text"].trim(),
    voice: typeof body["voice"] === "string" ? body["voice"].trim() : undefined,
    lang: typeof body["lang"] === "string" ? body["lang"].trim() : undefined,
  };
}
export async function handleReadAloudRequest(request: Request, service: ReadAloudService): Promise<Response> {
  setRequestRoute("/api/read-aloud");
  const headers = { "cache-control": "no-store" };
  if (request.method === "GET") {
    return jsonResponse({
      available: service.available(),
      voices: HIGH_QUALITY_VOICES,
      defaultRussian: "alexei",
      defaultEnglish: "derek"
    }, 200, headers);
  }
  if (request.method !== "POST") return jsonResponse({ error: { code: "method_not_allowed", message: "Use POST to read text aloud." } }, 405, { ...headers, allow: "GET, POST" });
  try {
    const payload = await requestPayload(request);
    const { audio, voiceId } = await service.synthesize(payload, request.signal);
    return new Response(new Uint8Array(audio), {
      headers: {
        ...headers,
        "content-type": "audio/wav",
        "content-length": String(audio.length),
        "x-voice": voiceId
      }
    });
  } catch (error) {
    const failure = error instanceof SpeechError ? error : new SpeechError("speech_unavailable", 503, "Read aloud failed. Try again.");
    return jsonResponse({ error: { code: failure.code, message: failure.message } }, failure.status, headers);
  }
}
