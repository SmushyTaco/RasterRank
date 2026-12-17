/** Static HTML processing with local assets and native picture fallbacks.
 * @packageDocumentation
 */
import { type DefaultTreeAdapterMap, parse } from "parse5";
import { dirname, join, relative, resolve, sep } from "node:path";
import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { managed } from "./management.js";
import { digest } from "./cache.js";
import { excluded, inside, walk } from "./directory.js";
import { rank, saveBytes } from "./core.js";
import { UnsupportedImageError } from "./codecs.js";
import type { ImageFormat, Options } from "./types.js";

/** Options for a static output tree. */
export interface HtmlOptions extends Options {
  /** URL prefix of the deployed directory, for example /docs/. */
  readonly base?: string;
  /** Globs relative to the output root. */
  readonly exclude?: readonly string[];
  /** Generate ordered alternatives, the single winner or all verified formats. */
  readonly output?: "compatible" | "smallest" | "all";
  /** Final img format. Defaults to the source format. */
  readonly baseline?: ImageFormat;
}
/** Minimal public information needed to render a picture element. */
export interface PictureSource {
  /** MIME type used by the browser to test compatibility. */
  readonly mimeType: string;
  /** Local asset URL. */
  readonly src: string;
}
/** Summary of files changed by a static build. */
export interface HtmlReport {
  /** Count of changed HTML documents. */
  readonly documents: number;
  /** Count of rewritten image tags. */
  readonly images: number;
  /** Unique content-addressed assets written. */
  readonly assets: readonly string[];
}
/** Escape a generated HTML attribute.
 * @param text - Unescaped value.
 * @returns Escaped attribute contents.
 */
function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(
    ">",
    "&gt;",
  );
}
/** Assemble already ordered sources and a trusted img tag.
 * @param sources - Image sources in preference order.
 * @param img - Trusted fallback element markup.
 * @returns Combined HTML markup.
 */
function wrap(sources: readonly PictureSource[], img: string): string {
  if (!sources.length) return img;
  return "<picture>" +
    sources.map((s) => '<source type="' + escape(s.mimeType) + '" srcset="' + escape(s.src) + '">')
      .join("") +
    img + "</picture>";
}
/** Render sources in ranking order with the last entry as the img fallback.
 * @param sources - Image sources in preference order.
 * @param alt - Accessible alternative text, escaped on output.
 * @returns Escaped HTML markup without scripts.
 */
export function picture(sources: readonly PictureSource[], alt: string): string {
  const last = sources.at(-1);
  if (!last) throw new Error("At least one source is required");
  return wrap(
    sources.slice(0, -1),
    '<img src="' + escape(last.src) + '" alt="' + escape(alt) + '">',
  );
}
/** Collect only plain images outside existing responsive markup.
 * @param node - Current HTML node.
 * @param items - Accumulator for matching elements.
 */
function images(
  node: DefaultTreeAdapterMap["node"],
  items: DefaultTreeAdapterMap["element"][],
): void {
  if ("tagName" in node) {
    if (["picture", "template", "noscript", "svg"].includes(node.tagName)) return;
    if (
      node.tagName === "img" &&
      !node.attrs.some((a) =>
        a.name === "srcset" || a.name === "sizes" || a.name === "data-rasterrank-skip"
      )
    ) items.push(node);
  }
  if ("childNodes" in node) { for (const child of node.childNodes) images(child, items); }
}
/** Rewrite eligible local static images without reserializing unrelated HTML.
 * @param directory - Static output directory.
 * @param options - Settings for this operation.
 * @returns Counts of changed pages and generated assets.
 */
export async function optimizeHtml(
  directory: string,
  options: HtmlOptions = {},
): Promise<HtmlReport> {
  return await managed(options, directory, async (o) => await rewrite(directory, o));
}
/** Rewrite documents and emit assets inside the complete build transaction.
 * @param directory - Static directory.
 * @param options - Resolved optimizer settings.
 * @returns Completed build counts.
 */
async function rewrite(directory: string, options: HtmlOptions): Promise<HtmlReport> {
  const root = await realpath(directory);
  const base = (options.base ?? "/").replace(/\/*$/, "/");
  if (!base.startsWith("/") || base.startsWith("//") || base.includes("..")) {
    throw new Error("Expected a local root-relative base");
  }
  const memo = new Map<string, readonly PictureSource[]>();
  const assets = new Set<string>();
  const excludes = [
    "**/social/**",
    "**/favicon*",
    "**/apple-touch-icon*",
    "**/rr-*",
    ...options.exclude ?? [],
  ];
  let documents = 0, changed = 0;
  for (const file of await walk(root, true, /\.html?$/i, options.exclude)) {
    const html = await readFile(file, "utf8");
    if (/<base\s/i.test(html)) continue;
    const entries: DefaultTreeAdapterMap["element"][] = [];
    images(parse(html, { sourceCodeLocationInfo: true }), entries);
    let updated = html;
    for (const item of entries.reverse()) {
      const src = item.attrs.find((a) => a.name === "src")?.value;
      const loc = item.sourceCodeLocation, attr = loc?.attrs?.["src"];
      if (!src || !loc || !attr || /^(?:[a-z]+:|\/\/)|[?#\\]/i.test(src)) continue;
      const page = base + relative(root, file).split(sep).map(encodeURIComponent).join("/");
      const url = new URL(src, "https://build.invalid" + page);
      if (url.origin !== "https://build.invalid" || !url.pathname.startsWith(base)) continue;
      const name = decodeURIComponent(url.pathname.slice(base.length));
      if (!/\.(?:a?png|gif|jpe?g|webp|avif|jxl)$/i.test(name) || excluded(name, excludes)) continue;
      const path = resolve(root, name);
      if (
        !inside(root, path) || !await stat(path).then((s) => s.isFile(), () => false) ||
        !inside(root, await realpath(path))
      ) continue;
      let sources = memo.get(path);
      if (!sources) {
        try {
          const results = await rank(path, { ...options, includeOriginal: true });
          const selected = options.output === "all"
            ? results
            : options.output === "smallest"
            ? results.slice(0, 1)
            : results.fallbacks(options.baseline ? { baseline: options.baseline } : {});
          const list: PictureSource[] = [];
          for (const result of selected) {
            let location = url.pathname;
            if (!result.isOriginal) {
              const data = result.data;
              const filename = "rr-" + digest(data).slice(0, 24) + "." + result.extension;
              const output = await saveBytes(join(dirname(path), filename), data);
              assets.add(output);
              location = url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1) + filename;
            }
            list.push({ src: location, mimeType: result.mimeType });
          }
          sources = list;
          memo.set(path, sources);
        } catch (e) {
          if (!(e instanceof UnsupportedImageError)) throw e;
          options.onWarning?.(name + ": " + e.message);
          continue;
        }
      }
      const last = sources.at(-1);
      if (!last || (sources.length === 1 && last.src === url.pathname)) continue;
      const img = html.slice(loc.startOffset, attr.startOffset) + 'src="' + escape(last.src) + '"' +
        html.slice(attr.endOffset, loc.endOffset);
      updated = updated.slice(0, loc.startOffset) + wrap(sources.slice(0, -1), img) +
        updated.slice(loc.endOffset);
      changed++;
    }
    if (updated !== html) {
      await writeFile(file, updated);
      documents++;
    }
  }
  return { documents, images: changed, assets: [...assets] };
}
