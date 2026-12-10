/** bun run build; HERDR_TEST_SESSION=ovis-pane-buttons bun scripts/chat-pane-navigation-regression.ts
 * CHECK_CAPSULE=1 also checks capsule layout and real terminal delivery; CAPSULE_TOUCH=1 uses touch targets.
 * VOICE_TEST_DIST overrides dist. Uses an isolated herdr. Checks pane navigation and absence of the removed speaker control.
 */
import "./test-herdr.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { chromePath } from "./chrome-path.ts";
import { createServer } from "../server/index.ts";
import { workspaceCreate, workspaceClose, herdrRpc, sessionSnapshot } from "../server/herdr/client.ts";
import { UsageService } from "../server/usage.ts";

assert.notEqual(process.env.HERDR_TEST_LIVE, "1", "Use the isolated test session for navigation checks.");
const root = mkdtempSync(join(tmpdir(), "ovis-voice-"));
const dist = resolve(process.env.VOICE_TEST_DIST || "dist");
const evidence = process.env.UI_EVIDENCE_DIR;
if (evidence) mkdirSync(evidence, { recursive: true });
let server: ReturnType<typeof createServer> | undefined;
let browser: Browser | undefined;
let workspace: string | undefined;
const extraWorkspaces: string[] = [];
try {
  const made = await workspaceCreate({ cwd: root, label: "ovis-test-voice" });
  workspace = made.workspace.workspace_id;
  const pane = made.root_pane.pane_id;
  await herdrRpc("pane.report_agent", { pane_id: pane, source: "manual", agent: "claude", state: "idle" });
  for (let i = 0; i < 2; i++) {
    const extra = await workspaceCreate({ cwd: root, label: `ovis-nav-${i}` });
    extraWorkspaces.push(extra.workspace.workspace_id);
    await herdrRpc("pane.report_agent", { pane_id: extra.root_pane.pane_id, source: "manual", agent: "claude", state: "idle" });
  }
  const fixtureSnapshot = await sessionSnapshot();
  const paneCount = fixtureSnapshot.panes.length;
  for (const candidate of fixtureSnapshot.panes) {
    await herdrRpc("pane.report_agent", { pane_id: candidate.pane_id, source: "manual", agent: "claude", state: "idle" });
  }
  server = createServer({ port: 0, hostname: "127.0.0.1", token: "", stateDir: join(root, "state"), usage: new UsageService(undefined, []) });
  const origin = `http://127.0.0.1:${server.port}`;
  browser = await chromium.launch({ executablePath: chromePath(), headless: true,
    args: ["--no-sandbox", "--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets"] });
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 390, height: 844 }, hasTouch: process.env.CAPSULE_TOUCH === "1" });
  // Intercepted fixture documents otherwise lose local WebSocket access in Chrome's LNA checks.
  try { await context.grantPermissions(["local-network-access"]); } catch { /* older Chrome */ }
  await context.addInitScript(({ pane }) => {
    localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", defaultView: "chat", darkTheme: "codex", palette: "codex", theme: "dark", showUsage: true, usageCount: "left", showAgentProgress: true, progressCollapsed: false }));
    localStorage.setItem(`ovis:view:${pane}`, "chat");
  }, { pane });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const answer = "Earlier saved answer.", timestamp = "2026-11-05T10:00:00Z";
  let quotaMode = "normal";
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if(url.pathname === "/api/usage") return route.fulfill({json:{providers:[{id:"claude",key:"claude:fixture",account:null,plan:"max",checked_at:new Date().toISOString(),problem:quotaMode === "failed" ? "failed" : null,windows:[
      ...(quotaMode === "weekly" ? [] : [{kind:"session",scope:null,used_percent:40,resets_at:null,starts_at:null}]),
      {kind:"week",scope:null,used_percent:70,resets_at:null,starts_at:null},
      {kind:"week",scope:"Sonnet",used_percent:99,resets_at:null,starts_at:null},
      {kind:"day",scope:null,used_percent:90,resets_at:null,starts_at:null}
    ]}]}});
    if (url.pathname.includes("/pane/conversation")) {
      return route.fulfill({ json: { pane_id: pane, source: "claude-transcript", history_id: "voice-fixture", turns: [
        { role: "assistant", ts: timestamp, end_ts: timestamp, parts: [
          { kind: "tool", name: "Read", summary: "Read Composer.css", input: JSON.stringify({file_path:"src/components/Composer.css"}), output: "Fixture file contents", call_id: "selected-read" },
          { kind: "thinking", text: "Private work stays silent." },
          { kind: "text", text: answer, phase: "final_answer" },
        ] },
      ], metadata:{model:"claude-opus",reasoning_effort:"high",context:{used:10000,window:200000}},truncated: false } });
    }
    if (url.pathname === "/api/machines" || url.pathname === "/api/machines/events") {
      const response = await route.fetch({ url: `${origin}/api/machines` });
      const roster = await response.json();
      for (const machine of roster.machines) for (const p of machine.snapshot?.panes ?? []) p.plan = {done:1,total:3,current:"Check the layout"};
      if(url.pathname.endsWith("/events")) return route.fulfill({status:200,contentType:"text/event-stream",body:`retry: 3600000\ndata: ${JSON.stringify({type:"machines",machines:roster.machines})}\n\n`});
      return route.fulfill({response,json:roster});
    }
    if(url.pathname.endsWith("/pane/plan")) return route.fulfill({json:{plan:{steps:[
      {id:"1",label:"Read the code",status:"completed",active:null,blocked_by:[],owner:null,started_at:null,ended_at:null},
      {id:"2",label:"Check the layout",status:"in_progress",active:"Checking the layout",blocked_by:[],owner:null,started_at:null,ended_at:null},
      {id:"3",label:"Finish",status:"pending",active:null,blocked_by:[],owner:null,started_at:null,ended_at:null}
    ]},server_time:new Date().toISOString()}});
    const file = join(dist, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    if (url.origin === origin && !/^\/(api|ws)(\/|$)/.test(url.pathname) && existsSync(file)) {
      const types: Record<string, string> = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
      return route.fulfill({ body: readFileSync(file), contentType: types[extname(file)] || "application/octet-stream" });
    }
    return route.continue();
  });
  await page.goto(`${origin}/?pane=${encodeURIComponent(pane)}`);
  await page.getByText(answer, { exact: true }).waitFor();
  for(const width of [320,390,1440]) {
    await page.setViewportSize({width,height:1000});
    await page.locator(".composer-quotas").waitFor();
    assert.deepEqual(await page.locator(".composer-quotas .composer-usage").allTextContents(),["5H 60%","W 30%"]);
    assert.equal(await page.locator(".composer-compact, .composer-context, .composer-model-info, .composer-status .bg-tasks").count(),0);
    const checklist=page.locator(".task-checklist-toggle");
    await page.locator(".task-checklist-step").first().waitFor();
    assert.equal(await page.locator(".task-checklist-step").count(),3);
    assert.equal(await checklist.getAttribute("aria-expanded"),"true");
    await checklist.click();
    assert.equal(await page.locator(".task-checklist-step").count(),0);
    await checklist.click();
    await page.locator(".task-checklist-step").first().waitFor();
    const work=page.locator(".work-row-head").filter({hasText:"Composer.css"}).first();
    if(!await work.isVisible()) await page.locator(".work-block-head").first().click();
    await work.click();
    await page.getByText("Fixture file contents",{exact:true}).waitFor();
    await work.click();
    assert.equal(await page.getByRole("group",{name:"Quick actions",exact:true}).count(),0,"preset quick actions removed");
    assert.equal(await page.locator(".composer-action-chip").count(),0);
    await page.locator('input[type="file"]').first().setInputFiles({name:"notes.txt",mimeType:"text/plain",buffer:Buffer.from("UI evidence fixture")});
    const attachment=page.locator(".composer-attachment:visible");
    await attachment.waitFor();
    await page.locator(".composer-attachment.is-ready").waitFor();
    if(evidence) await page.screenshot({path:join(evidence,`selected-attachment-${width}.png`)});
    await attachment.getByRole("button",{name:"Remove notes.txt"}).click();
    await attachment.waitFor({state:"detached"});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width,"page fits viewport");
    if(evidence) await page.screenshot({path:join(evidence,`selected-ui-${width}.png`)});
  }
  console.log("PASS: real plan steps expand/collapse, tool details open, preset quick actions absent, uploads settle and files remove at 320/390/1440px.");
  // Exercise real App selection and wraparound through rendered composer buttons.
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    const visiblePrevious = page.getByRole("button", { name: "Previous pane", exact: true });
    const visibleNext = page.getByRole("button", { name: "Next pane", exact: true });
    const before = await page.url();
    const selected: string[] = [];
    for (let step = 0; step < paneCount; step++) {
      await visibleNext.click();
      await page.waitForFunction((old) => location.href !== old, step === 0 ? before : selected[step - 1]);
      selected.push(page.url());
    }
    assert.equal(new Set(selected).size, paneCount, "next traverses all fixture panes");
    assert.equal(page.url(), before, "next wraps to the starting pane");
    await visiblePrevious.click();
    await page.waitForURL(selected[paneCount - 2]!);
    await visibleNext.click();
    await page.waitForURL(before);
    assert.equal(await page.locator(".read-aloud-button").count(), 0, "speaker button removed");
    assert.equal(await page.getByRole("button", { name: /read.*aloud/i }).count(), 0);
    assert(await visiblePrevious.evaluate(el => el.nextElementSibling?.classList.contains("pane-next-button")), "pane arrows stay adjacent");
    if (process.env.CHECK_CAPSULE === "1") {
      const surface = page.locator(".composer-surface:visible");
      const input = page.locator(".composer-text:visible");
      assert(await surface.evaluate(el => el.classList.contains("composer-card")));
      await input.fill("Hello");
      const short = (await surface.boundingBox())!;
      const inputBox = (await input.boundingBox())!;
      const attachBox = (await page.getByRole("button", { name: "Attach files", exact: true }).boundingBox())!;
      const leftBox = (await page.locator(".composer-controls-left:visible").boundingBox())!;
      const sendBox = (await page.getByRole("button", { name: "Send message", exact: true }).boundingBox())!;
      assert(inputBox.width >= 40, `message field has usable width at ${width}px`);
      assert(attachBox.x + attachBox.width <= inputBox.x + 1, "attachment control precedes text");
      assert(inputBox.x + inputBox.width <= leftBox.x + 1, "text does not overlap actions");
      assert(leftBox.x + leftBox.width <= sendBox.x + 1, "pane actions do not overlap Send");
      assert(short.x >= 0 && short.x + short.width <= width + 1, "capsule stays within viewport");
      assert(short.height <= 90, "short input stays a compact capsule");
      const centers = [attachBox, inputBox, sendBox].map(box => box.y + box.height / 2);
      assert(Math.max(...centers) - Math.min(...centers) <= 2, "controls and input share one line");
      if (evidence) await page.screenshot({ path: join(evidence, `capsule-${width}.png`) });
      await input.fill("First line\nSecond line\nThird line\nFourth line\nFifth line");
      const long = (await surface.boundingBox())!;
      assert(long.height > short.height + 20, "multiline text grows capsule");
      if (evidence) await page.screenshot({ path: join(evidence, `capsule-multiline-${width}.png`) });
      await input.fill("");
    }
    if (evidence) await page.screenshot({ path: join(evidence, `pane-buttons-${width}.png`) });
  }
  if (process.env.CHECK_CAPSULE === "1") {
    const input = page.locator(".composer-text:visible");
    const suffix = `CAPSULE_DELIVERED_${Date.now()}`;
    await input.fill(`printf 'OVIS_%s\\n' '${suffix}'`);
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>(".composer-text:not([disabled])")?.value === "");
    const deadline = Date.now() + 10_000;
    for (;;) {
      const result = await herdrRpc<{ read: { text: string } }>("pane.read", { pane_id: pane, source: "visible", format: "text" });
      if (result.read.text.includes(`OVIS_${suffix}`)) break;
      assert(Date.now() < deadline, "sent command executes in the real isolated terminal");
      await Bun.sleep(40);
    }
    console.log("PASS: capsule alignment, multiline growth, real browser→WebSocket→terminal send at 320/390/1440px.");
  }
  quotaMode="weekly";
  await page.reload();
  await page.waitForFunction(()=>document.querySelector(".composer-quotas")?.textContent === "W 30%");
  quotaMode="failed";
  await Promise.all([page.waitForResponse(response=>new URL(response.url()).pathname === "/api/usage"),page.reload()]);
  await page.getByText(answer,{exact:true}).waitFor();
  assert.equal(await page.locator(".composer-quotas").count(),0,"failed usage never claims a fresh percentage");
  console.log("PASS: 5H/W quotas only; scoped/daily windows excluded, weekly-only preserved, failed data hidden.");
  assert.deepEqual(errors, []);
  console.log("PASS: speaker absent; both pane directions and wraparound work at 390px and 1440px.");
} finally {
  await browser?.close();
  await server?.stop();
  for (const extra of extraWorkspaces) await workspaceClose(extra);
  if (workspace) await workspaceClose(workspace);
  rmSync(root, { recursive: true, force: true });
}
