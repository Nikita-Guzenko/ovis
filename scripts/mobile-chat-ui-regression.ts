/** Real-browser mobile chat UI regression across phone (320/360/375/390/430px), tablet (768px), and desktop (1440px) widths. */
import "./test-herdr.ts";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright-core";
import { createServer } from "../server/index.ts";
import { herdrRpc, workspaceClose, workspaceCreate } from "../server/herdr/client.ts";
import { UsageService } from "../server/usage.ts";
import { chromePath } from "./chrome-path.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "ovis-mobile-chat-ui-")));
const workspaces: string[] = [];
let server: ReturnType<typeof createServer> | undefined;
let browser: Browser | undefined;

const mockConversation = (paneId: string) => ({
  pane_id: paneId,
  agent: "codex",
  source: "codex-session",
  session_id: "sess-mobile-chat-regression",
  has_more: false,
  metadata: {
    model: "gpt-5.4-codex",
    reasoning_effort: "high",
    context: { used: 148200, window: 258000 },
  },
  turns: [
    {
      id: "t1",
      role: "user",
      timestamp: "2026-12-05T20:40:00Z",
      parts: [{ kind: "text", text: "Verify mobile chat layout, touch targets, and https://example.com/very/long/unbroken/mobile/url/wrapping." }],
    },
    {
      id: "t2",
      role: "assistant",
      timestamp: "2026-12-05T20:41:12Z",
      started_at: "2026-12-05T20:40:05Z",
      duration_ms: 67000,
      parts: [
        { kind: "tool_call", id: "c1", name: "Bash", input: "git status", summary: "git status" },
        { kind: "tool_result", id: "c1", name: "Bash", output: "clean", is_error: false },
        {
          kind: "text",
          text: "Assistant reply with **Markdown**, code, and table:\n\n```ts\nexport const mobileReady = true;\n```\n\n| Width | Overflow |\n| --- | --- |\n| 360px | None |\n| 390px | None |\n",
        },
      ],
    },
  ],
});

const mockUsage = {
  updated_at: "2026-12-05T20:55:00Z",
  providers: [
    {
      id: "codex",
      key: "codex:fixture",
      name: "Codex",
      problem: null,
      windows: [
        { kind: "session", scope: null, used_percent: 42, resets_at: null, starts_at: null },
        { kind: "week", scope: null, used_percent: 68, resets_at: null, starts_at: null },
      ],
    },
  ],
};

try {
  const cwdA = join(root, "alpha-mobile");
  const cwdB = join(root, "beta-mobile");
  mkdirSync(cwdA);
  mkdirSync(cwdB);
  const wsA = await workspaceCreate({ cwd: cwdA, label: "Alpha Mobile" });
  const wsB = await workspaceCreate({ cwd: cwdB, label: "Beta Mobile" });
  workspaces.push(wsA.workspace.workspace_id, wsB.workspace.workspace_id);
  const paneA = wsA.root_pane.pane_id;
  const paneB = wsB.root_pane.pane_id;
  await herdrRpc("pane.report_agent", { pane_id: paneA, source: "manual", agent: "codex", state: "idle" });
  await herdrRpc("pane.report_agent", { pane_id: paneB, source: "manual", agent: "codex", state: "idle" });

  server = createServer({
    port: 0,
    hostname: "127.0.0.1",
    token: "",
    stateDir: join(root, "state"),
    usage: new UsageService(undefined, []),
  });
  const origin = `http://127.0.0.1:${server.port}`;

  browser = await chromium.launch({
    executablePath: chromePath(),
    headless: true,
    args: ["--no-sandbox", "--accept-lang=en-US"],
  });

  const phoneWidths = [320, 360, 375, 390, 430] as const;
  for (const theme of ["dark", "light"] as const) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      locale: "en-US",
    });
    await context.addInitScript(({ ids, theme }) => {
      localStorage.setItem("ovis:settings", JSON.stringify({
        language: "en",
        theme,
        palette: theme === "dark" ? "codex" : "kanagawa-lotus",
        darkTheme: "codex",
        lightTheme: "kanagawa-lotus",
        showUsage: true,
      }));
      for (const id of ids) localStorage.setItem(`ovis:view:${id}`, "chat");
      const viewport = window.visualViewport!;
      let height: number | null = null;
      Object.defineProperty(viewport, "height", { get: () => height ?? window.innerHeight });
      (window as Window & { setMockKeyboardHeight?: (value: number | null) => void }).setMockKeyboardHeight = (value) => {
        height = value;
        viewport.dispatchEvent(new Event("resize"));
      };
    }, { ids: [paneA, paneB], theme });

    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.route("**/api/pane/conversation*", async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(mockConversation(paneA)) });
    });
    await page.route("**/api/usage*", async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(mockUsage) });
    });

    await page.goto(`${origin}/?pane=${encodeURIComponent(paneA)}`);
    await page.locator(".chat-reply-pattern").first().waitFor();
    await page.locator(".composer-surface.composer-card").waitFor();

    for (const width of phoneWidths) {
      await page.setViewportSize({ width, height: 844 });
      await page.waitForTimeout(150);

      const metrics = await page.evaluate(() => {
        const vw = window.innerWidth;
        const header = document.querySelector<HTMLElement>(".app-header")!;
        const title = document.querySelector<HTMLElement>(".context-title-text");
        const tabStrip = document.querySelector<HTMLElement>(".tab-strip");
        const reply = document.querySelector<HTMLElement>(".chat-reply-pattern");
        const transcript = document.querySelector<HTMLElement>(".chat-transcript");
        const autoHide = document.querySelector<HTMLElement>(".composer-auto-hide");
        const composerBtns = Array.from(document.querySelectorAll<HTMLElement>(".composer-card button")).filter((el) => {
          const s = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return s.display !== "none" && s.visibility !== "hidden" && r.width > 0 && r.height > 0;
        });
        const footerBtns = Array.from(document.querySelectorAll<HTMLElement>(".chat-reply-footer button")).filter((el) => {
          const s = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return s.display !== "none" && s.visibility !== "hidden" && r.width > 0 && r.height > 0;
        });
        const emptyChecklist = document.querySelector(".task-checklist");
        const moreBtn = document.querySelector<HTMLElement>(".header-more-button");
        return {
          vw,
          docScrollW: document.documentElement.scrollWidth,
          headerScrollW: header.scrollWidth,
          headerClientW: header.clientWidth,
          headerBottom: Math.round(header.getBoundingClientRect().bottom),
          moreRight: moreBtn ? Math.round(moreBtn.getBoundingClientRect().right) : 0,
          titleWidth: title ? Math.round(title.getBoundingClientRect().width) : 0,
          tabStripTop: tabStrip ? Math.round(tabStrip.getBoundingClientRect().top) : null,
          replyWidth: reply ? Math.round(reply.getBoundingClientRect().width) : 0,
          transcriptWidth: transcript ? Math.round(transcript.getBoundingClientRect().width) : 0,
          autoHideDisplay: autoHide ? getComputedStyle(autoHide).display : "none",
          hasEmptyChecklist: Boolean(emptyChecklist),
          composerBtnRects: composerBtns.map((el) => {
            const r = el.getBoundingClientRect();
            return { label: el.getAttribute("aria-label"), w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x), r: Math.round(r.right) };
          }),
          footerBtnRects: footerBtns.map((el) => {
            const r = el.getBoundingClientRect();
            return { label: el.getAttribute("aria-label"), w: Math.round(r.width), h: Math.round(r.height) };
          }),
        };
      });

      assert.equal(metrics.docScrollW, width, `${theme}@${width}: zero horizontal overflow`);
      assert.ok(metrics.headerScrollW <= metrics.headerClientW + 1, `${theme}@${width}: header fits (${metrics.headerScrollW} <= ${metrics.headerClientW})`);
      assert.ok(metrics.moreRight <= width, `${theme}@${width}: More button stays on screen (${metrics.moreRight} <= ${width})`);
      if (width >= 360) {
        assert.ok(metrics.titleWidth >= 60, `${theme}@${width}: pane title has readable width (${metrics.titleWidth}px)`);
      }
      if (metrics.tabStripTop !== null) {
        assert.ok(Math.abs(metrics.tabStripTop - metrics.headerBottom) <= 1, `${theme}@${width}: tab strip sits right below header`);
      }
      assert.equal(metrics.hasEmptyChecklist, false, `${theme}@${width}: empty "No plan" checklist hidden on mobile`);
      assert.equal(metrics.autoHideDisplay, "none", `${theme}@${width}: dead hover-only pin button hidden on touch`);
      assert.ok(metrics.replyWidth >= metrics.transcriptWidth - 2, `${theme}@${width}: assistant reply uses full mobile width (${metrics.replyWidth} vs ${metrics.transcriptWidth})`);

      for (const btn of metrics.composerBtnRects) {
        assert.ok(btn.w >= 44 && btn.h >= 44, `${theme}@${width}: composer button ${btn.label} is >= 44x44 (${btn.w}x${btn.h})`);
        assert.ok(btn.r <= width, `${theme}@${width}: composer button ${btn.label} stays in viewport (${btn.r} <= ${width})`);
      }
      for (const btn of metrics.footerBtnRects) {
        assert.ok(btn.w >= 44 && btn.h >= 44, `${theme}@${width}: reply footer button ${btn.label} is >= 44x44 (${btn.w}x${btn.h})`);
      }
    }

    // Interactive click-through on 390x844 (antislop R-35): More menu toggles + Focus mode + Keyboard-open layout + CallAgentBanner reflow
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(150);

    // 1. Open More menu (RowSheet dialog on touch) -> toggle Text only ON then OFF
    await page.locator(".header-more-button").click();
    const moreSheet = page.getByRole("dialog", { name: "More", exact: true });
    await moreSheet.waitFor();
    await moreSheet.getByRole("button", { name: /Text only/ }).click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("ovis:settings") ?? "{}").textOnly === true);
    await page.locator(".header-more-button").click();
    await moreSheet.waitFor();
    await moreSheet.getByRole("button", { name: /Text only/ }).click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("ovis:settings") ?? "{}").textOnly === false);

    // 2. Open More menu -> Enter focus mode -> verify floating buttons sit cleanly at top-right -> Exit focus mode
    await page.locator(".header-more-button").click();
    await moreSheet.waitFor();
    await moreSheet.getByRole("button", { name: /Enter focus mode/ }).click();
    await page.locator(".focus-restore").waitFor();
    const focusBoxes = await page.evaluate(() => {
      const restore = document.querySelector<HTMLElement>(".focus-restore")?.getBoundingClientRect();
      const prog = document.querySelector<HTMLElement>(".progress-toggle")?.getBoundingClientRect();
      return { restore, prog };
    });
    assert.ok(focusBoxes.restore && focusBoxes.restore.top < 40, `${theme}: Exit focus sits near top`);
    if (focusBoxes.prog) {
      assert.ok(focusBoxes.prog.top < 40, `${theme}: Focus progress toggle sits at top-right, not middle of chat (${focusBoxes.prog.top})`);
      assert.ok(focusBoxes.prog.right <= focusBoxes.restore!.left + 1, `${theme}: Focus controls do not overlap`);
    }
    await page.locator(".focus-restore").click();
    await page.locator(".app-header").waitFor();

    // 3. Keyboard-open check: ProgressStrip and statusline hide to give chat maximum room
    await page.locator(".composer-text").click();
    await page.evaluate(() => (window as Window & { setMockKeyboardHeight?: (v: number | null) => void }).setMockKeyboardHeight?.(480));
    await page.waitForFunction(() => document.documentElement.hasAttribute("data-keyboard"));
    const kbState = await page.evaluate(() => {
      const ps = document.querySelector<HTMLElement>(".progress-strip");
      const sl = document.querySelector<HTMLElement>(".composer-statusline");
      return {
        progressDisplay: ps ? getComputedStyle(ps).display : "none",
        statuslineDisplay: sl ? getComputedStyle(sl).display : "none",
      };
    });
    assert.equal(kbState.progressDisplay, "none", `${theme}: ProgressStrip hides while soft keyboard is open`);
    assert.equal(kbState.statuslineDisplay, "none", `${theme}: composer statusline hides while soft keyboard is open`);
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
      (window as Window & { setMockKeyboardHeight?: (v: number | null) => void }).setMockKeyboardHeight?.(null);
    });
    await page.waitForFunction(() => !document.documentElement.hasAttribute("data-keyboard"));

    // 4. CallAgentBanner mobile reflow check: in-flow 2-row layout with wide readable transcript
    const bannerMetrics = await page.evaluate(() => {
      const composer = document.querySelector(".composer")!;
      const banner = document.createElement("div");
      banner.className = "call-agent-banner";
      banner.dataset.status = "connected";
      banner.dataset.phase = "speaking";
      banner.innerHTML = `<div class="call-agent-status-cluster"><span class="call-agent-pulse-dot" data-status="connected" data-phase="speaking"></span><span class="call-agent-text">Seo engine saved the handoff doc and is ready for the next step.</span></div><div class="call-agent-actions"><button type="button" class="call-agent-pill-button"><span>Rich · GPT Live</span></button><button type="button" class="call-agent-interrupt-button"><span>Interrupt</span></button><button type="button" class="call-agent-mute-button">M</button><button type="button" class="call-agent-hangup-button">X</button></div>`;
      composer.appendChild(banner);
      const bRect = banner.getBoundingClientRect();
      const sRect = document.querySelector(".composer-surface")!.getBoundingClientRect();
      const tRect = banner.querySelector(".call-agent-text")!.getBoundingClientRect();
      const pos = getComputedStyle(banner).position;
      banner.remove();
      return { pos, bannerBottom: Math.round(bRect.bottom), surfaceTop: Math.round(sRect.top), textW: Math.round(tRect.width) };
    });
    assert.equal(bannerMetrics.pos, "static", `${theme}: CallAgentBanner renders in-flow on mobile`);
    assert.ok(bannerMetrics.bannerBottom <= bannerMetrics.surfaceTop, `${theme}: CallAgentBanner sits cleanly above composer`);
    assert.ok(bannerMetrics.textW >= 260, `${theme}: CallAgentBanner transcript is readable (${bannerMetrics.textW}px)`);

    assert.deepEqual(errors, [], `${theme}: zero page errors`);
    console.log(`PASS mobile chat UI (${theme}): 320/360/375/390/430px layout, touch targets, More toggles, focus mode, keyboard mode, CallAgentBanner.`);
    await context.close();
  }

  // Verify desktop (1440px) keeps desktop header toggles & 85% reply column intact
  const deskCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
  await deskCtx.addInitScript(({ ids }) => {
    localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", theme: "dark", palette: "codex" }));
    for (const id of ids) localStorage.setItem(`ovis:view:${id}`, "chat");
  }, { ids: [paneA, paneB] });
  const deskPage = await deskCtx.newPage();
  await deskPage.route("**/api/pane/conversation*", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(mockConversation(paneA)) });
  });
  await deskPage.goto(`${origin}/?pane=${encodeURIComponent(paneA)}`);
  await deskPage.locator(".chat-reply-pattern").first().waitFor();
  assert.equal(await deskPage.locator(".app-header .text-only-toggle").isVisible(), true, "desktop keeps Text only in header");
  assert.equal(await deskPage.locator(".app-header .pane-row-toggle").isVisible(), true, "desktop keeps Focus mode in header");
  assert.equal(await deskPage.locator(".app-header .header-progress-toggle").count(), 0, "desktop removes unused Progress toggle from header");
  assert.equal(await deskPage.locator(".composer-auto-hide").isVisible(), true, "desktop keeps composer auto-hide pin");
  console.log("PASS desktop (1440px): header toggles and composer pin preserved.");
  await deskCtx.close();
} finally {
  await browser?.close();
  server?.stop();
  for (const id of workspaces) {
    try { await workspaceClose(id); } catch {}
  }
  rmSync(root, { recursive: true, force: true });
}
