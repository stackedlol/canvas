#!/usr/bin/env node
// Canvas build: walks a directory, makes a micro render of every file, writes graph.json.
//   node build.mjs <dir>             render what changed
//   node build.mjs <dir> --force     render everything again
//   node build.mjs <dir> --only=kauven
// Pages are screenshotted live in headless Chrome (vite projects through their own dev server),
// images are cropped, videos give a frame through ffmpeg, code becomes a minimap, binaries a byte field.
// Renders and graph.json go to ~/.canvas/<dir>-<hash>/; the directory itself is only read.

import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { HERE, MOUNT, dataDir, expand, inside, kindOf, survey } from "./lib.mjs";

const args = process.argv.slice(2);
const ROOT = expand(args.find((a) => !a.startsWith("--")) || process.env.CANVAS_ROOT || "");
if (!args.some((a) => !a.startsWith("--")) && !process.env.CANVAS_ROOT) { console.error("usage: node build.mjs <dir> [--force] [--only=<project>]"); process.exit(2); }
const DATA = dataDir(ROOT);
const THUMBS = path.join(DATA, "thumbs");
const FORCE = args.includes("--force");
const ONLY = (args.find((a) => a.startsWith("--only=")) || "").slice(7) || null;

const { projects, rootId } = survey(ROOT);

const viteRoots = new Set(projects.filter((p) => fs.existsSync(path.join(p.dir, "node_modules/.bin/vite")) && fs.readdirSync(p.dir).some((f) => /^vite\.config\./.test(f))).map((p) => p.id));

// ---------- thumbs bookkeeping ----------
fs.mkdirSync(THUMBS, { recursive: true });
const rel = (f) => path.relative(ROOT, f).split(path.sep).join("/");
const thumbName = (r, ext) => r.replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "").toLowerCase().slice(-90) + "-" + createHash("sha1").update(r).digest("hex").slice(0, 6) + "." + ext;
const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
const newest = (files) => Math.max(0, ...files.map(mtime));
const fresh = (thumb, since) => !FORCE && fs.existsSync(thumb) && fs.statSync(thumb).mtimeMs > since;

// ---------- static server over the directory ----------
const MIME = { html: "text/html", js: "text/javascript", mjs: "text/javascript", css: "text/css", json: "application/json", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", wasm: "application/wasm", woff2: "font/woff2", glb: "model/gltf-binary", mp4: "video/mp4", bin: "application/octet-stream" };
function staticServer() {
  const srv = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    let f = p.startsWith(MOUNT) ? path.join(HERE, "render.html") : path.join(ROOT, p);
    if (!inside(ROOT, f) && !inside(HERE, f)) return res.writeHead(403).end();
    try { if (fs.statSync(f).isDirectory()) f = path.join(f, "index.html"); } catch {}
    fs.readFile(f, (err, buf) => {
      if (err) return res.writeHead(404).end();
      res.writeHead(200, { "content-type": MIME[path.extname(f).slice(1)] || "application/octet-stream", "access-control-allow-origin": "*" }).end(buf);
    });
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r({ srv, port: srv.address().port })));
}

// ---------- vite dev servers ----------
async function freePort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port; s.close(); return p;
}
async function startVite(dir) {
  const port = await freePort();
  const child = spawn(path.join(dir, "node_modules/.bin/vite"), ["--port", String(port), "--strictPort", "--host", "127.0.0.1"], { cwd: dir, stdio: "ignore", detached: false });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(url); if (r.ok) return { child, url }; } catch {}
    await sleep(250);
  }
  child.kill(); return null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- headless chrome over CDP (own profile, port 0) ----------
// $CHROME_PATH, then Playwright's headless shell if one is installed, then whichever Chromium browser the machine has
function chromePath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const home = os.homedir(), win = process.platform === "win32";
  const cache = process.platform === "darwin" ? path.join(home, "Library/Caches/ms-playwright") : win ? path.join(process.env.LOCALAPPDATA || "", "ms-playwright") : path.join(home, ".cache/ms-playwright");
  try {
    const dirs = fs.readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell-")).sort((a, b) => +b.split("-")[1] - +a.split("-")[1]);
    for (const d of dirs) for (const sub of fs.readdirSync(path.join(cache, d))) {
      const p = path.join(cache, d, sub, win ? "chrome-headless-shell.exe" : "chrome-headless-shell");
      if (fs.existsSync(p)) return p;
    }
  } catch {}
  const apps = process.platform === "darwin"
    ? ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser", "Arc"].flatMap((n) => ["/Applications", path.join(home, "Applications")].map((a) => `${a}/${n}.app/Contents/MacOS/${n}`))
    : win
      ? [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].filter(Boolean).flatMap((b) => [path.join(b, "Google/Chrome/Application/chrome.exe"), path.join(b, "Microsoft/Edge/Application/msedge.exe")])
      : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"].flatMap((n) => (process.env.PATH || "").split(":").map((d) => path.join(d, n)));
  const hit = apps.find((p) => fs.existsSync(p));
  if (hit) return hit;
  throw new Error("No Chrome found. Install Chrome, or set CHROME_PATH to a Chromium browser.");
}
async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-chrome-"));
  const bin = chromePath();
  const child = spawn(bin, [...(/headless.shell/i.test(bin) ? [] : ["--headless=new"]), "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--hide-scrollbars", "--mute-audio", "--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist", "--autoplay-policy=no-user-gesture-required", "about:blank"], { stdio: "ignore" });
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) await sleep(100);
  if (!fs.existsSync(portFile)) { child.kill(); throw new Error("Chrome did not start: " + bin); }
  await sleep(100);
  const [port, wsPath] = fs.readFileSync(portFile, "utf8").trim().split("\n");
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const pending = new Map(); const listeners = new Set();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { const { r, j } = pending.get(msg.id); pending.delete(msg.id); msg.error ? j(new Error(msg.error.message)) : r(msg.result); }
    else for (const l of listeners) l(msg);
  };
  const send = (method, params = {}, sessionId) => new Promise((r, j) => { const i = ++id; pending.set(i, { r, j }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  const close = async () => {
    try { ws.close(); } catch {}
    const gone = new Promise((r) => child.once("exit", r)); child.kill(); await Promise.race([gone, sleep(3000)]);
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  };
  async function page(w, h) {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const s = (m, p) => send(m, p, sessionId);
    await s("Page.enable"); await s("Runtime.enable");
    await s("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false });
    await s("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
    return {
      async goto(url, timeout = 15000) {
        const loaded = new Promise((r) => {
          const l = (m) => { if (m.sessionId === sessionId && m.method === "Page.loadEventFired") { listeners.delete(l); r(); } };
          listeners.add(l); setTimeout(() => { listeners.delete(l); r(); }, timeout);
        });
        await s("Page.navigate", { url }); await loaded;
      },
      async eval(expression) {
        const r = await s("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
      },
      shot: (scale) => s("Page.captureScreenshot", { format: "webp", quality: 82, clip: { x: 0, y: 0, width: w, height: h, scale } }).then((r) => Buffer.from(r.data, "base64")),
      close: () => send("Target.closeTarget", { targetId }),
    };
  }
  return { page, close };
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const it = items[i++]; await fn(it); } }));
}

// ---------- main ----------
const { srv, port } = await staticServer();
const BASE = `http://127.0.0.1:${port}`;
const chrome = await launch();
const graph = { generated: new Date().toISOString(), root: ROOT, projects: [], links: [] };
const log = (...a) => process.stdout.write(a.join(" ") + "\n");
let ffmpeg = true; try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); } catch { ffmpeg = false; }

// the server reads these lines to show how far along the build is
const todo = projects.filter((p) => !ONLY || p.id === ONLY).reduce((n, p) => n + p.files.length, 0);
let finished = 0, told = 0;
const tick = () => { finished++; if (process.env.CANVAS_PROGRESS && (Date.now() - told > 80 || finished === todo)) { told = Date.now(); log(`#p ${finished} ${todo}`); } };
if (process.env.CANVAS_PROGRESS) log(`#p 0 ${todo}`);

// the first bytes of a file with no known extension: text gets a minimap, anything else a byte field
function head(f, n) {
  const fd = fs.openSync(f, "r");
  try { const b = Buffer.alloc(n); return b.subarray(0, fs.readSync(fd, b, 0, n, 0)); } finally { fs.closeSync(fd); }
}

for (const p of projects) {
  if (ONLY && p.id !== ONLY) { // keep the previous entry
    continue;
  }
  p.files = p.files.filter((f) => fs.existsSync(f)); // other sessions may be writing here
  const since = newest(p.files);
  const vite = viteRoots.has(p.id) ? await startVite(p.dir) : null;
  const entries = [];
  const jobs = { page: [], helper: [], video: [] };

  for (const f of p.files) {
    const r = rel(f);
    let kind = kindOf(f);
    let size = 0; try { size = fs.statSync(f).size; if (kind === "code" && head(f, 4096).includes(0)) kind = "data"; } catch { tick(); continue; }
    const e = { p: r, k: kind, s: size };
    entries.push(e);
    if (kind === "page") {
      const local = path.relative(p.dir, f).split(path.sep).join("/");
      const viteable = vite && !local.includes("/");
      // vite sources only run through their dev server; plain pages run straight off disk
      if (viteable || !vite) {
        e.t = thumbName(r, "webp"); e.w = 2;
        if (!vite) e.live = r;
        jobs.page.push({ e, url: viteable ? `${vite.url}/${local}` : `${BASE}/${r}`, since });
        continue;
      }
    }
    if (kind === "video" && ffmpeg) { e.t = thumbName(r, "jpg"); e.w = 2; jobs.video.push({ e, f }); continue; }
    e.t = thumbName(r, "webp");
    if (kind === "model" || kind === "video") e.w = 2;
    jobs.helper.push({ e, f, kind: kind === "page" ? "code" : kind === "video" ? "data" : kind });
  }

  // pages: live screenshots
  await pool(jobs.page, 4, async ({ e, url, since }) => {
    const out = path.join(THUMBS, e.t);
    if (fresh(out, since)) return tick();
    const pg = await chrome.page(1280, 800);
    try {
      await pg.goto(url);
      await sleep(2600);
      fs.writeFileSync(out, await pg.shot(0.5));
      log("  page ", e.p);
    } catch (err) { log("  page!", e.p, err.message); }
    await pg.close(); tick();
  });

  // videos: a frame a third of the way in
  for (const { e, f } of jobs.video) {
    const out = path.join(THUMBS, e.t);
    tick();
    if (fresh(out, mtime(f))) continue;
    try {
      const dur = parseFloat(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f]).toString()) || 3;
      execFileSync("ffmpeg", ["-y", "-v", "error", "-ss", String(dur * 0.34), "-i", f, "-frames:v", "1", "-vf", "scale=640:400:force_original_aspect_ratio=increase,crop=640:400", "-q:v", "4", out]);
      log("  video", e.p);
    } catch (err) { log("  video!", e.p, err.message); }
  }

  // everything else: the helper page draws it
  const helper = await chrome.page(640, 400);
  await helper.goto(`${BASE}${MOUNT}render.html`);
  await helper.eval("window.ready");
  for (const { e, f, kind } of jobs.helper) {
    const out = path.join(THUMBS, e.t);
    tick();
    if (fresh(out, mtime(f))) continue;
    const ext = path.extname(f).slice(1).toLowerCase() || path.basename(f).toLowerCase();
    let arg;
    try {
      if (kind === "code") arg = { text: head(f, 64000).toString("utf8").slice(0, 60000) };
      else if (kind === "data") arg = { bytes: head(f, 64000).toString("base64"), size: e.s };
      else arg = { url: `${BASE}/${e.p.split("/").map(encodeURIComponent).join("/")}` };
    } catch { continue; }
    try {
      const data = await helper.eval(`draw(${JSON.stringify(kind)}, ${JSON.stringify(ext)}, ${JSON.stringify(arg)}, ${e.w === 2 ? 2 : 1})`);
      fs.writeFileSync(out, Buffer.from(data.split(",")[1], "base64"));
      log("  " + kind.padEnd(5), e.p);
    } catch (err) { log("  " + kind + "!", e.p, err.message); }
  }
  await helper.close();
  if (vite) vite.child.kill();

  graph.projects.push({ id: p.id, root: !!p.root, files: entries });
  log(`${p.id}: ${entries.length}`);
}

// keep untouched projects when --only
if (ONLY) {
  try {
    const prev = JSON.parse(fs.readFileSync(path.join(DATA, "graph.json"), "utf8"));
    for (const pp of prev.projects) if (pp.id !== ONLY) graph.projects.push(pp);
  } catch {}
}

// ---------- links: real references between projects ----------
const ids = projects.filter((p) => !p.root).map((p) => p.id);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// folder names that are also everyday words would link everything to everything
const COMMON = new Set(["identity", "animations", "assets", "client", "server", "public", "static", "scripts", "source", "config", "content", "design", "images", "styles", "examples", "components", "website", "backend", "frontend", "shared", "common", "public", "vendor", "plugins", "themes", "templates", "packages", "modules", "services", "utilities"]);
const weight = new Map();
const bump = (a, b, w) => { if (a === b) return; const k = [a, b].sort().join("|"); weight.set(k, (weight.get(k) || 0) + w); };
const hashes = new Map();
for (const p of projects) for (const f of p.files) {
  const k = kindOf(f);
  let buf; try { if (fs.statSync(f).size > 16e6) continue; buf = fs.readFileSync(f); } catch { continue; }
  if (buf.length > 600) { const h = createHash("sha1").update(buf).digest("hex"); (hashes.get(h) || hashes.set(h, new Set()).get(h)).add(p.id); }
  if (k !== "code" && k !== "page") continue;
  const txt = buf.toString("utf8");
  for (const o of ids) {
    if (o === p.id) continue;
    const ref = txt.match(new RegExp(`\\.\\./${esc(o)}/`, "g"));
    if (ref) bump(p.id, o, 2 + ref.length);
    if (p.root && new RegExp("`" + esc(o) + "/`").test(txt)) bump(rootId, o, 1);
    if (o.length > 5 && !COMMON.has(o.toLowerCase())) {
      const m = txt.match(new RegExp(`\\b${esc(o)}\\b`, "gi"));
      if (m) bump(p.id, o, Math.min(3, m.length) * 0.5);
    }
  }
}
for (const set of hashes.values()) { const l = [...set]; for (let i = 0; i < l.length; i++) for (let j = i + 1; j < l.length; j++) bump(l[i], l[j], 1); }
try { for (const m of fs.readFileSync(path.join(ROOT, ".gitmodules"), "utf8").matchAll(/path = (\S+)/g)) bump(rootId, m[1], 1); } catch {}
const present = new Set(graph.projects.map((p) => p.id));
graph.links = [...weight].filter(([k]) => k.split("|").every((i) => present.has(i))).map(([k, w]) => [...k.split("|"), +w.toFixed(1)]);

fs.writeFileSync(path.join(DATA, "graph.json"), JSON.stringify(graph));
// renders of files that are gone
const kept = new Set(graph.projects.flatMap((p) => p.files.map((f) => f.t)));
for (const t of fs.readdirSync(THUMBS)) if (!kept.has(t)) fs.rmSync(path.join(THUMBS, t), { force: true });
await chrome.close(); srv.close();
log(`\n${graph.projects.reduce((n, p) => n + p.files.length, 0)} files · ${graph.projects.length} projects · ${graph.links.length} links`);
process.exit(0);
