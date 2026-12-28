// Stamp site/build-info.json with the exact SHA-256 fingerprint formula used by site/js/yew/debug-hud.js
// Auto-discovers ALL site/js/**/*.js + site/styles.css and stamps ?v=<fingerprint> on EVERY local JS/CSS
// tag across ALL site/*.html pages so unversioned/stale assets are architecturally impossible.

async function collectJsFiles(dir, prefix) {
  const out = [];
  for await (const e of Deno.readDir(dir)) {
    const full = `${dir}/${e.name}`;
    const rel = `${prefix}/${e.name}`;
    if (e.isDirectory) {
      out.push(...await collectJsFiles(full, rel));
    } else if (e.isFile && e.name.endsWith(".js")) {
      out.push(rel);
    }
  }
  return out;
}

const jsFiles = await collectJsFiles("site/js", "js");
const files = Array.from(new Set([...jsFiles, "styles.css"])).sort();

const parts = await Promise.all(files.map(async (f) => {
  const txt = await Deno.readTextFile("site/" + f);
  return `${f}\n${txt}\n`;
}));

const bytes = new TextEncoder().encode(parts.join(""));
const digest = await crypto.subtle.digest("SHA-256", bytes);
const fingerprint = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 8);

const now = new Date();
const pad = (n) => String(n).padStart(2, "0");
const time = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;

const proc = new Deno.Command("git", { args: ["rev-parse", "--short", "HEAD"] });
const commit = new TextDecoder().decode((await proc.output()).stdout).trim();

const info = { commit, time, timestamp: Date.now(), fingerprint, files };
await Deno.writeTextFile("site/build-info.json", JSON.stringify(info, null, 2) + "\n");

// Auto-stamp ?v=<fingerprint> on EVERY local JS/CSS tag across ALL site/*.html pages!
const stampHtml = async (path) => {
  const html = await Deno.readTextFile(path);
  const next = html
    // <script ... src="/js/foo.js" or src="js/foo.js?v=old">
    .replace(/(<script\b[^>]*\bsrc=["']\/?js\/[^"'?]+\.js)(?:\?v=[A-Za-z0-9_-]+)?(["'])/gi, `$1?v=${fingerprint}$2`)
    // <link ... href="/styles.css" or href="styles.css?v=old">
    .replace(/(<link\b[^>]*\bhref=["']\/?styles\.css)(?:\?v=[A-Za-z0-9_-]+)?(["'])/gi, `$1?v=${fingerprint}$2`)
    // <link rel="modulepreload" href="/js/yew/bridge.js?v=old">
    .replace(/(<link\b[^>]*\bhref=["']\/?js\/[^"'?]+\.js)(?:\?v=[A-Za-z0-9_-]+)?(["'])/gi, `$1?v=${fingerprint}$2`)
    // Inline script loader `var v = '?v=...';`
    .replace(/(var v = '\?v=)[A-Za-z0-9_-]+(';)/g, `$1${fingerprint}$2`);
  if (next !== html) {
    await Deno.writeTextFile(path, next);
  }
};

for await (const e of Deno.readDir("site")) {
  if (e.isFile && e.name.endsWith(".html")) {
    await stampHtml(`site/${e.name}`);
  }
}

console.log("Stamped site/build-info.json & HTML ?v=:", { commit, time, fingerprint, fileCount: files.length });
