import { describe, expect, it } from "bun:test";
import type { FileInfo } from "../../shared/protocol.ts";

import { MAX_INLINE_IMAGE_BYTES, markdownImagePath, markdownImagePreview } from "./markdownImages.ts";

describe("markdownImagePath", () => {
  it("reads a relative path from the markdown file's folder", () => {
    expect(markdownImagePath("img/a.png", "/tmp/doc/README.md")).toBe("/tmp/doc/img/a.png");
    expect(markdownImagePath("./a.png?raw=1#x", "/tmp/doc/README.md")).toBe("/tmp/doc/a.png");
    expect(markdownImagePath("../a%20b.png", "/tmp/doc/README.md")).toBe("/tmp/a b.png");
  });
  it("keeps an absolute path and a file URI", () => {
    expect(markdownImagePath("/var/x.png", "/tmp/doc/README.md")).toBe("/var/x.png");
    expect(markdownImagePath("file:///var/x.png", "/tmp/doc/README.md")).toBe("/var/x.png");
    // decoded once: the `%` that `%25` stands for is not read as an escape again
    expect(markdownImagePath("file:///tmp/100%25.png", "/tmp/a.md")).toBe("/tmp/100%.png");
  });
  it("refuses what the page cannot load or place", () => {
    expect(markdownImagePath("https://x.dev/a.png", "/tmp/a.md")).toBeNull();
    expect(markdownImagePath("data:image/png;base64,AA", "/tmp/a.md")).toBeNull();
    expect(markdownImagePath("a.png", "a.md")).toBeNull();
    expect(markdownImagePath("~/a.png", "/tmp/a.md")).toBeNull();
  });
});

describe("embedded raster previews", () => {
  const data = (mime: string, bytes: string): string => `data:${mime};base64,${btoa(bytes)}`;
  const fixtures = [
    data("image/png", "\x89PNG\r\n\x1a\n\0\0\0\0"),
    data("image/jpeg", "\xff\xd8\xff\xe0\0\x10JFIF\0"),
    data("image/webp", "RIFF\0\0\0\0WEBPVP8 "),
    data("image/gif", "GIF89a\x01\0\x01\0"),
  ];
  const noStat = async (): Promise<FileInfo> => { throw new Error("Data images must not use the file endpoint"); };
  const noUrl = (): string => { throw new Error("Data images must not request a file URL"); };

  it("previews only allowed raster signatures without a file request", async () => {
    for (const url of fixtures) {
      expect(await markdownImagePreview(url, "/tmp/a.md", noStat, noUrl)).toEqual({ kind: "inline", url });
    }
  });

  it("rejects unsafe types, mislabeled content, invalid base64 and other protocols", async () => {
    const rejected = [
      data("image/svg+xml", "<svg/>"), data("text/html", "<script/>"),
      data("image/png", "<svg/>"), data("image/jpeg", "<html/>"),
      "data:image/png,anything", "data:image/png;base64,", "data:image/png;base64,AA=",
      "data:image/png;base64,AAAA$===", `${fixtures[0]}\nAAAA`,
      "data:image/png;base64,iVBORw0KGgo=AA==", "data:image/png;base64,iVBORw0KGgp=",
      "javascript:alert(1)", "blob:example", "https://example.com/a.png", "ftp://example.com/a.png",
    ];
    for (const url of rejected) expect(await markdownImagePreview(url, "/tmp/a.md", noStat, noUrl)).toBeNull();
  });

  it("rejects an oversized decoded raster before giving it to the browser", async () => {
    const encoded = btoa("\x89PNG\r\n\x1a\n" + "\0".repeat(MAX_INLINE_IMAGE_BYTES - 7));
    expect(await markdownImagePreview(`data:image/png;base64,${encoded}`, "/tmp/a.md", noStat, noUrl)).toBeNull();
    expect(await markdownImagePreview(`data:image/png;base64,${encoded}AAAA`, "/tmp/a.md", noStat, noUrl)).toBeNull();
  });
});

it("stats markdown images before loading them and offers oversized ones as downloads", async () => {
  let size = MAX_INLINE_IMAGE_BYTES;
  const statPaths: string[] = [];
  const urls: Array<{ path: string; download: boolean }> = [];
  const fetchInfo = async (path: string): Promise<FileInfo> => {
    statPaths.push(path);
    return { path, name: "a.png", size, modified: "2026-10-11T00:00:00Z", mime: "image/png", kind: "image" };
  };
  const fileUrl = (path: string, download: boolean): string => {
    urls.push({ path, download });
    return download ? "download-url" : "inline-url";
  };

  expect(await markdownImagePreview("img/a.png", "/tmp/doc/README.md", fetchInfo, fileUrl)).toEqual({ kind: "inline", url: "inline-url" });
  size++;
  expect(await markdownImagePreview("img/a.png", "/tmp/doc/README.md", fetchInfo, fileUrl)).toEqual({
    kind: "too-large", size, downloadUrl: "download-url",
  });
  expect(statPaths).toEqual(["/tmp/doc/img/a.png", "/tmp/doc/img/a.png"]);
  expect(urls).toEqual([
    { path: "/tmp/doc/img/a.png", download: false },
    { path: "/tmp/doc/img/a.png", download: true },
  ]);
  expect(await markdownImagePreview("https://example.com/a.png", "/tmp/doc/README.md", fetchInfo, fileUrl)).toBeNull();
  expect(statPaths).toHaveLength(2);
});
