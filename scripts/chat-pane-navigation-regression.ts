/** bun run build; HERDR_TEST_SESSION=ovis-pane-buttons bun scripts/chat-pane-navigation-regression.ts
 * CHECK_DISSOLVE=1 with CHECK_MOTION captures and verifies the native old/new page blend.
 * CHECK_MOTION=1 checks pane animation and persistent hover hiding; run with CAPSULE_TOUCH=1 too.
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
  if (process.env.CHECK_MOTION === "1") {
    await herdrRpc("tab.create", { workspace_id: workspace, label: "Motion tab", focus: false });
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
    if (!localStorage.getItem("ovis:settings")) localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", defaultView: "chat" }));
    localStorage.setItem(`ovis:view:${pane}`, "chat");
  }, { pane });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const answer = "Earlier saved answer.", timestamp = "2026-11-05T10:00:00Z";
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.pathname.includes("/pane/conversation")) {
      return route.fulfill({ json: { pane_id: url.searchParams.get("pane_id") ?? pane, source: "claude-transcript", history_id: "voice-fixture", turns: [
        { role: "assistant", ts: timestamp, end_ts: timestamp, parts: [
          { kind: "thinking", text: "Private work stays silent." },
          { kind: "text", text: process.env.CHECK_DISSOLVE === "1" && url.searchParams.get("pane_id") !== pane ? `Another page: ${url.searchParams.get("pane_id")}` : answer, phase: "final_answer" },
        ] },
      ], truncated: false } });
    }
    const file = join(dist, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    if (url.origin === origin && !/^\/(api|ws)(\/|$)/.test(url.pathname) && existsSync(file)) {
      const types: Record<string, string> = { ".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
      return route.fulfill({ body: readFileSync(file), contentType: types[extname(file)] || "application/octet-stream" });
    }
    return route.continue();
  });
  await page.goto(`${origin}/?pane=${encodeURIComponent(pane)}`);
  await page.getByText(answer, { exact: true }).waitFor();
  if (process.env.CHECK_MOTION === "1") {
    await page.setViewportSize({ width: 1440, height: 900 });
    const surface = page.locator(".pane-frame.is-current .composer-surface");
    const input = page.locator(".pane-frame.is-current .composer-text");
    const toggle = page.getByRole("button", { name: "Auto-hide chat bar", exact: true });
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");
    await page.mouse.move(5, 5);
    const touch = process.env.CAPSULE_TOUCH === "1";
    const opacity = async (expected: string) => {
      await page.waitForFunction(({ expected, touch }) => {
        const el = document.querySelector(".pane-frame.is-current .composer-surface");
        const strip = document.querySelector(".pane-frame.is-current .composer-strip");
        return el && getComputedStyle(el).opacity === expected && (touch ? strip === null : strip !== null && getComputedStyle(strip).opacity === expected);
      }, { expected, touch }, { timeout: 5000 });
    };
    await opacity(touch ? "1" : "0");
    if (evidence) await page.screenshot({ path: join(evidence, "auto-hide-away.png") });
    await surface.hover();
    await opacity("1");
    if (evidence) await page.screenshot({ path: join(evidence, "auto-hide-hover.png") });
    // Composer intentionally omits the folder strip on coarse-pointer devices.
    if (!touch) await page.locator(".pane-frame.is-current .composer-strip").hover();
    await opacity("1");
    await input.focus();
    await page.mouse.move(5, 5);
    await opacity("1");
    await input.fill("Draft must stay visible");
    await toggle.focus();
    await opacity("1");
    await input.fill("");
    await toggle.focus();
    await opacity(touch ? "1" : "0");
    await page.reload();
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-pressed"), "true", "preference survives reload");
    await opacity(touch ? "1" : "0");
    // Observe native animations without replacing animation or selection code.
    await page.evaluate(() => {
      const native = Element.prototype.animate;
      const events: string[] = [];
      const dissolves: Array<{ layers: Array<{ pseudo: string; duration: number; frames: PropertyIndexedKeyframes | Keyframe[] }> }> = [];
      Object.assign(window, { paneAnimationEvents: events, paneDissolves: dissolves });
      const start = document.startViewTransition.bind(document);
      document.startViewTransition = (...args: Parameters<Document["startViewTransition"]>) => {
        const transition = start(...args);
        events.push("started");
        void transition.ready.then(async () => {
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
          const animations = document.documentElement.getAnimations({ subtree: true }).filter(animation => String(Reflect.get(animation.effect ?? {}, "pseudoElement")).includes("ovis-chat-page"));
          dissolves.push({ layers: animations.map(animation => ({
            pseudo: String(Reflect.get(animation.effect ?? {}, "pseudoElement")),
            duration: Number(animation.effect?.getTiming().duration),
            frames: animation.effect instanceof KeyframeEffect ? animation.effect.getKeyframes() : [],
          })) });
          if (Reflect.get(window, "pauseNextDissolve")) {
            Reflect.set(window, "pauseNextDissolve", false);
            for (const animation of animations) { animation.pause(); animation.currentTime = Number(animation.effect?.getTiming().duration) / 2; }
          }
        }, () => events.push("canceled"));
        void transition.finished.then(() => events.push("finished"));
        return transition;
      };
      Element.prototype.animate = function (...args: Parameters<Element["animate"]>) {
        const animation = native.apply(this, args);
        if (this.classList.contains("pane-slot") || this.classList.contains("pane-frame")) {
          events.push("started");
          void animation.finished.then(() => events.push("finished"), () => events.push("canceled"));
        }
        return animation;
      };
    });
    await surface.hover();
    if (process.env.CHECK_DISSOLVE === "1") await page.evaluate(() => Reflect.set(window, "pauseNextDissolve", true));
    await page.getByRole("button", { name: "Next pane", exact: true }).click();
    if (process.env.CHECK_DISSOLVE === "1") {
      await page.waitForFunction(() => Reflect.get(window, "paneDissolves").length > 0);
      const layers = await page.evaluate(() => Reflect.get(window, "paneDissolves")[0].layers as Array<{ pseudo: string; duration: number; frames: Keyframe[] }>);
      for (const kind of ["old", "new"]) {
        const layer = layers.find(item => item.pseudo === `::view-transition-${kind}(ovis-chat-page)` && item.frames.some(frame => "opacity" in frame));
        assert(layer, `${kind} page has its own opacity animation: ${JSON.stringify(layers)}`);
        assert.equal(layer.duration, 360);
        assert.deepEqual(layer.frames.map(frame => Number(frame.opacity)), kind === "old" ? [1, 0] : [0, 1]);
        assert(layer.frames.every(frame => !("transform" in frame)), "dissolve has no sliding movement");
      }
      if (evidence) await page.screenshot({ path: join(evidence, "dissolve-midpoint.png"), animations: "allow" });
      await page.evaluate(() => { for (const animation of document.getAnimations()) if (String(Reflect.get(animation.effect ?? {}, "pseudoElement")).includes("ovis-chat-page")) animation.play(); });
    }
    await page.waitForFunction(() => Reflect.get(window, "paneAnimationEvents").includes("finished"));
    const expectTransition = async (action: () => Promise<unknown>) => {
      const before = await page.evaluate(() => Reflect.get(window, "paneAnimationEvents").filter((event: string) => event === "finished").length);
      await action();
      await page.waitForFunction(before => Reflect.get(window, "paneAnimationEvents").filter((event: string) => event === "finished").length > before, before, { timeout: 5000 });
    };
    await expectTransition(() => page.getByRole("button", { name: "Terminal", exact: true }).click());
    await expectTransition(() => page.getByRole("button", { name: "Chat", exact: true }).click());
    await expectTransition(() => page.locator(".workspace-select").filter({ hasText: "ovis-nav-0" }).click());
    await expectTransition(() => page.locator(".workspace-select").filter({ hasText: "ovis-test-voice" }).click());
    await expectTransition(() => page.locator('.tab-strip [role="tab"][aria-selected="false"]').first().click());
    await expectTransition(() => page.locator('.tab-strip [role="tab"][aria-selected="false"]').first().click());
    // Rapid changes must cancel old animation and leave only the final pane interactive.
    const canceledBefore = await page.evaluate(() => Reflect.get(window, "paneAnimationEvents").filter((event: string) => event === "canceled").length);
    await page.evaluate(async () => {
      for (const label of ["Tab 1", "Motion tab", "Tab 1"]) {
        const tab = Array.from(document.querySelectorAll<HTMLElement>('.tab-strip [role="tab"]')).find(el => el.textContent?.includes(label));
        if (!tab) throw new Error(`Missing tab: ${label}`);
        tab.click();
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      }
    });
    assert(await page.evaluate(() => Reflect.get(window, "paneAnimationEvents").filter((event: string) => event === "canceled").length) > canceledBefore, "rapid switching cancels obsolete animations");
    await page.waitForFunction(() => document.querySelectorAll(".pane-frame.is-current:not(.is-hidden)").length === 1 && document.getAnimations().every(a => !(a.effect instanceof KeyframeEffect) || !(a.effect.target instanceof Element) || !a.effect.target.classList.contains("pane-slot")));
    // Restore the next-pane position for the original reduced-motion and send checks.
    await surface.hover();
    await expectTransition(() => page.getByRole("button", { name: "Next pane", exact: true }).click());
    await page.emulateMedia({ reducedMotion: "reduce" });
    const count = await page.evaluate(() => Reflect.get(window, "paneAnimationEvents").length);
    await page.locator(".pane-frame.is-current .composer-surface").hover();
    await page.getByRole("button", { name: "Previous pane", exact: true }).click();
    assert.equal(await page.evaluate(() => Reflect.get(window, "paneAnimationEvents").length), count, "reduced motion skips pane animation");
    assert.equal(await surface.evaluate(el => getComputedStyle(el).transitionDuration), "0s");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-pressed"), "false");
    await page.mouse.move(5, 5);
    await opacity("1");
    console.log("PASS: pane/workspace/tab/lens transitions, rapid-switch cancellation, reduced motion, hover reveal, focus/draft protection, persistence, touch fallback.");
  }
  let navigationCycle: string[] = [];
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
    navigationCycle = selected;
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
  if (process.env.CHECK_DISSOLVE === "1") {
    await page.waitForFunction(() => !document.documentElement.hasAttribute("data-pane-dissolve"));
    const original = page.url();
    const runClicks = async (selector: string) => {
      await page.evaluate(selector => {
        const button = document.querySelector<HTMLButtonElement>(`.pane-frame.is-current ${selector}`);
        if (!button) throw new Error("Missing arrow");
        for (let i = 0; i < 3; i++) button.click();
      }, selector);
      await page.waitForFunction(original => location.href !== original, page.url());
      await page.waitForFunction(() => !document.documentElement.hasAttribute("data-pane-dissolve"));
    };
    await runClicks(".pane-next-button");
    assert.equal(page.url(), navigationCycle[2], "three next clicks advance exactly three panes");
    await runClicks(".pane-previous-button");
    assert.equal(page.url(), original, "three previous clicks reverse all queued next clicks");
    console.log("PASS: old/new 360ms opacity-only dissolve layers, midpoint screenshot, both arrows and queued rapid clicks.");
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
  assert.deepEqual(errors, []);
  console.log("PASS: speaker absent; both pane directions and wraparound work at 390px and 1440px.");
} finally {
  await browser?.close();
  await server?.stop();
  for (const extra of extraWorkspaces) await workspaceClose(extra);
  if (workspace) await workspaceClose(workspace);
  rmSync(root, { recursive: true, force: true });
}
