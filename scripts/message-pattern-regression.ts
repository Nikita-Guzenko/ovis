/** bun run check run --build bun scripts/message-pattern-regression.ts
 * Reads a real Codex JSONL transcript over HTTP in an isolated herdr. No intercepted app APIs.
 * UI_EVIDENCE_DIR saves screenshots. Replay must not emit terminal input or mutate the transcript.
 */
import "./test-herdr.ts";
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { chromePath } from "./chrome-path.ts";
import { createServer } from "../server/index.ts";
import { workspaceCreate, workspaceClose, herdrRpc } from "../server/herdr/client.ts";
import { UsageService } from "../server/usage.ts";

assert.notEqual(process.env.HERDR_TEST_LIVE, "1");
const root = mkdtempSync(join(tmpdir(), "ovis-pattern-"));
const codexHome = join(root, "codex-home");
mkdirSync(join(codexHome, "sessions"), { recursive: true });
const thread = "01a0c7a1-56d9-7e20-9f08-f7a2d973bc12";
const transcript = join(codexHome, "sessions", `rollout-${thread}.jsonl`);
const prompt = "How does the new reply pattern work?";
const answer = "The reply uses **real Markdown** and a quiet footer. Replay animates this saved answer locally. It never sends another message.";
const timestamp = new Date().toISOString();
const records = [
  { type: "session_meta", payload: { id: thread, cwd: root } },
  { type: "response_item", timestamp, payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] } },
  { type: "response_item", timestamp, payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: answer }] } },
].map(row => JSON.stringify(row)).join("\n");
writeFileSync(transcript, records);
const db = new Database(join(codexHome, "state_5.sqlite"));
db.exec("CREATE TABLE threads (id TEXT, rollout_path TEXT, cwd TEXT, archived INTEGER, agent_role TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, first_user_message TEXT)");
db.query("INSERT INTO threads VALUES (?, ?, ?, 0, NULL, 1, 1, 'cli', ?)").run(thread, transcript, root, prompt);
db.close();
const standIn = join(root, "codex");
writeFileSync(standIn, "#!/bin/sh\nsleep 600\n");
chmodSync(standIn, 0o755);
const evidence = process.env.UI_EVIDENCE_DIR;
if (evidence) mkdirSync(evidence, { recursive: true });
let browser: Browser | undefined;
let server: ReturnType<typeof createServer> | undefined;
let workspace: string | undefined;
try {
  const made = await workspaceCreate({ cwd: root, label: "ovis-pattern-test" });
  workspace = made.workspace.workspace_id;
  const pane = made.root_pane.pane_id;
  await herdrRpc("pane.send_text", { pane_id: pane, text: `${standIn} resume ${thread}\n` });
  const deadline = Date.now() + 10_000;
  for (;;) {
    const info = await herdrRpc<{ process_info?: { foreground_processes?: { argv?: string[] }[] } }>("pane.process_info", { pane_id: pane });
    if (info.process_info?.foreground_processes?.some(process => process.argv?.includes(standIn))) break;
    assert(Date.now() < deadline, "isolated transcript process starts");
    await Bun.sleep(25);
  }
  await herdrRpc("pane.report_agent", { pane_id: pane, source: "manual", agent: "codex", state: "idle", agent_session_path: transcript });
  server = createServer({ port: 0, hostname: "127.0.0.1", token: "", stateDir: join(root, "state"), codexHome, usage: new UsageService(undefined, []) });
  const origin = `http://127.0.0.1:${server.port}`;
  const response = await fetch(`${origin}/api/pane/conversation?pane_id=${pane}`);
  const conversation = await response.json();
  assert.equal(response.status, 200, JSON.stringify(conversation));
  assert.equal(conversation.source, "codex-transcript");
  browser = await chromium.launch({ executablePath: chromePath(), headless: true, args: ["--no-sandbox"] });
  for (const width of [1440, 390]) {
    const context = await browser.newContext({ viewport: { width, height: 1000 }, hasTouch: width === 390, serviceWorkers: "block" });
    await context.addInitScript(() => localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", defaultView: "chat", progressCollapsed: true })));
    const page = await context.newPage();
    const errors: string[] = [];
    let inputFrames = 0;
    page.on("pageerror", error => errors.push(error.message));
    page.on("websocket", socket => socket.on("framesent", frame => {
      const text = String(frame.payload);
      if (/"type":"(?:input|send|submit)/.test(text)) inputFrames++;
    }));
    await page.goto(`${origin}/?pane=${pane}`);
    const reply = page.locator(".chat-reply-pattern").last();
    const replay = reply.getByRole("button", { name: "Replay", exact: true });
    await replay.waitFor();
    assert.equal(await reply.locator("strong").textContent(), "real Markdown");
    const bubble = page.locator('.chat-bubble[data-variant="muted"]').first();
    const bounds = await bubble.boundingBox();
    const parent = await page.locator(".chat-user-row").first().boundingBox();
    assert(bounds && parent && Math.abs(bounds.x + bounds.width - parent.x - parent.width) < 2, "user bubble aligns right");
    assert.equal(await bubble.evaluate(el => getComputedStyle(el).borderRadius), "16px");
    assert.equal(await reply.locator('[data-variant="ghost"]').evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
    if (evidence) await page.screenshot({ path: join(evidence, `messages-${width}.png`) });
    const before = inputFrames;
    await replay.click();
    assert(await replay.evaluate(el => el === document.activeElement), "Replay keeps focus");
    await reply.locator('[data-slot="marker"]').waitFor();
    assert.equal(await reply.locator('[aria-busy="true"]').count(), 1);
    if (evidence) await page.screenshot({ path: join(evidence, `pending-${width}.png`) });
    await reply.locator(".chat-reply-cursor").waitFor();
    if (evidence) await page.screenshot({ path: join(evidence, `streaming-${width}.png`) });
    await reply.locator('[aria-busy="false"]').waitFor();
    assert.equal(await reply.locator("strong").textContent(), "real Markdown");
    assert(await replay.evaluate(el => el === document.activeElement));
    assert.equal(inputFrames, before, "Replay emits no terminal input");
    assert.equal(readFileSync(transcript, "utf8"), records, "Replay leaves transcript unchanged");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await replay.click();
    assert.equal(await reply.locator('[aria-busy="false"]').count(), 1);
    assert.equal(await reply.locator(".chat-reply-cursor").count(), 0);
    assert.equal(await reply.locator("strong").textContent(), "real Markdown");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.deepEqual(errors, []);
    console.log(`PASS: ${width}px real transcript, alignment, Markdown, marker, replay, focus, no input and reduced motion.`);
    await context.close();
  }
} finally {
  await browser?.close();
  await server?.stop();
  if (workspace) await workspaceClose(workspace);
  rmSync(root, { recursive: true, force: true });
}
