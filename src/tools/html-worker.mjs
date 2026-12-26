// Worker thread entrypoint for isolated HTML parsing & Defuddle extraction.
// Enforces hard timeout termination from the parent thread to mitigate nested-HTML DoS.

import { parentPort, workerData } from "node:worker_threads";
import { parseHTML } from "linkedom";
import { Defuddle } from "defuddle/node";

async function run() {
  const { mode, html, url } = workerData;
  if (mode === "text") {
    const { document } = parseHTML(html || "<html><body></body></html>");
    for (const el of document.querySelectorAll("script, style, noscript, template, svg, title")) {
      el.remove();
    }
    const text = (document.body?.textContent ?? document.documentElement?.textContent ?? "")
      .replace(/[ \t\f\v]+/g, " ")
      .replace(/ *\n */g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    parentPort.postMessage({ ok: true, text });
    return;
  }

  const { document } = parseHTML(html);
  const parsed = await Defuddle(document, url, {
    markdown: true,
    useAsync: false,
  });

  const headerLines = [];
  if (parsed?.title) headerLines.push(`# ${parsed.title.trim()}`);
  const meta = [];
  if (parsed?.author) meta.push(`Author: ${parsed.author.trim()}`);
  if (parsed?.site) meta.push(`Site: ${parsed.site.trim()}`);
  if (parsed?.published) meta.push(`Published: ${parsed.published.trim()}`);
  meta.push(`URL: ${url}`);
  headerLines.push(meta.join(" | "));

  const bodyMd = (parsed?.content || "").trim();
  parentPort.postMessage({
    ok: true,
    title: parsed?.title || "",
    header: headerLines.join("\n"),
    bodyMd,
  });
}

run().catch((err) => {
  parentPort.postMessage({ ok: false, error: err?.message ?? String(err) });
});
