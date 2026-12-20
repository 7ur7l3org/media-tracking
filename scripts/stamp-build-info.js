// Stamp site/build-info.json with the exact SHA-256 fingerprint formula used by site/js/yew/debug-hud.js
const indexHtml = await Deno.readTextFile("site/index.html");
const scriptSrcs = [
  ...[...indexHtml.matchAll(/<script[^>]+src="\/?(js\/[^"?]+)/g)].map(m => m[1]),
  ...[...indexHtml.matchAll(/'\/?(js\/[^'?]+\.js)'/g)].map(m => m[1]),
];

const yewFiles = [];
for await (const e of Deno.readDir("site/js/yew")) {
  if (e.isFile && e.name.endsWith(".js")) yewFiles.push("js/yew/" + e.name);
}

const files = Array.from(new Set([...scriptSrcs, ...yewFiles, "styles.css"])).sort();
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
console.log("Stamped site/build-info.json:", { commit, time, fingerprint, fileCount: files.length });
