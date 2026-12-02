#!/usr/bin/env node
// canvas [dir] [--port=3015] [--no-open]
// Serves the canvas at /@canvas/ and the chosen directory at /, so the real pages and files open beside their renders.
// With no directory the page asks for one, shows what it found, and waits for Allow before anything is read or rendered.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { HERE, MOUNT, dataDir, expand, inside, loadRoot, saveRoot, survey } from "./lib.mjs";

const args = process.argv.slice(2);
const flag = (n) => (args.find((a) => a.startsWith(`--${n}=`)) || "").split("=")[1];
const given = args.find((a) => !a.startsWith("--"));
let PORT = +(flag("port") || process.env.PORT || 3015);

const MIME = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", js: "text/javascript", mjs: "text/javascript", css: "text/css", json: "application/json",
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  wasm: "application/wasm", woff2: "font/woff2", woff: "font/woff", ttf: "font/ttf", otf: "font/otf", glb: "model/gltf-binary",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", m4v: "video/mp4",
};
const APP = new Set(["index.html", "render.html", "favicon.svg", "logo.svg"]);

// ---------- the chosen directory ----------
let root = null;
if (given) {
  root = expand(given);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) { console.error(`canvas: no folder at ${root}`); process.exit(1); }
  saveRoot(root);   // naming it on the command line is the approval
} else root = loadRoot();
const ready = () => !!root && fs.existsSync(path.join(dataDir(root), "graph.json"));
const tilde = (p) => (inside(os.homedir(), p) ? "~" + p.slice(os.homedir().length) : p);

// ---------- build: one at a time; a second refresh while one runs waits for the same one ----------
let job = null;
const progress = { done: 0, total: 0, error: null };
function build() {
  if (job) return job.promise;
  const forRoot = root;
  Object.assign(progress, { done: 0, total: 0, error: null });
  const child = spawn(process.execPath, [path.join(HERE, "build.mjs"), forRoot], { env: { ...process.env, CANVAS_PROGRESS: "1" } });
  let out = "", rest = "";
  const take = (d, to) => {
    rest += d;
    const lines = rest.split("\n"); rest = lines.pop();
    for (const l of lines) {
      const m = l.match(/^#p (\d+) (\d+)$/);
      if (m) { progress.done = +m[1]; progress.total = +m[2]; } else { out += l + "\n"; to.write(l + "\n"); }
    }
  };
  child.stdout.on("data", (d) => take(d, process.stdout));
  child.stderr.on("data", (d) => take(d, process.stderr));
  const promise = new Promise((resolve) => child.on("close", (code) => {
    const tail = out.trim().split("\n").slice(-6).join("\n");
    if (job?.child === child) { job = null; progress.error = code ? tail.split("\n").pop() || "The build stopped." : null; }
    resolve({ code, tail });
  }));
  job = { child, promise };
  return promise;
}
function choose(dir) {
  if (job && dir !== root) { job.child.kill(); job = null; }
  root = dir; saveRoot(dir);
  build();
}

// ---------- http ----------
const json = (res, code, body) => res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
const body = (req) => new Promise((resolve) => {
  let s = ""; req.on("data", (d) => { s += d; if (s.length > 1e5) req.destroy(); });
  req.on("end", () => { try { resolve(JSON.parse(s || "{}")); } catch { resolve({}); } });
});
function send(req, res, f, cache = "no-cache") {
  fs.stat(f, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404).end(); return; }
    const type = MIME[path.extname(f).slice(1).toLowerCase()] || "text/plain; charset=utf-8";
    const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
    if (range && type.startsWith("video")) {
      const start = +range[1] || 0, end = range[2] ? +range[2] : st.size - 1;
      res.writeHead(206, { "content-type": type, "content-range": `bytes ${start}-${end}/${st.size}`, "accept-ranges": "bytes", "content-length": end - start + 1 });
      fs.createReadStream(f, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { "content-type": type, "content-length": st.size, "cache-control": cache, "accept-ranges": "bytes" });
    fs.createReadStream(f).pipe(res);
  });
}

async function app(req, res, name) {
  if (name.startsWith("@")) {
    if (name === "@state") return json(res, 200, { root, shown: root && tilde(root), name: root && (path.basename(root) || root), ready: ready(), building: !!job, ...progress, picker: process.platform === "darwin" });
    // the custom header can only come from the canvas itself (another site would need a CORS preflight this server never answers)
    if (req.method !== "POST" || req.headers["x-canvas"] !== "1") { res.writeHead(405).end(); return; }
    if (name === "@build") {
      if (!root) return json(res, 400, { error: "No folder chosen." });
      const { code, tail } = await build();
      res.writeHead(code ? 500 : 200, { "content-type": "text/plain; charset=utf-8" }).end(tail);
      return;
    }
    if (name === "@pick") {
      if (process.platform !== "darwin") return json(res, 501, {});
      execFile("osascript", ["-e", 'POSIX path of (choose folder with prompt "Choose the folder to draw")'], (err, out) => json(res, 200, { dir: err ? null : out.trim().replace(/(.)\/$/, "$1") }));
      return;
    }
    if (name === "@scan" || name === "@allow") {
      const { dir } = await body(req);
      if (!dir || typeof dir !== "string") return json(res, 400, { error: "Type a folder." });
      const d = expand(dir);
      let s;
      try { if (!fs.statSync(d).isDirectory()) throw 0; s = survey(d); } catch { return json(res, 400, { error: "No folder there." }); }
      if (!s.files) return json(res, 400, { error: "Nothing to draw in that folder." });
      if (name === "@allow") choose(d);
      return json(res, 200, { dir: d, shown: tilde(d), name: path.basename(d) || d, projects: s.projects.length, files: s.files, more: s.more });
    }
    res.writeHead(404).end(); return;
  }
  if (name === "") return send(req, res, path.join(HERE, "index.html"));
  if (APP.has(name)) return send(req, res, path.join(HERE, name));
  if (root && (name === "graph.json" || /^thumbs\/[\w.-]+$/.test(name))) return send(req, res, path.join(dataDir(root), name), name === "graph.json" ? "no-store" : "max-age=300");
  res.writeHead(404).end();
}

const server = http.createServer((req, res) => {
  // only this machine, by its own name: a page elsewhere cannot point a hostname here and read the folder
  if (!/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(req.headers.host || "")) { res.writeHead(403).end(); return; }
  const url = new URL(req.url, "http://x");
  let p; try { p = decodeURIComponent(url.pathname); } catch { res.writeHead(400).end(); return; }
  if (p.startsWith(MOUNT)) { app(req, res, p.slice(MOUNT.length)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); }); return; }
  if (p === "/" || !root) { res.writeHead(302, { location: MOUNT }).end(); return; }
  const f = path.join(root, p);
  if (!inside(root, f) || /(^|\/)\./.test(p)) { res.writeHead(403).end(); return; }
  if (inside(HERE, f)) { res.writeHead(302, { location: MOUNT }).end(); return; }   // canvas's own folder, when it sits inside the directory
  fs.stat(f, (err, st) => {
    if (err) { res.writeHead(404).end(); return; }
    if (st.isDirectory()) {
      if (!p.endsWith("/")) { res.writeHead(301, { location: encodeURI(p) + "/" + url.search }).end(); return; }
      return send(req, res, path.join(f, "index.html"));
    }
    send(req, res, f);
  });
});

function listen(tries) {
  server.once("error", (err) => {
    if (err.code === "EADDRINUSE" && tries > 0 && !flag("port") && !process.env.PORT) { PORT++; listen(tries - 1); }
    else { console.error(err.code === "EADDRINUSE" ? `canvas: port ${PORT} is in use (try --port=${PORT + 1})` : String(err)); process.exit(1); }
  });
  server.listen(PORT, "127.0.0.1", () => {
    const at = `http://127.0.0.1:${PORT}${MOUNT}`;
    console.log(`canvas  ${at}${root ? "  ·  " + tilde(root) : ""}`);
    if (root && !ready()) build();
    if (!args.includes("--no-open")) {
      const [cmd, ...a] = process.platform === "darwin" ? ["open", at] : process.platform === "win32" ? ["cmd", "/c", "start", "", at] : ["xdg-open", at];
      try { spawn(cmd, a, { stdio: "ignore", detached: true }).on("error", () => {}).unref(); } catch {}
    }
  });
}
listen(10);
