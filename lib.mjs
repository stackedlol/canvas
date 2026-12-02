// Shared by the server and the build: where things live, and which files count.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MOUNT = "/@canvas/";                 // the app's own URL; everything else is the chosen directory
export const HOME = process.env.CANVAS_HOME || path.join(os.homedir(), ".canvas");
export const PER_PROJECT = 400;                   // renders per block, shallowest files first
export const TOTAL = 6000;

const SKIP_DIRS = new Set(["node_modules", "dist", "__pycache__", "venv"]);
const SKIP_FILES = /^(\..*|package-lock\.json|.*\.lock|Thumbs\.db)$/;

const EXT = {
  page: ["html", "htm"],
  image: ["png", "jpg", "jpeg", "gif", "svg", "webp", "avif"],
  video: ["mp4", "mov", "webm", "m4v"],
  font: ["woff2", "woff", "ttf", "otf"],
  model: ["glb", "gltf"],
  data: ["wasm", "bin"],
};
export const kindOf = (f) => {
  const e = path.extname(f).slice(1).toLowerCase();
  for (const [k, list] of Object.entries(EXT)) if (list.includes(e)) return k;
  return "code";
};

export const expand = (dir) => path.resolve(String(dir || "").trim().replace(/^~(?=$|[\\/])/, os.homedir()));
export const inside = (parent, f) => f === parent || f.startsWith(parent + path.sep);

// each directory keeps its renders in its own folder under ~/.canvas, so nothing is written into the directory itself
export function dataDir(root) {
  const slug = path.basename(root).replace(/[^a-z0-9]+/gi, "-").toLowerCase() || "root";
  return path.join(HOME, slug + "-" + createHash("sha1").update(root).digest("hex").slice(0, 8));
}

const configFile = path.join(HOME, "config.json");
export function loadRoot() {
  try { const { root } = JSON.parse(fs.readFileSync(configFile, "utf8")); return fs.statSync(root).isDirectory() ? root : null; } catch { return null; }
}
export function saveRoot(root) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ root }, null, 2) + "\n");
}

// breadth first, so a capped block keeps the files nearest its top; never follows links, never enters hidden folders
function walk(dir, cap) {
  const out = [], queue = [dir];
  let more = false;
  while (queue.length) {
    const d = queue.shift();
    let list; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    list.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of list) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) { if (!e.name.startsWith(".") && !SKIP_DIRS.has(e.name) && f !== HERE) queue.push(f); }
      else if (e.isFile() && !SKIP_FILES.test(e.name)) { if (out.length < cap) out.push(f); else more = true; }
    }
    if (more) break;
  }
  return { files: out, more };
}

// one block per top-level folder, plus one for the loose files beside them
export function survey(root) {
  const projects = [], loose = [];
  let more = false, total = 0;
  const top = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const d of top) {
    const f = path.join(root, d.name);
    if (d.isFile() && !SKIP_FILES.test(d.name)) { if (loose.length < PER_PROJECT) loose.push(f); else more = true; }
    if (!d.isDirectory() || d.name.startsWith(".") || SKIP_DIRS.has(d.name) || f === HERE) continue;
    if (total >= TOTAL) { more = true; continue; }
    const w = walk(f, Math.min(PER_PROJECT, TOTAL - total));
    more ||= w.more;
    if (w.files.length) { projects.push({ id: d.name, dir: f, files: w.files }); total += w.files.length; }
  }
  let id = path.basename(root) || "root";
  if (projects.some((p) => p.id === id)) id += " ·";
  if (loose.length) projects.push({ id, dir: root, files: loose, root: true });
  return { projects, rootId: id, more, files: total + loose.length };
}
