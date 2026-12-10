/** bun run build; HERDR_TEST_SESSION=ovis-font-picker bun scripts/chat-font-regression.ts
 * Isolated real browser/settings/chat rendering. UI_EVIDENCE_DIR saves desktop/mobile screenshots.
 */
import "./test-herdr.ts";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { chromePath } from "./chrome-path.ts";
import { createServer } from "../server/index.ts";
import { workspaceCreate, workspaceClose, herdrRpc } from "../server/herdr/client.ts";
import { UsageService } from "../server/usage.ts";

assert.notEqual(process.env.HERDR_TEST_LIVE, "1", "Use the isolated test session for navigation checks.");
const root = mkdtempSync(join(tmpdir(), "ovis-chat-font-"));
const dist = resolve(process.env.VOICE_TEST_DIST || "dist");
const evidence = process.env.UI_EVIDENCE_DIR;
if (evidence) mkdirSync(evidence, { recursive: true });
let server: ReturnType<typeof createServer> | undefined;
let browser: Browser | undefined;
let workspace: string | undefined;
try {
  const made = await workspaceCreate({ cwd: root, label: "ovis-test-voice" });
  workspace = made.workspace.workspace_id;
  const pane = made.root_pane.pane_id;
  await herdrRpc("pane.report_agent", { pane_id: pane, source: "manual", agent: "claude", state: "idle" });
  server = createServer({ port: 0, hostname: "127.0.0.1", token: "", stateDir: join(root, "state"), usage: new UsageService(undefined, []) });
  const origin = `http://127.0.0.1:${server.port}`;
  browser = await chromium.launch({ executablePath: chromePath(), headless: true,
    args: ["--no-sandbox", "--disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets"] });
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 1440, height: 1000 }, hasTouch: process.env.CAPSULE_TOUCH === "1" });
  // Intercepted fixture documents otherwise lose local WebSocket access in Chrome's LNA checks.
  try { await context.grantPermissions(["local-network-access"]); } catch { /* older Chrome */ }
  await context.addInitScript(({ pane }) => {
    if (!localStorage.getItem("ovis:settings")) localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", defaultView: "chat", chatFontFamily: '"Saved Custom Font", serif' }));
    localStorage.setItem(`ovis:view:${pane}`, "chat");
  }, { pane });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const answer = "Earlier saved answer.", timestamp = "2026-11-05T10:00:00Z";
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.pathname.includes("/pane/conversation")) {
      return route.fulfill({ json: { pane_id: url.searchParams.get("pane_id") ?? pane, source: "claude-transcript", history_id: "font-fixture", turns: [
        { role: "assistant", ts: timestamp, end_ts: timestamp, parts: [
          { kind: "thinking", text: "Private work stays silent." },
          { kind: "text", text: answer, phase: "final_answer" },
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
  const settingsUrl = `${origin}/?pane=${encodeURIComponent(pane)}&settings=chat`;
  await page.goto(settingsUrl);
  const picker = page.getByRole("combobox", { name: "Chat font", exact: true });
  await picker.waitFor();
  assert.equal(await picker.inputValue(), '"Saved Custom Font", serif', "legacy custom value is preserved");
  assert.match(await picker.locator("option:checked").innerText(), /Custom:/);
  const cdp = await context.newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const fontsAt = async (selector: string): Promise<string[]> => {
    await page.locator(selector).first().waitFor();
    // Chromium reports painted fonts only after the scrolled settings sample enters the viewport.
    await page.locator(selector).first().scrollIntoViewIfNeeded();
    await page.locator(selector).first().evaluate(el => el.getBoundingClientRect());
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const { root: doc } = await cdp.send("DOM.getDocument");
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: doc.nodeId, selector });
    const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
    assert.ok(fonts.length > 0, `inspect real painted glyphs: ${selector}`);
    return fonts.map(font => font.familyName);
  };
  const observed: string[][] = [];
  for (const choice of ["Pretendard", "Serif", "JetBrains Mono", "OpenAI Sans", "System font (SF Pro on Mac)", "Default"]) {
    await picker.selectOption({ label: choice });
    const saved = await picker.inputValue();
    const preview = await fontsAt(".settings-font-preview");
    if (choice === "Pretendard") assert.ok(preview.includes("Pretendard Variable"));
    if (choice === "JetBrains Mono") assert.ok(preview.some(font => font.includes("JetBrains")));
    if (choice === "OpenAI Sans") {
      assert.deepEqual(preview, ["OpenAI Sans"]);
      const weights = await page.evaluate(async () => {
        for (const weight of [400, 500, 600]) await document.fonts.load(`${weight} 16px "OpenAI Sans"`, "Hello");
        return [...document.fonts].filter(font => font.family.replaceAll('"', "") === "OpenAI Sans" && font.status === "loaded").map(font => font.weight).sort();
      });
      assert.deepEqual(weights, ["400", "500", "600"], "all three bundled faces load");
    }
    if (evidence && choice === "OpenAI Sans") {
      await picker.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(evidence, "font-dropdown-desktop.png") });
    }
    await page.getByRole("button", { name: "Close settings", exact: true }).click();
    await page.getByText(answer, { exact: true }).waitFor();
    await page.getByText(answer, { exact: true }).evaluate(el => el.setAttribute("data-chat-font-probe", "true"));
    const chat = await fontsAt("[data-chat-font-probe]");
    assert.deepEqual(chat, preview, "chat renders the selected preview font immediately");
    observed.push(chat);
    console.log(choice, JSON.stringify(chat));
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("ovis:settings") ?? "{}").chatFontFamily);
    assert.equal(stored, saved);
    await page.goto(settingsUrl);
    await picker.waitFor();
    assert.equal(await picker.inputValue(), saved, "selection survives navigation/reload");
  }
  assert.notDeepEqual(observed[0], observed[1], "serif changes actual rendering");
  assert.notDeepEqual(observed[0], observed[2], "monospace changes actual rendering");
  await picker.focus();
  await picker.press("ArrowDown");
  await picker.press("Enter");
  assert.equal(await picker.inputValue(), "-apple-system, BlinkMacSystemFont, sans-serif", "keyboard selection works");
  // Restore the settings deep link: browser-native Enter can leave the dialog closed.
  await page.goto(settingsUrl);
  await picker.waitFor();
  assert.equal(await picker.inputValue(), "-apple-system, BlinkMacSystemFont, sans-serif");
  await page.setViewportSize({ width: 390, height: 844 });
  await picker.selectOption({ label: "OpenAI Sans" });
  assert.deepEqual(await fontsAt(".settings-font-preview"), ["OpenAI Sans"]);
  await picker.scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "mobile page fits");
  const box = await picker.boundingBox();
  assert.ok(box && box.x >= 0 && box.x + box.width <= 390);
  if (evidence) await page.screenshot({ path: join(evidence, "font-dropdown-mobile.png") });
  assert.deepEqual(errors, []);
  console.log("PASS: saved custom font, native dropdown, real rendered fonts, immediate chat application, keyboard, reload, mobile.");
} finally {
  await browser?.close();
  await server?.stop();
  if (workspace) await workspaceClose(workspace);
  rmSync(root, { recursive: true, force: true });
}
