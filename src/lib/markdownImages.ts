import type { FileInfo } from "../../shared/protocol.ts";
import { fileUriPath } from "./terminalFileLinks.ts";

/** Bigger images are offered as a download: a phone decodes an image whole. */
export const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;

export type MarkdownImagePreview = { kind: "inline"; url: string } | { kind: "too-large"; size: number; downloadUrl: string };

// 2026-11-17: UI shortlists embed raster previews; validate encoding and signatures
// before bypassing the file endpoint. SVG and arbitrary data documents stay blocked.
function rasterDataImage(src: string): string | null {
  const value = src.trim();
  const prefix = /^data:image\/(png|jpeg|webp|gif);base64,/i.exec(value);
  if (prefix === null) return null;
  const encoded = value.slice(prefix[0].length);
  if (encoded.length === 0 || encoded.length > Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) * 4
    || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  if (encoded.length / 4 * 3 - padding > MAX_INLINE_IMAGE_BYTES) return null;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  if (padding > 0 && (alphabet.indexOf(encoded[encoded.length - padding - 1]!) & (padding === 2 ? 15 : 3)) !== 0) return null;
  const header = atob(encoded.slice(0, 24));
  const mime = prefix[1]!.toLowerCase();
  const matches = mime === "png" ? header.startsWith("\x89PNG\r\n\x1a\n")
    : mime === "jpeg" ? header.startsWith("\xff\xd8\xff")
    : mime === "gif" ? /^GIF8[79]a/.test(header)
    : header.startsWith("RIFF") && header.slice(8, 12) === "WEBP";
  return matches ? value : null;
}

/**
 * Where an image of a markdown file lives, as a path the file endpoint reads: a `file://` URI or
 * an absolute path as written, a relative one from the folder of the markdown file. Null for what
 * the page cannot load (an http address: the CSP allows own-origin images only) or cannot place
 * (`~`, a Windows drive).
 */
export function markdownImagePath(src: string, markdownPath: string): string | null {
  const target = src.trim().replace(/[?#].*$/s, "");
  if (target === "" || /^\/\//.test(target) || (/^[a-z][a-z\d+.-]*:/i.test(target) && !/^file:/i.test(target))) return null;
  let path = fileUriPath(target);
  // a file URI comes decoded; any other path is decoded here, once
  if (path === null) { try { path = decodeURI(target); } catch { return null; } }
  if (/^~|^[A-Za-z]:|\\/.test(path)) return null;
  if (!path.startsWith("/")) {
    const folder = markdownPath.slice(0, markdownPath.lastIndexOf("/") + 1);
    if (!folder.startsWith("/")) return null;
    path = folder + path;
  }
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** Stat a local markdown image before giving the browser a URL to decode. */
export async function markdownImagePreview(
  src: string,
  markdownPath: string,
  fetchInfo: (path: string) => Promise<FileInfo | { candidates: string[] }>,
  fileUrl: (path: string, download: boolean) => string,
): Promise<MarkdownImagePreview | null> {
  if (/^data:/i.test(src.trim())) {
    const url = rasterDataImage(src);
    return url === null ? null : { kind: "inline", url };
  }
  const path = markdownImagePath(src, markdownPath);
  if (path === null) return null;
  try {
    const info = await fetchInfo(path);
    if ("candidates" in info || info.kind !== "image") return null;
    return info.size > MAX_INLINE_IMAGE_BYTES
      ? { kind: "too-large", size: info.size, downloadUrl: fileUrl(info.path, true) }
      : { kind: "inline", url: fileUrl(info.path, false) };
  } catch {
    return null;
  }
}
