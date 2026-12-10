import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { SettingsProvider } from "../lib/settings.ts";
import { Markdown } from "./Markdown.tsx";

describe("Markdown code blocks and inline code chips", () => {
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  let renderer: ReactTestRenderer | null = null;

  beforeEach(() => {
    for (const key of ["window", "document", "navigator", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]) {
      descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    }
    const events = new EventTarget();
    const media = { matches: false, addEventListener() {}, removeEventListener() {} };
    Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { languages: ["en-US"] } });
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        matchMedia: () => media,
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        getSelection: () => null,
      },
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } },
        querySelector: () => null,
      },
    });
    Object.defineProperty(globalThis, "getComputedStyle", {
      configurable: true,
      value: () => ({ getPropertyValue: () => "" }),
    });
  });

  afterEach(() => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
      renderer = null;
    }
    for (const [key, desc] of descriptors) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    descriptors.clear();
  });

  function renderMarkdown(source: string): ReactTestRenderer {
    let mounted: ReactTestRenderer;
    act(() => {
      mounted = create(createElement(SettingsProvider, { children: createElement(Markdown, { children: source }) }));
    });
    return mounted!;
  }

  it("renders a language badge, line count, line numbers, and working wrap toggle for code fences", () => {
    const source = "```ts\nexport const a = 1;\nexport const b = 2;\n```";
    renderer = renderMarkdown(source);
    const codeWrap = renderer.root.findByProps({ className: "markdown-code" });
    const badge = codeWrap.findByProps({ className: "markdown-code-badge" });
    expect(badge.children.join("")).toBe("TS");
    const lang = codeWrap.findByProps({ className: "markdown-code-lang" });
    expect(lang.children.join("")).toBe("TypeScript");
    const linesMeta = codeWrap.findByProps({ className: "markdown-code-lines" });
    expect(linesMeta.children.join("")).toContain("2 lines");

    const preBefore = codeWrap.findByType("pre");
    expect(preBefore.props["data-line-numbers"]).toBe("");
    expect(preBefore.props["data-wrap"]).toBeUndefined();

    const wrapBtn = codeWrap.findByProps({ className: "icon-button markdown-code-wrap" });
    expect(wrapBtn.props["aria-pressed"]).toBe(false);
    act(() => {
      wrapBtn.props.onClick();
    });
    const preAfter = codeWrap.findByType("pre");
    expect(preAfter.props["data-wrap"]).toBe("");
    expect(wrapBtn.props["aria-pressed"]).toBe(true);
  });

  it("styles shell fences as terminal blocks without line-number gutters or language badges", () => {
    const source = "```bash\npnpm test\necho done\n```";
    renderer = renderMarkdown(source);
    const termBlock = renderer.root.findByProps({ className: "markdown-code is-terminal" });
    expect(termBlock.findAllByProps({ className: "markdown-code-badge" })).toHaveLength(0);
    const pre = termBlock.findByType("pre");
    expect(pre.props["data-line-numbers"]).toBeUndefined();
  });

  it("renders interactive click-to-copy inline code chips", () => {
    renderer = renderMarkdown("Run `bun test` to verify.");
    const chip = renderer.root.findByProps({ className: "markdown-inline-code" });
    expect(chip.children.join("")).toBe("bun test");
  });
});
