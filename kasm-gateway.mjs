import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import zlib from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";

const PUBLIC_PORT = Number(process.env.PUBLIC_PORT || 6901);
const KASM_PORT = Number(process.env.KASM_PORT || 6902);
const DOWNLOADS_DIR = path.join(os.homedir(), "Downloads");
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), ".local", "private-browser");
const CHROME_BIN = process.env.CHROME_BIN || "google-chrome-stable";
const PROFILE_DIR = process.env.PROFILE_DIR || path.join(DATA_DIR, "kasm-profile");
const STATE_FILE = path.join(DATA_DIR, "ui-state.json");
const GATEWAY_START = Date.now();

fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

let activeAudioCleanup = null;
let activeMicCleanup = null;

function readUiState() {
  const defaults = {
    theme: "kawaii",
    fx: "sakura",
    desktopWallpaper: null,
    liveWallpaper: null,
    liveWallpaperType: null,
    liveWallpaperUrl: "",
  };
  try {
    if (fs.existsSync(STATE_FILE)) {
      return { ...defaults, ...JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) };
    }
  } catch {}
  return defaults;
}

function writeUiState(patch) {
  const next = { ...readUiState(), ...patch };
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2), "utf8");
  } catch {}
  return next;
}

function findMediaFile(prefix) {
  try {
    const entries = fs.readdirSync(DATA_DIR);
    for (const name of entries) {
      if (name.startsWith(prefix + ".")) {
        const full = path.join(DATA_DIR, name);
        if (fs.statSync(full).isFile()) return { name, full };
      }
    }
  } catch {}
  return null;
}

function removeMediaFiles(prefix) {
  try {
    for (const name of fs.readdirSync(DATA_DIR)) {
      if (name.startsWith(prefix + ".")) {
        try { fs.unlinkSync(path.join(DATA_DIR, name)); } catch {}
      }
    }
  } catch {}
}

function extFromNameOrMime(filename, mime) {
  const rawExt = path.extname(String(filename || "")).toLowerCase().replace(/[^a-z0-9.]/g, "");
  const allowed = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".webm"]);
  if (allowed.has(rawExt)) return rawExt;
  const m = String(mime || "").toLowerCase();
  if (m.includes("png")) return ".png";
  if (m.includes("jpeg") || m.includes("jpg")) return ".jpg";
  if (m.includes("webp")) return ".webp";
  if (m.includes("gif")) return ".gif";
  if (m.includes("mp4")) return ".mp4";
  if (m.includes("webm")) return ".webm";
  return ".png";
}

function mimeFromExt(ext) {
  const map = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
  };
  return map[ext.toLowerCase()] || "application/octet-stream";
}

function applyDesktopWallpaper(fullPath) {
  if (!fullPath || !fs.existsSync(fullPath)) return;
  spawn("feh", ["--bg-fill", fullPath], {
    env: { ...process.env, DISPLAY: ":20" },
    stdio: "ignore",
  });
}

function readCpuTicks() {
  try {
    const first = fs.readFileSync("/proc/stat", "utf8").split("\n")[0] || "";
    const parts = first.trim().split(/\s+/).slice(1).map(Number);
    if (parts.length >= 4 && parts.every((n) => Number.isFinite(n))) {
      const idle = parts[3] + (parts[4] || 0);
      const total = parts.reduce((sum, n) => sum + n, 0);
      return { idle, total };
    }
  } catch {}
  const list = os.cpus();
  let idle = 0;
  let total = 0;
  for (const c of list) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  return { idle, total };
}

let prevCpuTicks = readCpuTicks();
let liveCpuPct = 0;
function sampleCpuPct() {
  const cur = readCpuTicks();
  const totalDelta = cur.total - prevCpuTicks.total;
  const idleDelta = cur.idle - prevCpuTicks.idle;
  prevCpuTicks = cur;
  if (totalDelta > 0) {
    liveCpuPct = Math.min(100, Math.max(0, Math.round(((totalDelta - idleDelta) / totalDelta) * 100)));
  }
  return liveCpuPct;
}
setInterval(sampleCpuPct, 2000).unref();

function getSystemStats() {
  const cpus = os.cpus().length || 2;
  const load1 = os.loadavg()[0] || 0;
  const cpuPct = liveCpuPct;
  let memTotalMb = Math.round(os.totalmem() / 1048576);
  let memAvailMb = Math.round(os.freemem() / 1048576);
  try {
    const info = fs.readFileSync("/proc/meminfo", "utf8");
    const tm = info.match(/MemTotal:\s+(\d+)/);
    const am = info.match(/MemAvailable:\s+(\d+)/);
    if (tm) memTotalMb = Math.round(Number(tm[1]) / 1024);
    if (am) memAvailMb = Math.round(Number(am[1]) / 1024);
  } catch {}
  const memUsedMb = Math.max(0, memTotalMb - memAvailMb);
  const memPct = memTotalMb ? Math.round((memUsedMb / memTotalMb) * 100) : 0;
  return {
    cpus,
    load1: Number(load1.toFixed(2)),
    cpuPct,
    memUsedMb,
    memTotalMb,
    memPct,
    uptimeSec: Math.floor((Date.now() - GATEWAY_START) / 1000),
  };
}

function buildNewTabHtml() {
  const st = readUiState();
  const liveFile = findMediaFile("live-wallpaper");
  const liveUrl = liveFile
    ? "/_wallpaper-file/live?t=" + Math.floor(fs.statSync(liveFile.full).mtimeMs)
    : (st.liveWallpaperUrl || "");
  const ext = liveFile
    ? path.extname(liveFile.name).toLowerCase()
    : path.extname((liveUrl || "").split("?")[0]).toLowerCase();
  const isVideo = ext === ".mp4" || ext === ".webm";
  const initialTheme = st.theme || "kawaii";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Private Chromium</title>
<style>
  :root {
    --bg: #18131a;
    --card: rgba(255, 244, 249, 0.78);
    --card-border: rgba(255, 175, 210, 0.55);
    --text: #321826;
    --muted: #7a4b63;
    --accent: #f472b6;
    --accent-fg: #ffffff;
    --input-bg: rgba(255, 255, 255, 0.88);
  }
  body[data-theme="mature"] {
    --bg: #09080c;
    --card: rgba(16, 14, 20, 0.78);
    --card-border: rgba(225, 29, 72, 0.42);
    --text: #f4f1ea;
    --muted: #b5a99a;
    --accent: #e11d48;
    --accent-fg: #fff7f7;
    --input-bg: rgba(24, 21, 30, 0.88);
  }
  body[data-theme="snow"] {
    --bg: #eef0f4;
    --card: rgba(255, 255, 255, 0.82);
    --card-border: rgba(11, 11, 12, 0.14);
    --text: #0b0b0c;
    --muted: #52555d;
    --accent: #0b0b0c;
    --accent-fg: #f6f6f7;
    --input-bg: rgba(255, 255, 255, 0.94);
  }
  body[data-theme="oled"] {
    --bg: #000000;
    --card: rgba(8, 8, 10, 0.84);
    --card-border: rgba(255, 255, 255, 0.16);
    --text: #f7f7f8;
    --muted: #9a9da6;
    --accent: #ffffff;
    --accent-fg: #000000;
    --input-bg: rgba(18, 18, 22, 0.9);
  }
  body[data-theme="emerald"] {
    --bg: #07130f;
    --card: rgba(11, 22, 18, 0.82);
    --card-border: rgba(52, 211, 153, 0.36);
    --text: #e6f4ef;
    --muted: #8cb8a8;
    --accent: #10b981;
    --accent-fg: #062118;
    --input-bg: rgba(14, 29, 24, 0.9);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: var(--bg);
    color: var(--text);
    font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  #wp-video, #wp-img, #wp-canvas {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    z-index: 0;
  }
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 1;
    background: radial-gradient(circle at 50% 35%, rgba(0,0,0,0.08), rgba(0,0,0,0.38));
    pointer-events: none;
  }
  body[data-theme="snow"] .scrim {
    background: radial-gradient(circle at 50% 35%, rgba(255,255,255,0.22), rgba(226,230,238,0.48));
  }
  body[data-theme="kawaii"] .scrim {
    background: radial-gradient(circle at 50% 35%, rgba(255,232,242,0.18), rgba(55,18,40,0.32));
  }
  .wrap {
    position: relative;
    z-index: 2;
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .panel {
    width: 100%;
    max-width: 600px;
    padding: 32px 28px;
    border-radius: 26px;
    background: var(--card);
    border: 1px solid var(--card-border);
    backdrop-filter: blur(18px) saturate(120%);
    -webkit-backdrop-filter: blur(18px) saturate(120%);
    box-shadow: 0 24px 64px rgba(0, 0, 0, 0.34);
    text-align: center;
  }
  #clock {
    font-size: 54px;
    font-weight: 700;
    letter-spacing: -0.03em;
    line-height: 1.05;
  }
  #date {
    margin-top: 6px;
    font-size: 13px;
    color: var(--muted);
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  form {
    margin-top: 24px;
    display: flex;
    gap: 8px;
  }
  input[type="text"] {
    flex: 1;
    padding: 13px 18px;
    border-radius: 999px;
    border: 1px solid var(--card-border);
    background: var(--input-bg);
    color: var(--text);
    font-size: 15px;
    outline: none;
  }
  button {
    padding: 0 22px;
    border: 0;
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-fg);
    font-size: 14px;
    font-weight: 600;
    cursor: pointer;
  }
  .links {
    margin-top: 20px;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
  }
  .links a {
    text-decoration: none;
    padding: 7px 14px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
    background: var(--input-bg);
    border: 1px solid var(--card-border);
    transition: transform 0.14s ease;
  }
  .links a:hover { transform: translateY(-1px); }
  .hint {
    margin-top: 16px;
    font-size: 11px;
    color: var(--muted);
  }
</style>
</head>
<body data-theme="${initialTheme}">
  ${liveUrl && isVideo ? `<video id="wp-video" src="${liveUrl}" autoplay loop muted playsinline></video>` : ""}
  ${liveUrl && !isVideo ? `<img id="wp-img" src="${liveUrl}" alt="" />` : ""}
  ${!liveUrl ? `<canvas id="wp-canvas"></canvas>` : ""}
  <div class="scrim"></div>
  <div class="wrap">
    <div class="panel">
      <div id="clock">00:00</div>
      <div id="date">Loading...</div>
      <form id="search-form">
        <input id="q" type="text" placeholder="Search Google or enter a URL..." autofocus />
        <button type="submit">Go</button>
      </form>
      <div class="links">
        <a href="https://www.google.com">Google</a>
        <a href="https://www.youtube.com">YouTube</a>
        <a href="https://discord.com/app">Discord</a>
        <a href="https://github.com">GitHub</a>
        <a href="https://anilist.co">AniList</a>
        <a href="https://www.reddit.com">Reddit</a>
      </div>
      <div style="margin-top:16px;display:flex;align-items:center;justify-content:center;gap:10px;flex-wrap:wrap;">
        <button id="fx-toggle" type="button" style="padding:6px 14px;border-radius:999px;border:1px solid var(--card-border);background:var(--input-bg);color:var(--text);font-size:12px;font-weight:600;cursor:pointer;">Pause FX</button>
        <span class="hint" style="margin-top:0;">Customize theme and live wallpaper from Hub -&gt; Style on the floating pill.</span>
      </div>
    </div>
  </div>
<script>
(() => {
  const clockEl = document.getElementById("clock");
  const dateEl = document.getElementById("date");
  function tick() {
    const now = new Date();
    clockEl.textContent = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    dateEl.textContent = now.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
  }
  tick();
  setInterval(tick, 15000);

  document.getElementById("search-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const raw = (document.getElementById("q").value || "").trim();
    if (!raw) return;
    if (/^https?:\\/\\//i.test(raw)) {
      location.href = raw;
    } else if (/^[a-z0-9-]+\\.[a-z]{2,}(\\/.*)?$/i.test(raw) && !raw.includes(" ")) {
      location.href = "https://" + raw;
    } else {
      location.href = "https://www.google.com/search?q=" + encodeURIComponent(raw);
    }
  });

  const fxToggleBtn = document.getElementById("fx-toggle");
  let fxPaused = false;
  try { fxPaused = localStorage.getItem("pc_newtab_fx_paused") === "1"; } catch {}

  const vid = document.getElementById("wp-video");
  const canvas = document.getElementById("wp-canvas");
  if (!vid && !canvas && fxToggleBtn) fxToggleBtn.style.display = "none";

  function syncFxState() {
    if (fxToggleBtn) fxToggleBtn.textContent = fxPaused ? "Resume FX" : "Pause FX";
    if (vid) {
      if (fxPaused || document.hidden) vid.pause();
      else vid.play().catch(() => {});
    }
  }

  if (fxToggleBtn) {
    fxToggleBtn.addEventListener("click", () => {
      fxPaused = !fxPaused;
      try { localStorage.setItem("pc_newtab_fx_paused", fxPaused ? "1" : "0"); } catch {}
      syncFxState();
    });
  }
  document.addEventListener("visibilitychange", syncFxState);
  syncFxState();

  if (canvas) {
    const ctx = canvas.getContext("2d");
    const theme = document.body.getAttribute("data-theme") || "kawaii";
    let items = [];
    let bgGrad = null;

    function buildGradient() {
      const g = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
      if (theme === "kawaii") {
        g.addColorStop(0, "#2c1727");
        g.addColorStop(0.5, "#4c223e");
        g.addColorStop(1, "#1e1220");
      } else if (theme === "mature") {
        g.addColorStop(0, "#09080c");
        g.addColorStop(0.55, "#1f0a14");
        g.addColorStop(1, "#0b090e");
      } else if (theme === "snow") {
        g.addColorStop(0, "#f5f7fa");
        g.addColorStop(1, "#dfe4ec");
      } else if (theme === "oled") {
        g.addColorStop(0, "#000000");
        g.addColorStop(1, "#0a0a0d");
      } else {
        g.addColorStop(0, "#061510");
        g.addColorStop(1, "#0b241b");
      }
      bgGrad = g;
    }

    function renderFrame(stepParticles) {
      if (!bgGrad) buildGradient();
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      for (const p of items) {
        if (stepParticles) {
          p.a += p.va;
          if (theme === "mature") {
            p.y -= p.vy * 1.6;
            p.x += Math.sin(p.a) * 0.85;
            if (p.y < -12) { p.y = canvas.height + 12; p.x = Math.random() * canvas.width; }
          } else {
            p.y += p.vy * 1.6;
            p.x += p.vx + Math.sin(p.a) * 0.75;
            if (p.y > canvas.height + 12) { p.y = -12; p.x = Math.random() * canvas.width; }
          }
          if (p.x > canvas.width + 12) p.x = -12;
          if (p.x < -12) p.x = canvas.width + 12;
        }
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.a);
        if (theme === "kawaii") {
          ctx.fillStyle = "rgba(255, 182, 213, 0.72)";
          ctx.beginPath();
          ctx.ellipse(0, 0, p.r * 1.4, p.r * 0.75, 0, 0, Math.PI * 2);
          ctx.fill();
        } else if (theme === "mature") {
          ctx.fillStyle = p.r > 4.5 ? "rgba(225, 29, 72, 0.65)" : "rgba(212, 175, 122, 0.55)";
          ctx.beginPath();
          ctx.arc(0, 0, p.r * 0.55, 0, Math.PI * 2);
          ctx.fill();
        } else if (theme === "snow") {
          ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
          ctx.beginPath();
          ctx.arc(0, 0, p.r * 0.6, 0, Math.PI * 2);
          ctx.fill();
        } else if (theme === "emerald") {
          ctx.fillStyle = "rgba(52, 211, 153, 0.35)";
          ctx.beginPath();
          ctx.arc(0, 0, p.r * 0.5, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillStyle = "rgba(255, 255, 255, 0.28)";
          ctx.beginPath();
          ctx.arc(0, 0, p.r * 0.4, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }

    function resize() {
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
      items = Array.from({ length: 26 }, () => ({
        x: Math.random() * canvas.width,
        y: Math.random() * canvas.height,
        r: 2 + Math.random() * 5,
        vy: 0.4 + Math.random() * 0.9,
        vx: (Math.random() - 0.5) * 0.6,
        a: Math.random() * Math.PI * 2,
        va: (Math.random() - 0.5) * 0.04,
      }));
      buildGradient();
      renderFrame(false);
    }
    window.addEventListener("resize", resize);
    resize();

    let lastTs = 0;
    function draw(ts) {
      if (!document.hidden && !fxPaused && (ts - lastTs >= 66)) {
        lastTs = ts;
        renderFrame(true);
      }
      requestAnimationFrame(draw);
    }
    requestAnimationFrame(draw);
  }
})();
</script>
</body>
</html>`;
}

const HEAD_SEED_SNIPPET = `
<script>
(() => {
  try {
    if (!localStorage.getItem("pc_kasm_defaults_v2")) {
      localStorage.setItem("resize", "remote");
      localStorage.setItem("enable_webp", "true");
      localStorage.setItem("quality", "6");
      localStorage.setItem("compression", "2");
      localStorage.setItem("pc_kasm_defaults_v2", "1");
    }
  } catch {}
})();
</script>
`;

const OVERLAY_SNIPPET = `
<style id="pc-qol-styles">
  :root {
    --pc-bg: rgba(255, 240, 247, 0.90);
    --pc-panel: rgba(255, 244, 249, 0.95);
    --pc-border: rgba(244, 114, 182, 0.48);
    --pc-text: #341827;
    --pc-muted: rgba(88, 43, 68, 0.70);
    --pc-btn: rgba(244, 114, 182, 0.14);
    --pc-btn-hover: rgba(244, 114, 182, 0.28);
    --pc-accent: #ec4899;
    --pc-accent-fg: #ffffff;
    --pc-shadow: 0 10px 30px rgba(74, 20, 50, 0.28);
  }
  html[data-pc-theme="mature"] {
    --pc-bg: rgba(14, 12, 18, 0.92);
    --pc-panel: rgba(16, 14, 21, 0.96);
    --pc-border: rgba(225, 29, 72, 0.45);
    --pc-text: #f3efe8;
    --pc-muted: rgba(212, 175, 122, 0.78);
    --pc-btn: rgba(255, 255, 255, 0.08);
    --pc-btn-hover: rgba(225, 29, 72, 0.28);
    --pc-accent: #e11d48;
    --pc-accent-fg: #fff7f7;
    --pc-shadow: 0 12px 34px rgba(0, 0, 0, 0.62);
  }
  html[data-pc-theme="snow"] {
    --pc-bg: rgba(255, 255, 255, 0.88);
    --pc-panel: rgba(250, 251, 253, 0.96);
    --pc-border: rgba(11, 11, 12, 0.16);
    --pc-text: #0b0b0c;
    --pc-muted: #52555d;
    --pc-btn: rgba(11, 11, 12, 0.07);
    --pc-btn-hover: rgba(11, 11, 12, 0.16);
    --pc-accent: #0b0b0c;
    --pc-accent-fg: #f6f6f7;
    --pc-shadow: 0 10px 30px rgba(11, 11, 12, 0.16);
  }
  html[data-pc-theme="oled"] {
    --pc-bg: rgba(0, 0, 0, 0.92);
    --pc-panel: rgba(6, 6, 8, 0.96);
    --pc-border: rgba(255, 255, 255, 0.20);
    --pc-text: #f5f5f6;
    --pc-muted: #9a9da6;
    --pc-btn: rgba(255, 255, 255, 0.10);
    --pc-btn-hover: rgba(255, 255, 255, 0.22);
    --pc-accent: #ffffff;
    --pc-accent-fg: #000000;
    --pc-shadow: 0 12px 34px rgba(0, 0, 0, 0.72);
  }
  html[data-pc-theme="emerald"] {
    --pc-bg: rgba(11, 20, 17, 0.90);
    --pc-panel: rgba(11, 20, 17, 0.95);
    --pc-border: rgba(52, 211, 153, 0.36);
    --pc-text: #e6f4ef;
    --pc-muted: rgba(230, 244, 239, 0.65);
    --pc-btn: rgba(255, 255, 255, 0.08);
    --pc-btn-hover: rgba(52, 211, 153, 0.24);
    --pc-accent: #10b981;
    --pc-accent-fg: #062118;
    --pc-shadow: 0 10px 28px rgba(0, 0, 0, 0.50);
  }

  html.pc-hide-sidebar #noVNC_control_bar_anchor { display: none !important; }

  #pc-fx-canvas {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    z-index: 2147483640;
    pointer-events: none;
    display: none;
  }
  #pc-fx-canvas.on { display: block; }

  #pc-drop-veil {
    position: fixed;
    inset: 14px;
    z-index: 2147483647;
    display: none;
    align-items: center;
    justify-content: center;
    border-radius: 22px;
    border: 2px dashed var(--pc-accent);
    background: var(--pc-panel);
    color: var(--pc-text);
    font: 600 18px/1.3 system-ui, -apple-system, sans-serif;
    backdrop-filter: blur(12px);
    pointer-events: none;
  }
  #pc-drop-veil.show { display: flex; }

  #pc-toast {
    position: fixed;
    top: 16px;
    left: 50%;
    transform: translate(-50%, -12px);
    z-index: 2147483647;
    padding: 8px 14px;
    border-radius: 999px;
    background: var(--pc-panel);
    border: 1px solid var(--pc-border);
    color: var(--pc-text);
    box-shadow: var(--pc-shadow);
    font: 600 12px/1.2 system-ui, -apple-system, sans-serif;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.2s ease, transform 0.2s ease;
  }
  #pc-toast.show { opacity: 1; transform: translate(-50%, 0); }

  #pc-drag-shield {
    position: fixed;
    inset: 0;
    z-index: 2147483645;
    display: none;
    cursor: grabbing;
    user-select: none;
    touch-action: none;
  }
  #pc-drag-shield.active { display: block; }

  #pc-qol-pill {
    position: fixed;
    left: 0;
    top: 0;
    z-index: 2147483646;
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 6px 9px;
    border-radius: 999px;
    background: var(--pc-bg);
    border: 1px solid var(--pc-border);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
    box-shadow: var(--pc-shadow);
    color: var(--pc-text);
    font: 500 12px/1 system-ui, -apple-system, sans-serif;
    opacity: 0.68;
    transition: opacity 0.18s ease, box-shadow 0.18s ease, border-color 0.18s ease;
    user-select: none;
    touch-action: none;
    will-change: transform;
  }
  #pc-qol-pill.snapping {
    transition: transform 0.24s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.18s ease, box-shadow 0.18s ease;
  }
  #pc-qol-pill:hover,
  #pc-qol-pill.active,
  #pc-qol-pill.dragging { opacity: 1; }
  #pc-qol-pill.dragging {
    cursor: grabbing;
    border-color: var(--pc-accent);
    box-shadow: 0 16px 40px rgba(0, 0, 0, 0.48), 0 0 0 1px var(--pc-accent);
  }
  #pc-qol-grip {
    cursor: grab;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 5px 6px;
    border-radius: 999px;
    color: var(--pc-muted);
    touch-action: none;
    transition: background 0.15s ease, color 0.15s ease;
  }
  #pc-qol-grip:hover {
    background: var(--pc-btn);
    color: var(--pc-text);
  }
  #pc-qol-pill.dragging #pc-qol-grip { cursor: grabbing; color: var(--pc-accent); }
  #pc-mini-hud {
    display: none;
    padding: 3px 7px;
    border-radius: 999px;
    background: var(--pc-btn);
    color: var(--pc-muted);
    font: 600 11px/1 ui-monospace, SFMono-Regular, monospace;
    white-space: nowrap;
  }
  #pc-mini-hud.show { display: inline-block; }
  #pc-qol-pill button {
    appearance: none;
    border: 0;
    background: var(--pc-btn);
    color: var(--pc-text);
    padding: 5px 8px;
    border-radius: 999px;
    font: inherit;
    cursor: pointer;
    white-space: nowrap;
  }
  #pc-qol-pill button:hover { background: var(--pc-btn-hover); }
  #pc-qol-pill button.on { background: var(--pc-accent); color: var(--pc-accent-fg); }
  #pc-qol-vol { width: 60px; accent-color: var(--pc-accent); cursor: pointer; display: none; }
  #pc-qol-pill.audio-on #pc-qol-vol,
  #pc-qol-pill.audio-on #pc-qol-amode { display: inline-block; }
  #pc-qol-amode { display: none; font-size: 11px !important; }
  #pc-qol-pill.collapsed .pc-qol-item { display: none !important; }

  .pc-drawer {
    position: fixed;
    right: 14px;
    bottom: 60px;
    z-index: 2147483646;
    width: 340px;
    max-width: calc(100vw - 24px);
    max-height: 440px;
    display: none;
    flex-direction: column;
    border-radius: 16px;
    background: var(--pc-panel);
    border: 1px solid var(--pc-border);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    box-shadow: var(--pc-shadow);
    color: var(--pc-text);
    font: 500 12px/1.4 system-ui, -apple-system, sans-serif;
    overflow: hidden;
  }
  .pc-drawer.open { display: flex; }
  .pc-drawer-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 10px 12px;
    border-bottom: 1px solid var(--pc-border);
    font-weight: 600;
  }
  .pc-drawer-head button,
  .pc-btn {
    appearance: none;
    border: 0;
    background: var(--pc-btn);
    color: var(--pc-text);
    padding: 5px 10px;
    border-radius: 999px;
    font: 600 11px/1.2 system-ui, -apple-system, sans-serif;
    cursor: pointer;
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
  }
  .pc-drawer-head button:hover,
  .pc-btn:hover { background: var(--pc-btn-hover); }
  .pc-btn.primary { background: var(--pc-accent); color: var(--pc-accent-fg); }

  .pc-tabs {
    display: flex;
    gap: 4px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--pc-border);
    overflow-x: auto;
  }
  .pc-tab-btn {
    appearance: none;
    border: 0;
    background: var(--pc-btn);
    color: var(--pc-text);
    padding: 5px 9px;
    border-radius: 999px;
    font: 600 11px/1 system-ui, -apple-system, sans-serif;
    cursor: pointer;
    white-space: nowrap;
  }
  .pc-tab-btn.active { background: var(--pc-accent); color: var(--pc-accent-fg); }

  .pc-drawer-body {
    overflow-y: auto;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .pc-tab-panel { display: none; flex-direction: column; gap: 10px; }
  .pc-tab-panel.active { display: flex; }

  .pc-sec-title {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--pc-muted);
    margin-bottom: 2px;
  }
  .pc-grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
  .pc-grid-3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 6px; }
  .pc-row { display: flex; align-items: center; gap: 6px; }
  .pc-input, .pc-textarea {
    width: 100%;
    border: 1px solid var(--pc-border);
    border-radius: 10px;
    background: rgba(127, 127, 127, 0.08);
    color: var(--pc-text);
    padding: 7px 9px;
    font: 500 12px/1.35 system-ui, -apple-system, sans-serif;
    outline: none;
  }
  .pc-textarea { min-height: 76px; resize: vertical; }
  .pc-card {
    padding: 9px 10px;
    border-radius: 12px;
    background: var(--pc-btn);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .pc-dl-row {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 8px;
    border-radius: 10px;
    background: var(--pc-btn);
  }
  .pc-dl-meta { flex: 1; min-width: 0; }
  .pc-dl-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .pc-dl-size { font-size: 11px; color: var(--pc-muted); }
  .pc-empty { padding: 14px 8px; text-align: center; color: var(--pc-muted); }
  .pc-bar-track { height: 6px; border-radius: 999px; background: rgba(127,127,127,0.2); overflow: hidden; }
  .pc-bar-fill { height: 100%; background: var(--pc-accent); width: 0%; transition: width 0.3s ease; }
  .pc-toggle-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
</style>

<canvas id="pc-fx-canvas"></canvas>
<div id="pc-drop-veil">Drop files anywhere to upload to Chrome ~/Downloads</div>
<div id="pc-drag-shield"></div>
<div id="pc-toast"></div>

<!-- Files Drawer (Downloads + Upload) -->
<div id="pc-qol-dl-panel" class="pc-drawer">
  <div class="pc-drawer-head">
    <span>Chrome Files</span>
    <div class="pc-row">
      <button id="pc-dl-upload-btn" type="button" class="primary">Upload</button>
      <button id="pc-dl-refresh" type="button">Refresh</button>
    </div>
  </div>
  <input id="pc-dl-upload-input" type="file" multiple style="display:none" />
  <div id="pc-dl-list" class="pc-drawer-body">
    <div class="pc-empty">No files yet. Drop any file onto the page to upload.</div>
  </div>
</div>

<!-- Hub Drawer (Style & Wallpaper, Apps, Stream, Clipboard, Stats) -->
<div id="pc-qol-hub-panel" class="pc-drawer">
  <div class="pc-drawer-head">
    <span>Private Chromium Hub</span>
    <button id="pc-hub-close" type="button">Close</button>
  </div>
  <div class="pc-tabs">
    <button type="button" class="pc-tab-btn active" data-pc-tab="style">Style</button>
    <button type="button" class="pc-tab-btn" data-pc-tab="apps">Apps</button>
    <button type="button" class="pc-tab-btn" data-pc-tab="stream">Stream</button>
    <button type="button" class="pc-tab-btn" data-pc-tab="clip">Clip</button>
    <button type="button" class="pc-tab-btn" data-pc-tab="stats">Stats</button>
  </div>
  <div class="pc-drawer-body">
    <!-- TAB: STYLE & WALLPAPER -->
    <div class="pc-tab-panel active" data-pc-panel="style">
      <div class="pc-card">
        <div class="pc-sec-title">Theme</div>
        <div class="pc-grid-2">
          <button type="button" class="pc-btn pc-theme-btn" data-theme="kawaii">Kawaii Anime</button>
          <button type="button" class="pc-btn pc-theme-btn" data-theme="mature">Mature Anime</button>
          <button type="button" class="pc-btn pc-theme-btn" data-theme="snow">Snowy Mono</button>
          <button type="button" class="pc-btn pc-theme-btn" data-theme="oled">OLED Black</button>
          <button type="button" class="pc-btn pc-theme-btn" data-theme="emerald">Emerald</button>
        </div>
      </div>

      <div class="pc-card">
        <div class="pc-sec-title">Client Ambient FX (0% Codespace CPU)</div>
        <div class="pc-grid-2">
          <button type="button" class="pc-btn pc-fx-btn" data-fx="off">Off</button>
          <button type="button" class="pc-btn pc-fx-btn" data-fx="sakura">Sakura Petals</button>
          <button type="button" class="pc-btn pc-fx-btn" data-fx="snow">Snowfall</button>
          <button type="button" class="pc-btn pc-fx-btn" data-fx="embers">Twilight Embers</button>
        </div>
      </div>

      <div class="pc-card">
        <div class="pc-sec-title">Desktop Wallpaper (Kasm / Fluxbox)</div>
        <div class="pc-row">
          <input id="pc-dwp-url" type="text" class="pc-input" placeholder="Paste image URL (png/jpg/webp)..." />
          <button id="pc-dwp-url-btn" type="button" class="pc-btn primary">Set</button>
        </div>
        <div class="pc-row">
          <button id="pc-dwp-file-btn" type="button" class="pc-btn">Upload Image</button>
          <button id="pc-dwp-clear-btn" type="button" class="pc-btn">Reset</button>
          <input id="pc-dwp-file" type="file" accept="image/*" style="display:none" />
        </div>
      </div>

      <div class="pc-card">
        <div class="pc-sec-title">Live Wallpaper (Chrome Start Page)</div>
        <div class="pc-row">
          <input id="pc-lwp-url" type="text" class="pc-input" placeholder="Paste mp4/webm/gif/image URL..." />
          <button id="pc-lwp-url-btn" type="button" class="pc-btn primary">Set</button>
        </div>
        <div class="pc-row">
          <button id="pc-lwp-file-btn" type="button" class="pc-btn">Upload Video/GIF</button>
          <button id="pc-lwp-open-btn" type="button" class="pc-btn">Open Page</button>
          <button id="pc-lwp-clear-btn" type="button" class="pc-btn">Reset</button>
          <input id="pc-lwp-file" type="file" accept="video/mp4,video/webm,image/*" style="display:none" />
        </div>
      </div>
    </div>

    <!-- TAB: MINI APP DRAWER -->
    <div class="pc-tab-panel" data-pc-panel="apps">
      <div class="pc-card">
        <div class="pc-sec-title">Window Controls</div>
        <div class="pc-grid-2">
          <button type="button" class="pc-btn primary" id="pc-app-focus">Focus Chrome</button>
          <button type="button" class="pc-btn" id="pc-app-win">Windowed / Max</button>
          <button type="button" class="pc-btn" id="pc-app-newtab">Open Start Page</button>
          <button type="button" class="pc-btn" id="pc-app-restart">Restart Chrome</button>
        </div>
      </div>
      <div class="pc-card">
        <div class="pc-sec-title">Desktop Mini Apps</div>
        <div class="pc-grid-3">
          <button type="button" class="pc-btn pc-launch-btn" data-app="files">Files</button>
          <button type="button" class="pc-btn pc-launch-btn" data-app="notepad">Notepad</button>
          <button type="button" class="pc-btn pc-launch-btn" data-app="terminal">Terminal</button>
        </div>
      </div>
    </div>

    <!-- TAB: STREAM & QUALITY PRESETS -->
    <div class="pc-tab-panel" data-pc-panel="stream">
      <div class="pc-card">
        <div class="pc-sec-title">Visual Quality Preset</div>
        <div class="pc-grid-3">
          <button type="button" class="pc-btn pc-qual-btn" data-preset="saver">Data Saver</button>
          <button type="button" class="pc-btn pc-qual-btn" data-preset="balanced">Balanced</button>
          <button type="button" class="pc-btn pc-qual-btn" data-preset="crisp">Crisp Text</button>
        </div>
        <div style="font-size:11px;color:var(--pc-muted)">Applies KasmVNC WebP quality and reloads the stream tab cleanly.</div>
      </div>

      <div class="pc-card">
        <div class="pc-sec-title">Audio Bitrate Mode</div>
        <div class="pc-grid-2">
          <button type="button" class="pc-btn pc-amode-btn" data-amode="stereo">Stereo 160k</button>
          <button type="button" class="pc-btn pc-amode-btn" data-amode="mono">Mono 64k</button>
        </div>
      </div>

      <div class="pc-card">
        <div class="pc-toggle-row">
          <span>Hide KasmVNC Left Sidebar</span>
          <input id="pc-hide-sidebar-chk" type="checkbox" />
        </div>
        <div class="pc-toggle-row">
          <span>Reset Pill Position</span>
          <button id="pc-reset-pos-btn" type="button" class="pc-btn">Snap Corner</button>
        </div>
      </div>
    </div>

    <!-- TAB: FALLBACK CLIPBOARD -->
    <div class="pc-tab-panel" data-pc-panel="clip">
      <div class="pc-card">
        <div class="pc-sec-title">Remote Clipboard Bridge</div>
        <textarea id="pc-clip-text" class="pc-textarea" placeholder="Paste text to send into Chrome, or pull text copied inside Chrome..."></textarea>
        <div class="pc-grid-3">
          <button id="pc-clip-pull" type="button" class="pc-btn">Pull Remote</button>
          <button id="pc-clip-push" type="button" class="pc-btn primary">Send Remote</button>
          <button id="pc-clip-copy" type="button" class="pc-btn">Copy Local</button>
        </div>
      </div>
    </div>

    <!-- TAB: LIVE SESSION HUD / STATS -->
    <div class="pc-tab-panel" data-pc-panel="stats">
      <div class="pc-card">
        <div class="pc-toggle-row">
          <span>CPU Load</span>
          <strong id="pc-stat-cpu">--%</strong>
        </div>
        <div class="pc-bar-track"><div id="pc-stat-cpu-bar" class="pc-bar-fill"></div></div>
        <div class="pc-toggle-row" style="margin-top:4px">
          <span>Memory</span>
          <strong id="pc-stat-ram">-- / -- MB</strong>
        </div>
        <div class="pc-bar-track"><div id="pc-stat-ram-bar" class="pc-bar-fill"></div></div>
        <div class="pc-toggle-row" style="margin-top:4px">
          <span>Tab Session Time</span>
          <strong id="pc-stat-session">00:00</strong>
        </div>
        <div class="pc-toggle-row">
          <span>Container Uptime</span>
          <strong id="pc-stat-uptime">00:00</strong>
        </div>
      </div>
      <div class="pc-card">
        <div class="pc-toggle-row">
          <span>Pin Mini-HUD to Pill</span>
          <input id="pc-pin-hud-chk" type="checkbox" />
        </div>
      </div>
    </div>
  </div>
</div>

<!-- Draggable Floating Pill -->
<div id="pc-qol-pill">
  <span id="pc-qol-grip" title="Drag to move (double-click to snap back)" aria-label="Drag pill"><svg width="10" height="14" viewBox="0 0 10 14" fill="currentColor" aria-hidden="true"><circle cx="2.5" cy="2.5" r="1.3"/><circle cx="7.5" cy="2.5" r="1.3"/><circle cx="2.5" cy="7" r="1.3"/><circle cx="7.5" cy="7" r="1.3"/><circle cx="2.5" cy="11.5" r="1.3"/><circle cx="7.5" cy="11.5" r="1.3"/></svg></span>
  <span id="pc-mini-hud">0% | 00:00</span>
  <button id="pc-qol-audio" class="pc-qol-item" type="button">Sound: Off</button>
  <input id="pc-qol-vol" class="pc-qol-item" type="range" min="0" max="1" step="0.05" value="1" title="Volume" />
  <button id="pc-qol-amode" class="pc-qol-item" type="button" title="Toggle Stereo 160k / Mono 64k">160k</button>
  <button id="pc-qol-mic" class="pc-qol-item" type="button" title="Stream your mic into remote Chrome">Mic: Off</button>
  <button id="pc-qol-focus" class="pc-qol-item" type="button" title="Unminimize and focus Chrome">Focus</button>
  <button id="pc-qol-dl" class="pc-qol-item" type="button" title="Upload or download files">Files</button>
  <button id="pc-qol-hub" class="pc-qol-item" type="button" title="Themes, Wallpapers, Apps, Quality, Stats">Hub</button>
  <button id="pc-qol-fs" class="pc-qol-item" type="button" title="Toggle Fullscreen">FS</button>
  <button id="pc-qol-min" type="button" title="Collapse or expand controls">-</button>
</div>

<script>
(() => {
  const pill = document.getElementById("pc-qol-pill");
  const grip = document.getElementById("pc-qol-grip");
  const miniHud = document.getElementById("pc-mini-hud");
  const dlPanel = document.getElementById("pc-qol-dl-panel");
  const hubPanel = document.getElementById("pc-qol-hub-panel");
  const dlList = document.getElementById("pc-dl-list");
  const dlBtn = document.getElementById("pc-qol-dl");
  const hubBtn = document.getElementById("pc-qol-hub");
  const hubClose = document.getElementById("pc-hub-close");
  const dlRefresh = document.getElementById("pc-dl-refresh");
  const dlUploadBtn = document.getElementById("pc-dl-upload-btn");
  const dlUploadInput = document.getElementById("pc-dl-upload-input");
  const focusBtn = document.getElementById("pc-qol-focus");
  const audioBtn = document.getElementById("pc-qol-audio");
  const audioModeBtn = document.getElementById("pc-qol-amode");
  const micBtn = document.getElementById("pc-qol-mic");
  const volInput = document.getElementById("pc-qol-vol");
  const fsBtn = document.getElementById("pc-qol-fs");
  const minBtn = document.getElementById("pc-qol-min");
  const toastEl = document.getElementById("pc-toast");
  const dropVeil = document.getElementById("pc-drop-veil");
  const fxCanvas = document.getElementById("pc-fx-canvas");
  const hideSidebarChk = document.getElementById("pc-hide-sidebar-chk");
  const pinHudChk = document.getElementById("pc-pin-hud-chk");

  let toastTimer = null;
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2200);
  }

  const dragShield = document.getElementById("pc-drag-shield");
  for (const el of [pill, dlPanel, hubPanel]) {
    for (const ev of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "keydown", "keyup", "wheel", "contextmenu"]) {
      el.addEventListener(ev, (e) => e.stopPropagation());
    }
  }

  // ---- THEME & AMBIENT FX ----
  let currentTheme = "kawaii";
  let currentFx = "off";
  try {
    currentTheme = localStorage.getItem("pc_theme") || "kawaii";
    currentFx = localStorage.getItem("pc_fx") || "off";
  } catch {}

  function applyTheme(theme, syncServer) {
    currentTheme = theme;
    document.documentElement.setAttribute("data-pc-theme", theme);
    try { localStorage.setItem("pc_theme", theme); } catch {}
    document.querySelectorAll(".pc-theme-btn").forEach((b) => {
      b.classList.toggle("primary", b.getAttribute("data-theme") === theme);
    });
    if (syncServer) {
      fetch("/_ui-state", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ theme }),
      }).catch(() => {});
    }
  }

  let fxRaf = null;
  let fxItems = [];
  function startFxLoop() {
    if (fxRaf) cancelAnimationFrame(fxRaf);
    fxRaf = null;
    if (currentFx === "off") {
      fxCanvas.classList.remove("on");
      return;
    }
    fxCanvas.classList.add("on");
    const ctx = fxCanvas.getContext("2d");
    function resizeFx() {
      fxCanvas.width = window.innerWidth;
      fxCanvas.height = window.innerHeight;
      fxItems = Array.from({ length: 28 }, () => ({
        x: Math.random() * fxCanvas.width,
        y: Math.random() * fxCanvas.height,
        r: 2 + Math.random() * 4,
        vy: 0.35 + Math.random() * 0.75,
        vx: (Math.random() - 0.5) * 0.5,
        a: Math.random() * Math.PI * 2,
        va: (Math.random() - 0.5) * 0.03,
      }));
    }
    resizeFx();
    window.addEventListener("resize", resizeFx);

    function frame() {
      if (currentFx === "off") return;
      ctx.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
      for (const p of fxItems) {
        p.a += p.va;
        if (currentFx === "embers") {
          p.y -= p.vy * 0.9;
          p.x += Math.sin(p.a) * 0.45;
          if (p.y < -10) { p.y = fxCanvas.height + 10; p.x = Math.random() * fxCanvas.width; }
        } else {
          p.y += p.vy;
          p.x += p.vx + Math.sin(p.a) * 0.4;
          if (p.y > fxCanvas.height + 10) { p.y = -10; p.x = Math.random() * fxCanvas.width; }
        }
        if (p.x > fxCanvas.width + 10) p.x = -10;
        if (p.x < -10) p.x = fxCanvas.width + 10;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.a);
        if (currentFx === "sakura") {
          ctx.fillStyle = "rgba(255, 172, 212, 0.55)";
          ctx.beginPath();
          ctx.ellipse(0, 0, p.r * 1.4, p.r * 0.75, 0, 0, Math.PI * 2);
          ctx.fill();
        } else if (currentFx === "snow") {
          ctx.fillStyle = "rgba(255, 255, 255, 0.52)";
          ctx.beginPath();
          ctx.arc(0, 0, p.r * 0.55, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillStyle = p.r > 4 ? "rgba(225, 29, 72, 0.52)" : "rgba(212, 175, 122, 0.45)";
          ctx.beginPath();
          ctx.arc(0, 0, p.r * 0.5, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
      fxRaf = requestAnimationFrame(frame);
    }
    fxRaf = requestAnimationFrame(frame);
  }

  function applyFx(fx) {
    currentFx = fx;
    try { localStorage.setItem("pc_fx", fx); } catch {}
    document.querySelectorAll(".pc-fx-btn").forEach((b) => {
      b.classList.toggle("primary", b.getAttribute("data-fx") === fx);
    });
    startFxLoop();
  }

  applyTheme(currentTheme, false);
  applyFx(currentFx);

  document.querySelectorAll(".pc-theme-btn").forEach((b) => {
    b.addEventListener("click", () => {
      const t = b.getAttribute("data-theme");
      applyTheme(t, true);
      toast("Theme: " + b.textContent);
    });
  });
  document.querySelectorAll(".pc-fx-btn").forEach((b) => {
    b.addEventListener("click", () => {
      applyFx(b.getAttribute("data-fx"));
      toast("Ambient FX: " + b.textContent);
    });
  });

  // ---- SIDEBAR HIDE & DRAGGABLE PILL ----
  function applySidebarHide(hidden) {
    document.documentElement.classList.toggle("pc-hide-sidebar", hidden);
    hideSidebarChk.checked = hidden;
    try { localStorage.setItem("pc_hide_sidebar", hidden ? "1" : "0"); } catch {}
  }
  try { applySidebarHide(localStorage.getItem("pc_hide_sidebar") === "1"); } catch {}
  hideSidebarChk.addEventListener("change", () => applySidebarHide(hideSidebarChk.checked));

  function positionDrawersNearPill() {
    const rect = pill.getBoundingClientRect();
    const spaceAbove = rect.top;
    const placeBelow = spaceAbove < 280 && (window.innerHeight - rect.bottom) > 280;
    for (const d of [dlPanel, hubPanel]) {
      d.style.left = "auto";
      d.style.right = Math.max(12, Math.min(window.innerWidth - 354, window.innerWidth - rect.right)) + "px";
      if (placeBelow) {
        d.style.bottom = "auto";
        d.style.top = (rect.bottom + 8) + "px";
      } else {
        d.style.top = "auto";
        d.style.bottom = (window.innerHeight - rect.top + 8) + "px";
      }
    }
  }

  const PILL_MARGIN = 14;
  const SNAP_DIST = 34;
  let pillX = 0;
  let pillY = 0;
  let anchorRight = true;
  let anchorBottom = true;

  function clampCoords(x, y) {
    const w = pill.offsetWidth || 220;
    const h = pill.offsetHeight || 38;
    const maxX = Math.max(6, window.innerWidth - w - 6);
    const maxY = Math.max(6, window.innerHeight - h - 6);
    return {
      x: Math.round(Math.max(6, Math.min(maxX, x))),
      y: Math.round(Math.max(6, Math.min(maxY, y))),
    };
  }

  function renderPillPos(animate) {
    if (animate) pill.classList.add("snapping");
    else pill.classList.remove("snapping");
    pill.style.transform = "translate3d(" + pillX + "px, " + pillY + "px, 0)";
    if (animate) {
      setTimeout(() => {
        pill.classList.remove("snapping");
        positionDrawersNearPill();
      }, 250);
    }
  }

  function syncPillToViewport(animate) {
    const w = pill.offsetWidth || 220;
    const h = pill.offsetHeight || 38;
    let targetX = anchorRight ? (window.innerWidth - w - PILL_MARGIN) : pillX;
    let targetY = anchorBottom ? (window.innerHeight - h - PILL_MARGIN) : pillY;
    const clamped = clampCoords(targetX, targetY);
    pillX = clamped.x;
    pillY = clamped.y;
    renderPillPos(animate);
    if (dlPanel.classList.contains("open") || hubPanel.classList.contains("open")) {
      positionDrawersNearPill();
    }
  }

  function savePillPos() {
    try {
      localStorage.setItem("pc_pill_pos", JSON.stringify({
        x: pillX,
        y: pillY,
        anchorRight,
        anchorBottom,
      }));
    } catch {}
  }

  function applySavedPillPos() {
    let loaded = false;
    try {
      const raw = localStorage.getItem("pc_pill_pos");
      if (raw) {
        const pos = JSON.parse(raw);
        if (typeof pos.x === "number" && typeof pos.y === "number") {
          anchorRight = Boolean(pos.anchorRight);
          anchorBottom = Boolean(pos.anchorBottom);
          const clamped = clampCoords(pos.x, pos.y);
          pillX = clamped.x;
          pillY = clamped.y;
          loaded = true;
        }
      }
    } catch {}
    if (!loaded) {
      anchorRight = true;
      anchorBottom = true;
    }
    syncPillToViewport(false);
  }

  function resetPillPos() {
    anchorRight = true;
    anchorBottom = true;
    try { localStorage.removeItem("pc_pill_pos"); } catch {}
    syncPillToViewport(true);
    toast("Pill snapped to corner");
  }

  applySavedPillPos();
  requestAnimationFrame(() => syncPillToViewport(false));
  window.addEventListener("resize", () => syncPillToViewport(false));
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      if (!dragState) syncPillToViewport(false);
    }).observe(pill);
  }

  document.getElementById("pc-reset-pos-btn").addEventListener("click", resetPillPos);
  grip.addEventListener("dblclick", resetPillPos);

  let dragState = null;

  function endDrag(shouldSnap) {
    if (!dragState) return;
    const state = dragState;
    dragState = null;
    try {
      if (pill.hasPointerCapture && pill.hasPointerCapture(state.pointerId)) {
        pill.releasePointerCapture(state.pointerId);
      }
    } catch {}
    pill.classList.remove("dragging");
    dragShield.classList.remove("active");
    if (!state.moved) return;

    const w = pill.offsetWidth || 220;
    const h = pill.offsetHeight || 38;
    anchorRight = false;
    anchorBottom = false;

    if (shouldSnap) {
      const distLeft = pillX;
      const distRight = window.innerWidth - (pillX + w);
      const distTop = pillY;
      const distBottom = window.innerHeight - (pillY + h);
      if (distLeft <= SNAP_DIST) {
        pillX = PILL_MARGIN;
      } else if (distRight <= SNAP_DIST) {
        pillX = Math.max(6, window.innerWidth - w - PILL_MARGIN);
        anchorRight = true;
      }
      if (distTop <= SNAP_DIST) {
        pillY = PILL_MARGIN;
      } else if (distBottom <= SNAP_DIST) {
        pillY = Math.max(6, window.innerHeight - h - PILL_MARGIN);
        anchorBottom = true;
      }
      const clamped = clampCoords(pillX, pillY);
      pillX = clamped.x;
      pillY = clamped.y;
      renderPillPos(true);
    }
    savePillPos();
    positionDrawersNearPill();
  }

  pill.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (e.target.closest("button, input, a, select, textarea")) return;
    e.preventDefault();
    const r = pill.getBoundingClientRect();
    dragState = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      dx: e.clientX - r.left,
      dy: e.clientY - r.top,
      moved: false,
    };
    try { pill.setPointerCapture(e.pointerId); } catch {}
  });

  pill.addEventListener("pointermove", (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    if (e.pointerType === "mouse" && e.buttons === 0) {
      endDrag(true);
      return;
    }
    const dist = Math.hypot(e.clientX - dragState.startX, e.clientY - dragState.startY);
    if (!dragState.moved) {
      if (dist < 4) return;
      dragState.moved = true;
      pill.classList.remove("snapping");
      pill.classList.add("dragging");
      dragShield.classList.add("active");
    }
    const clamped = clampCoords(e.clientX - dragState.dx, e.clientY - dragState.dy);
    pillX = clamped.x;
    pillY = clamped.y;
    renderPillPos(false);
    if (dlPanel.classList.contains("open") || hubPanel.classList.contains("open")) {
      positionDrawersNearPill();
    }
  });

  pill.addEventListener("pointerup", (e) => {
    if (dragState && e.pointerId === dragState.pointerId) endDrag(true);
  });
  pill.addEventListener("pointercancel", (e) => {
    if (dragState && e.pointerId === dragState.pointerId) endDrag(false);
  });
  pill.addEventListener("lostpointercapture", () => endDrag(true));
  window.addEventListener("blur", () => endDrag(false));
  document.addEventListener("pointerup", () => endDrag(true), true);
  document.addEventListener("mouseup", () => endDrag(true), true);

  // ---- TABS & DRAWERS ----
  function closeDrawers() {
    dlPanel.classList.remove("open");
    hubPanel.classList.remove("open");
    dlBtn.classList.remove("on");
    hubBtn.classList.remove("on");
  }
  dlBtn.addEventListener("click", () => {
    const willOpen = !dlPanel.classList.contains("open");
    closeDrawers();
    if (willOpen) {
      positionDrawersNearPill();
      dlPanel.classList.add("open");
      dlBtn.classList.add("on");
      loadDownloads();
    }
  });
  hubBtn.addEventListener("click", () => {
    const willOpen = !hubPanel.classList.contains("open");
    closeDrawers();
    if (willOpen) {
      positionDrawersNearPill();
      hubPanel.classList.add("open");
      hubBtn.classList.add("on");
      pollStats();
    }
  });
  hubClose.addEventListener("click", closeDrawers);

  document.querySelectorAll(".pc-tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-pc-tab");
      document.querySelectorAll(".pc-tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".pc-tab-panel").forEach((p) => {
        p.classList.toggle("active", p.getAttribute("data-pc-panel") === target);
      });
      if (target === "stats") pollStats();
    });
  });

  // ---- TWO-WAY FILES (DOWNLOAD + UPLOAD + DRAG-AND-DROP) ----
  function formatSize(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / 1048576).toFixed(1) + " MB";
  }

  async function uploadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    let uploaded = 0;
    for (const file of files) {
      toast("Uploading " + file.name + "...");
      try {
        const res = await fetch("/_upload?name=" + encodeURIComponent(file.name), {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: file,
        });
        if (res.ok) uploaded++;
      } catch {}
    }
    if (uploaded) {
      toast("Uploaded " + uploaded + " file" + (uploaded > 1 ? "s" : "") + " to ~/Downloads");
      if (dlPanel.classList.contains("open")) loadDownloads();
    } else {
      toast("Upload failed");
    }
  }

  dlUploadBtn.addEventListener("click", () => dlUploadInput.click());
  dlUploadInput.addEventListener("change", () => {
    uploadFiles(dlUploadInput.files);
    dlUploadInput.value = "";
  });

  let dragCounter = 0;
  window.addEventListener("dragenter", (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) {
      dragCounter++;
      dropVeil.classList.add("show");
    }
  });
  window.addEventListener("dragover", (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) {
      e.preventDefault();
    }
  });
  window.addEventListener("dragleave", () => {
    dragCounter = Math.max(0, dragCounter - 1);
    if (dragCounter === 0) dropVeil.classList.remove("show");
  });
  window.addEventListener("drop", (e) => {
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      e.preventDefault();
      dragCounter = 0;
      dropVeil.classList.remove("show");
      uploadFiles(e.dataTransfer.files);
    }
  });

  async function loadDownloads() {
    dlList.textContent = "";
    const loading = document.createElement("div");
    loading.className = "pc-empty";
    loading.textContent = "Loading...";
    dlList.appendChild(loading);
    try {
      const res = await fetch("/_downloads", { cache: "no-store" });
      const files = await res.json();
      dlList.textContent = "";
      if (!Array.isArray(files) || files.length === 0) {
        const empty = document.createElement("div");
        empty.className = "pc-empty";
        empty.textContent = "No files yet. Drop any file onto the page or click Upload.";
        dlList.appendChild(empty);
        return;
      }
      for (const file of files) {
        const row = document.createElement("div");
        row.className = "pc-dl-row";
        const meta = document.createElement("div");
        meta.className = "pc-dl-meta";
        const nameEl = document.createElement("div");
        nameEl.className = "pc-dl-name";
        nameEl.textContent = file.name;
        nameEl.title = file.name;
        const sizeEl = document.createElement("div");
        sizeEl.className = "pc-dl-size";
        sizeEl.textContent = formatSize(file.size);
        meta.appendChild(nameEl);
        meta.appendChild(sizeEl);

        const saveLink = document.createElement("a");
        saveLink.className = "pc-btn primary";
        saveLink.href = "/_downloads/" + encodeURIComponent(file.name);
        saveLink.setAttribute("download", file.name);
        saveLink.textContent = "Save";

        const delBtn = document.createElement("button");
        delBtn.className = "pc-btn";
        delBtn.type = "button";
        delBtn.textContent = "x";
        delBtn.title = "Delete from Codespace";
        delBtn.addEventListener("click", async () => {
          await fetch("/_downloads/" + encodeURIComponent(file.name), { method: "DELETE" });
          loadDownloads();
        });

        row.appendChild(meta);
        row.appendChild(saveLink);
        row.appendChild(delBtn);
        dlList.appendChild(row);
      }
    } catch {
      dlList.textContent = "";
      const errEl = document.createElement("div");
      errEl.className = "pc-empty";
      errEl.textContent = "Could not load files.";
      dlList.appendChild(errEl);
    }
  }
  dlRefresh.addEventListener("click", loadDownloads);

  // ---- AUDIO STREAM (STEREO 160K / MONO 64K) ----
  let audioMode = "stereo";
  try {
    audioMode = localStorage.getItem("pc_audio_mode") === "mono" ? "mono" : "stereo";
    const rawVol = localStorage.getItem("pc_qol_vol");
    if (rawVol !== null) {
      const savedVol = Number(rawVol);
      if (!Number.isNaN(savedVol) && savedVol >= 0 && savedVol <= 1) volInput.value = String(savedVol);
    }
  } catch {}

  function syncAudioModeUI() {
    audioModeBtn.textContent = audioMode === "mono" ? "64k" : "160k";
    document.querySelectorAll(".pc-amode-btn").forEach((b) => {
      b.classList.toggle("primary", b.getAttribute("data-amode") === audioMode);
    });
  }
  syncAudioModeUI();

  let ws = null;
  let audioEl = null;
  let mediaSource = null;
  let sourceBuffer = null;
  let objectUrl = null;
  let queue = [];
  let driftTimer = null;
  let enabled = false;

  function stopAudio() {
    enabled = false;
    pill.classList.remove("audio-on", "active");
    audioBtn.classList.remove("on");
    audioBtn.textContent = "Sound: Off";
    if (driftTimer) { clearInterval(driftTimer); driftTimer = null; }
    if (ws) { try { ws.close(); } catch {} ws = null; }
    if (audioEl) { try { audioEl.pause(); audioEl.removeAttribute("src"); audioEl.load(); } catch {} audioEl = null; }
    if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
    mediaSource = null;
    sourceBuffer = null;
    queue = [];
  }

  function pump() {
    if (!sourceBuffer || sourceBuffer.updating || queue.length === 0) return;
    try {
      if (audioEl && sourceBuffer.buffered.length > 0) {
        const start = sourceBuffer.buffered.start(0);
        if (audioEl.currentTime - start > 8) {
          sourceBuffer.remove(0, Math.max(start, audioEl.currentTime - 3));
          return;
        }
      }
      let chunk;
      if (queue.length === 1) {
        chunk = queue.shift();
      } else {
        const total = queue.reduce((n, b) => n + b.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        while (queue.length) {
          const next = queue.shift();
          merged.set(next, offset);
          offset += next.byteLength;
        }
        chunk = merged;
      }
      sourceBuffer.appendBuffer(chunk);
    } catch (err) {
      if (err && err.name === "QuotaExceededError" && sourceBuffer && !sourceBuffer.updating && audioEl) {
        try { sourceBuffer.remove(0, Math.max(0, audioEl.currentTime - 1)); } catch {}
      } else if (enabled) {
        stopAudio();
        setTimeout(startAudio, 300);
      }
    }
  }

  function startAudio() {
    const mime = 'audio/webm; codecs="opus"';
    if (!window.MediaSource || !MediaSource.isTypeSupported(mime)) {
      audioBtn.textContent = "No Opus MSE";
      return;
    }
    stopAudio();
    enabled = true;
    pill.classList.add("audio-on", "active");
    audioBtn.classList.add("on");
    audioBtn.textContent = "Sound: On";

    audioEl = new Audio();
    audioEl.autoplay = true;
    audioEl.volume = Number(volInput.value);

    mediaSource = new MediaSource();
    objectUrl = URL.createObjectURL(mediaSource);
    audioEl.src = objectUrl;
    audioEl.play().catch(() => {});

    mediaSource.addEventListener("sourceopen", () => {
      if (!enabled || !mediaSource) return;
      try {
        sourceBuffer = mediaSource.addSourceBuffer(mime);
        sourceBuffer.mode = "segments";
        sourceBuffer.addEventListener("updateend", pump);
      } catch {
        stopAudio();
        return;
      }

      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      ws = new WebSocket(proto + "//" + location.host + "/_audio-ws?mode=" + audioMode);
      ws.binaryType = "arraybuffer";
      ws.onmessage = (e) => {
        if (!enabled) return;
        queue.push(new Uint8Array(e.data));
        pump();
      };
      ws.onclose = (ev) => {
        if (!enabled) return;
        stopAudio();
        if (ev.code !== 4000) setTimeout(startAudio, 600);
      };
    });

    driftTimer = setInterval(() => {
      if (!enabled || !audioEl || audioEl.buffered.length === 0) return;
      const end = audioEl.buffered.end(audioEl.buffered.length - 1);
      const lag = end - audioEl.currentTime;
      if (audioEl.paused && lag > 0.15) audioEl.play().catch(() => {});
      if (lag > 2.5) {
        try { audioEl.currentTime = Math.max(0, end - 0.35); } catch {}
      }
    }, 1000);
  }

  function setAudioMode(mode) {
    audioMode = mode === "mono" ? "mono" : "stereo";
    try { localStorage.setItem("pc_audio_mode", audioMode); } catch {}
    syncAudioModeUI();
    toast("Audio: " + (audioMode === "mono" ? "Mono 64 kbps" : "Stereo 160 kbps"));
    if (enabled) startAudio();
  }

  audioBtn.addEventListener("click", () => {
    if (enabled) stopAudio();
    else startAudio();
  });
  audioModeBtn.addEventListener("click", () => setAudioMode(audioMode === "stereo" ? "mono" : "stereo"));
  document.querySelectorAll(".pc-amode-btn").forEach((b) => {
    b.addEventListener("click", () => setAudioMode(b.getAttribute("data-amode")));
  });
  volInput.addEventListener("input", () => {
    if (audioEl) audioEl.volume = Number(volInput.value);
    try { localStorage.setItem("pc_qol_vol", volInput.value); } catch {}
  });

  // ---- MICROPHONE PASSTHROUGH (/_mic-ws) ----
  let micOn = false;
  let micWs = null;
  let micStream = null;
  let micCtx = null;
  let micProc = null;

  function stopMic() {
    micOn = false;
    micBtn.classList.remove("on");
    micBtn.textContent = "Mic: Off";
    if (micProc) { try { micProc.disconnect(); } catch {} micProc = null; }
    if (micCtx) { try { micCtx.close(); } catch {} micCtx = null; }
    if (micStream) { try { micStream.getTracks().forEach((t) => t.stop()); } catch {} micStream = null; }
    if (micWs) { try { micWs.close(); } catch {} micWs = null; }
  }

  async function startMic() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast("Mic requires HTTPS browser permission");
      return;
    }
    stopMic();
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
      });
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      micWs = new WebSocket(proto + "//" + location.host + "/_mic-ws");
      micWs.binaryType = "arraybuffer";
      await new Promise((resolve, reject) => {
        micWs.onopen = resolve;
        micWs.onerror = reject;
      });

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      micCtx = new AudioCtx({ sampleRate: 48000 });
      const src = micCtx.createMediaStreamSource(micStream);
      micProc = micCtx.createScriptProcessor(2048, 1, 1);
      const ratio = micCtx.sampleRate / 48000;

      micProc.onaudioprocess = (ev) => {
        if (!micOn || !micWs || micWs.readyState !== 1) return;
        const input = ev.inputBuffer.getChannelData(0);
        const outLen = Math.max(1, Math.floor(input.length / ratio));
        const pcm = new Int16Array(outLen);
        for (let i = 0; i < outLen; i++) {
          const s = Math.max(-1, Math.min(1, input[Math.min(input.length - 1, Math.floor(i * ratio))]));
          pcm[i] = s < 0 ? s * 32768 : s * 32767;
        }
        micWs.send(pcm.buffer);
      };

      src.connect(micProc);
      micProc.connect(micCtx.destination);

      micOn = true;
      micBtn.classList.add("on");
      micBtn.textContent = "Mic: On";
      toast("Mic streaming to Private_Chromium_Mic");
      micWs.onclose = () => { if (micOn) stopMic(); };
    } catch {
      stopMic();
      toast("Mic access denied or unavailable");
    }
  }

  micBtn.addEventListener("click", () => {
    if (micOn) stopMic();
    else startMic();
  });

  // ---- WINDOW FOCUS, APPS, QUALITY PRESETS ----
  async function focusChrome() {
    try {
      await fetch("/_focus-chrome", { method: "POST" });
      toast("Chrome focused");
    } catch {}
  }
  focusBtn.addEventListener("click", focusChrome);
  document.getElementById("pc-app-focus").addEventListener("click", focusChrome);
  document.getElementById("pc-app-win").addEventListener("click", async () => {
    await fetch("/_toggle-window", { method: "POST" }).catch(() => {});
    toast("Toggled maximized / windowed");
  });
  document.getElementById("pc-app-newtab").addEventListener("click", async () => {
    await fetch("/_launch-app", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app: "newtab" }),
    }).catch(() => {});
    toast("Opened Start Page in Chrome");
  });
  document.getElementById("pc-app-restart").addEventListener("click", async () => {
    toast("Restarting Chrome...");
    await fetch("/_restart-chrome", { method: "POST" }).catch(() => {});
  });
  document.querySelectorAll(".pc-launch-btn").forEach((b) => {
    b.addEventListener("click", async () => {
      const app = b.getAttribute("data-app");
      await fetch("/_launch-app", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ app }),
      }).catch(() => {});
      toast("Launched " + b.textContent);
    });
  });

  const presets = {
    saver: { quality: "3", compression: "6", enable_webp: "true" },
    balanced: { quality: "6", compression: "2", enable_webp: "true" },
    crisp: { quality: "9", compression: "0", enable_webp: "true" },
  };
  function syncPresetUI() {
    let cur = "balanced";
    try { cur = localStorage.getItem("pc_quality_preset") || "balanced"; } catch {}
    document.querySelectorAll(".pc-qual-btn").forEach((b) => {
      b.classList.toggle("primary", b.getAttribute("data-preset") === cur);
    });
  }
  syncPresetUI();
  document.querySelectorAll(".pc-qual-btn").forEach((b) => {
    b.addEventListener("click", () => {
      const key = b.getAttribute("data-preset");
      const cfg = presets[key];
      if (!cfg) return;
      try {
        localStorage.setItem("quality", cfg.quality);
        localStorage.setItem("compression", cfg.compression);
        localStorage.setItem("enable_webp", cfg.enable_webp);
        localStorage.setItem("pc_quality_preset", key);
      } catch {}
      syncPresetUI();
      toast("Applying " + b.textContent + "...");
      setTimeout(() => location.reload(), 350);
    });
  });

  // ---- WALLPAPER CONTROLS (DESKTOP + LIVE NEW TAB) ----
  async function sendWallpaperFile(kind, file) {
    if (!file) return;
    toast("Uploading " + kind + " wallpaper...");
    try {
      const res = await fetch("/_wallpaper?kind=" + kind + "&name=" + encodeURIComponent(file.name), {
        method: "POST",
        headers: { "content-type": file.type || "application/octet-stream" },
        body: file,
      });
      if (res.ok) toast(kind === "desktop" ? "Desktop wallpaper updated" : "Live wallpaper updated");
      else toast("Wallpaper upload failed");
    } catch {
      toast("Wallpaper upload failed");
    }
  }
  async function sendWallpaperUrl(kind, url) {
    const clean = (url || "").trim();
    if (!clean) return;
    toast("Setting " + kind + " wallpaper...");
    try {
      const res = await fetch("/_wallpaper", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind, url: clean }),
      });
      if (res.ok) toast(kind === "desktop" ? "Desktop wallpaper updated" : "Live wallpaper updated");
      else toast("Could not fetch that URL");
    } catch {
      toast("Could not set wallpaper");
    }
  }

  const dwpFile = document.getElementById("pc-dwp-file");
  document.getElementById("pc-dwp-file-btn").addEventListener("click", () => dwpFile.click());
  dwpFile.addEventListener("change", () => { sendWallpaperFile("desktop", dwpFile.files[0]); dwpFile.value = ""; });
  document.getElementById("pc-dwp-url-btn").addEventListener("click", () => {
    sendWallpaperUrl("desktop", document.getElementById("pc-dwp-url").value);
  });
  document.getElementById("pc-dwp-clear-btn").addEventListener("click", async () => {
    await fetch("/_wallpaper?kind=desktop", { method: "DELETE" }).catch(() => {});
    toast("Desktop wallpaper reset");
  });

  const lwpFile = document.getElementById("pc-lwp-file");
  document.getElementById("pc-lwp-file-btn").addEventListener("click", () => lwpFile.click());
  lwpFile.addEventListener("change", () => { sendWallpaperFile("live", lwpFile.files[0]); lwpFile.value = ""; });
  document.getElementById("pc-lwp-url-btn").addEventListener("click", () => {
    sendWallpaperUrl("live", document.getElementById("pc-lwp-url").value);
  });
  document.getElementById("pc-lwp-open-btn").addEventListener("click", async () => {
    await fetch("/_launch-app", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app: "newtab" }),
    }).catch(() => {});
    toast("Opened Start Page in Chrome");
  });
  document.getElementById("pc-lwp-clear-btn").addEventListener("click", async () => {
    await fetch("/_wallpaper?kind=live", { method: "DELETE" }).catch(() => {});
    toast("Live wallpaper reset");
  });

  // ---- FALLBACK CLIPBOARD BRIDGE ----
  const clipArea = document.getElementById("pc-clip-text");
  document.getElementById("pc-clip-pull").addEventListener("click", async () => {
    try {
      const res = await fetch("/_clipboard", { cache: "no-store" });
      const data = await res.json();
      clipArea.value = data.text || "";
      toast("Pulled remote clipboard");
    } catch { toast("Clipboard pull failed"); }
  });
  document.getElementById("pc-clip-push").addEventListener("click", async () => {
    try {
      await fetch("/_clipboard", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: clipArea.value || "" }),
      });
      toast("Sent to remote clipboard (press Ctrl+V in Chrome)");
    } catch { toast("Clipboard send failed"); }
  });
  document.getElementById("pc-clip-copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(clipArea.value || "");
      toast("Copied to your device clipboard");
    } catch {
      clipArea.select();
      try { document.execCommand("copy"); toast("Copied to your device clipboard"); } catch {}
    }
  });

  // ---- LIVE SESSION HUD / STATS ----
  const sessionStart = Date.now();
  function fmtDur(sec) {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(s).padStart(2, "0");
    return h > 0 ? (h + ":" + mm + ":" + ss) : (mm + ":" + ss);
  }

  function applyPinHud(pinned) {
    miniHud.classList.toggle("show", pinned);
    pinHudChk.checked = pinned;
    try { localStorage.setItem("pc_pin_hud", pinned ? "1" : "0"); } catch {}
    if (pinned) pollStats();
  }
  try { applyPinHud(localStorage.getItem("pc_pin_hud") === "1"); } catch {}
  pinHudChk.addEventListener("change", () => applyPinHud(pinHudChk.checked));

  async function pollStats() {
    const tabSec = Math.floor((Date.now() - sessionStart) / 1000);
    document.getElementById("pc-stat-session").textContent = fmtDur(tabSec);
    try {
      const res = await fetch("/_stats", { cache: "no-store" });
      if (!res.ok) return;
      const st = await res.json();
      document.getElementById("pc-stat-cpu").textContent = st.cpuPct + "% (" + st.cpus + "c)";
      document.getElementById("pc-stat-cpu-bar").style.width = st.cpuPct + "%";
      document.getElementById("pc-stat-ram").textContent = st.memUsedMb + " / " + st.memTotalMb + " MB";
      document.getElementById("pc-stat-ram-bar").style.width = st.memPct + "%";
      document.getElementById("pc-stat-uptime").textContent = fmtDur(st.uptimeSec || 0);
      miniHud.textContent = st.cpuPct + "% | " + fmtDur(tabSec);
    } catch {}
  }
  setInterval(() => {
    const statsVisible = hubPanel.classList.contains("open") &&
      document.querySelector('[data-pc-panel="stats"]').classList.contains("active");
    if (statsVisible || pinHudChk.checked) pollStats();
  }, 3000);

  // ---- FULLSCREEN & COLLAPSE ----
  fsBtn.addEventListener("click", () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
    else document.exitFullscreen().catch(() => {});
  });
  document.addEventListener("fullscreenchange", () => {
    fsBtn.textContent = document.fullscreenElement ? "Exit" : "FS";
  });
  minBtn.addEventListener("click", () => {
    const collapsed = pill.classList.toggle("collapsed");
    if (collapsed) closeDrawers();
    minBtn.textContent = collapsed ? "+" : "-";
  });
})();
</script>
`;

function wsSendBinary(socket, buf) {
  if (socket.destroyed || !socket.writable || socket.writableLength > 262144) return;
  const len = buf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x82, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x82;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x82;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  socket.write(header);
  socket.write(buf);
}

function createWsFrameParser(onFrame) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        payloadLen = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + payloadLen) return;
      let payload = buf.subarray(offset + maskLen, offset + maskLen + payloadLen);
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        const out = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) out[i] = payload[i] ^ mask[i & 3];
        payload = out;
      }
      buf = buf.subarray(offset + maskLen + payloadLen);
      onFrame(opcode, payload);
    }
  };
}

function resolveDownloadPath(rawName) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawName);
  } catch {
    return null;
  }
  const safeName = path.basename(decoded);
  if (!safeName || safeName !== decoded || safeName.startsWith(".")) return null;
  const fullPath = path.resolve(DOWNLOADS_DIR, safeName);
  if (!fullPath.startsWith(DOWNLOADS_DIR + path.sep)) return null;
  return { safeName, fullPath };
}

function uniquePath(dir, rawName) {
  const clean = path.basename(String(rawName || "upload.bin")).replace(/[\x00-\x1f/\\]/g, "_");
  const safe = clean && !clean.startsWith(".") ? clean : "upload.bin";
  const parsed = path.parse(safe);
  let candidate = path.join(dir, safe);
  let idx = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${parsed.name} (${idx})${parsed.ext}`);
    idx++;
  }
  return candidate;
}

function readJsonBody(req, limitBytes = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > limitBytes) {
        req.destroy();
        reject(new Error("Body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function streamRequestToFile(req, destPath, maxBytes) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(destPath);
    let total = 0;
    let failed = false;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        out.destroy();
        try { fs.unlinkSync(destPath); } catch {}
        reject(new Error("File too large"));
      }
    });
    req.pipe(out);
    out.on("finish", () => { if (!failed) resolve(total); });
    out.on("error", (err) => {
      failed = true;
      try { fs.unlinkSync(destPath); } catch {}
      reject(err);
    });
    req.on("error", (err) => {
      failed = true;
      out.destroy();
      try { fs.unlinkSync(destPath); } catch {}
      reject(err);
    });
  });
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
  const urlPath = parsedUrl.pathname;

  // Built-in Live Wallpaper Start Page for remote Chrome
  if (urlPath === "/_newtab" && req.method === "GET") {
    const html = buildNewTabHtml();
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
    return;
  }

  // UI State sync (theme)
  if (urlPath === "/_ui-state" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const allowedThemes = new Set(["kawaii", "mature", "snow", "oled", "emerald"]);
      const patch = {};
      if (body.theme && allowedThemes.has(body.theme)) patch.theme = body.theme;
      writeUiState(patch);
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end('{"ok":false}');
    }
    return;
  }

  // Live System Stats HUD
  if (urlPath === "/_stats" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(getSystemStats()));
    return;
  }

  // Two-way File Upload into ~/Downloads
  if (urlPath === "/_upload" && req.method === "POST") {
    const rawName = parsedUrl.searchParams.get("name") || "upload.bin";
    const dest = uniquePath(DOWNLOADS_DIR, rawName);
    try {
      const size = await streamRequestToFile(req, dest, 250 * 1024 * 1024);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ ok: true, name: path.basename(dest), size }));
    } catch {
      if (!res.headersSent) res.writeHead(413, { "content-type": "application/json" });
      res.end('{"ok":false}');
    }
    return;
  }

  // Serve saved wallpaper files (supports HTTP Range for MP4/WebM looping)
  if ((urlPath === "/_wallpaper-file/live" || urlPath === "/_wallpaper-file/desktop") && req.method === "GET") {
    const prefix = urlPath.endsWith("/live") ? "live-wallpaper" : "desktop-wallpaper";
    const found = findMediaFile(prefix);
    if (!found) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("No wallpaper");
      return;
    }
    const st = fs.statSync(found.full);
    const mime = mimeFromExt(path.extname(found.name));
    const range = req.headers.range;
    if (range) {
      const m = range.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(st.size - 1, Number(m[2])) : st.size - 1;
        res.writeHead(206, {
          "content-type": mime,
          "content-range": `bytes ${start}-${end}/${st.size}`,
          "accept-ranges": "bytes",
          "content-length": String(end - start + 1),
          "cache-control": "no-store",
        });
        fs.createReadStream(found.full, { start, end }).pipe(res);
        return;
      }
    }
    res.writeHead(200, {
      "content-type": mime,
      "content-length": String(st.size),
      "accept-ranges": "bytes",
      "cache-control": "no-store",
    });
    fs.createReadStream(found.full).pipe(res);
    return;
  }

  // Set or Reset Desktop / Live Wallpaper
  if (urlPath === "/_wallpaper") {
    if (req.method === "DELETE") {
      const kind = parsedUrl.searchParams.get("kind") === "live" ? "live" : "desktop";
      if (kind === "desktop") {
        removeMediaFiles("desktop-wallpaper");
        writeUiState({ desktopWallpaper: null });
        spawn("xsetroot", ["-solid", "#0e0f12"], { env: { ...process.env, DISPLAY: ":20" }, stdio: "ignore" });
      } else {
        removeMediaFiles("live-wallpaper");
        writeUiState({ liveWallpaper: null, liveWallpaperUrl: "" });
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
      return;
    }
    if (req.method === "POST") {
      const ct = String(req.headers["content-type"] || "").toLowerCase();
      if (ct.includes("application/json")) {
        try {
          const body = await readJsonBody(req);
          const kind = body.kind === "live" ? "live" : "desktop";
          const targetUrl = String(body.url || "").trim();
          if (!/^https?:\/\//i.test(targetUrl)) throw new Error("Invalid URL");

          if (kind === "live") {
            removeMediaFiles("live-wallpaper");
            writeUiState({ liveWallpaper: null, liveWallpaperUrl: targetUrl });
            res.writeHead(200, { "content-type": "application/json" });
            res.end('{"ok":true}');
            return;
          }
          // Desktop wallpaper must be downloaded locally for feh
          const resp = await fetch(targetUrl);
          if (!resp.ok) throw new Error("Fetch failed");
          const arr = Buffer.from(await resp.arrayBuffer());
          if (arr.length > 25 * 1024 * 1024) throw new Error("Too large");
          const ext = extFromNameOrMime(targetUrl.split("?")[0], resp.headers.get("content-type"));
          removeMediaFiles("desktop-wallpaper");
          const dest = path.join(DATA_DIR, "desktop-wallpaper" + ext);
          fs.writeFileSync(dest, arr);
          writeUiState({ desktopWallpaper: path.basename(dest) });
          applyDesktopWallpaper(dest);
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"ok":true}');
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end('{"ok":false}');
        }
        return;
      } else {
        const kind = parsedUrl.searchParams.get("kind") === "live" ? "live" : "desktop";
        const rawName = parsedUrl.searchParams.get("name") || "wallpaper.png";
        const ext = extFromNameOrMime(rawName, ct);
        const prefix = kind === "live" ? "live-wallpaper" : "desktop-wallpaper";
        removeMediaFiles(prefix);
        const dest = path.join(DATA_DIR, prefix + ext);
        try {
          await streamRequestToFile(req, dest, kind === "live" ? 80 * 1024 * 1024 : 25 * 1024 * 1024);
          if (kind === "desktop") {
            writeUiState({ desktopWallpaper: path.basename(dest) });
            applyDesktopWallpaper(dest);
          } else {
            writeUiState({ liveWallpaper: path.basename(dest), liveWallpaperUrl: "" });
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"ok":true}');
        } catch {
          if (!res.headersSent) res.writeHead(413, { "content-type": "application/json" });
          res.end('{"ok":false}');
        }
        return;
      }
    }
  }

  // Fallback X11 Clipboard Bridge
  if (urlPath === "/_clipboard") {
    if (req.method === "GET") {
      execFile("xclip", ["-o", "-selection", "clipboard"], { env: { ...process.env, DISPLAY: ":20" }, timeout: 2000 }, (err, stdout) => {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ text: err ? "" : String(stdout || "") }));
      });
      return;
    }
    if (req.method === "POST") {
      try {
        const body = await readJsonBody(req, 262144);
        const text = String(body.text || "");
        const proc = spawn("xclip", ["-i", "-selection", "clipboard"], {
          env: { ...process.env, DISPLAY: ":20" },
          stdio: ["pipe", "ignore", "ignore"],
        });
        proc.stdin.end(text, "utf8");
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end('{"ok":false}');
      }
      return;
    }
  }

  // Unminimize & Focus Chrome without restarting
  if (urlPath === "/_focus-chrome" && req.method === "POST") {
    spawn("bash", ["-lc", 'DISPLAY=:20 wmctrl -xa google-chrome || DISPLAY=:20 xdotool search --class chrome windowactivate --sync'], {
      stdio: "ignore",
    });
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end('{"ok":true}');
    return;
  }

  // Toggle Chrome Maximized / Windowed (lets you view desktop wallpaper)
  if (urlPath === "/_toggle-window" && req.method === "POST") {
    spawn("bash", ["-lc", 'DISPLAY=:20 wmctrl -xa google-chrome; DISPLAY=:20 wmctrl -r :ACTIVE: -b toggle,maximized_vert,maximized_horz'], {
      stdio: "ignore",
    });
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end('{"ok":true}');
    return;
  }

  // Mini App Drawer Launcher
  if (urlPath === "/_launch-app" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const env = { ...process.env, DISPLAY: ":20", PULSE_SINK: "virtual_speaker", PULSE_SOURCE: "virtual_mic" };
      if (body.app === "files") {
        spawn("pcmanfm", [DOWNLOADS_DIR], { env, detached: true, stdio: "ignore" }).unref();
      } else if (body.app === "notepad") {
        spawn("mousepad", [], { env, detached: true, stdio: "ignore" }).unref();
      } else if (body.app === "terminal") {
        spawn("lxterminal", [], { env, detached: true, stdio: "ignore" }).unref();
      } else if (body.app === "newtab") {
        spawn(CHROME_BIN, [`--user-data-dir=${PROFILE_DIR}`, `http://127.0.0.1:${PUBLIC_PORT}/_newtab`], {
          env, detached: true, stdio: "ignore",
        }).unref();
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end('{"ok":false}');
    }
    return;
  }

  // Downloads list
  if (urlPath === "/_downloads" && req.method === "GET") {
    try {
      const entries = fs.readdirSync(DOWNLOADS_DIR);
      const files = [];
      for (const name of entries) {
        if (name.startsWith(".") || name.endsWith(".crdownload") || name.endsWith(".tmp")) continue;
        const full = path.join(DOWNLOADS_DIR, name);
        try {
          const st = fs.statSync(full);
          if (st.isFile()) files.push({ name, size: st.size, mtime: st.mtimeMs });
        } catch {}
      }
      files.sort((a, b) => b.mtime - a.mtime);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(files));
    } catch {
      res.writeHead(500, { "content-type": "application/json" });
      res.end("[]");
    }
    return;
  }

  if (urlPath.startsWith("/_downloads/")) {
    const target = resolveDownloadPath(urlPath.slice("/_downloads/".length));
    if (!target || !fs.existsSync(target.fullPath)) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found");
      return;
    }
    if (req.method === "DELETE") {
      try {
        fs.unlinkSync(target.fullPath);
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      } catch {
        res.writeHead(500, { "content-type": "application/json" });
        res.end('{"ok":false}');
      }
      return;
    }
    if (req.method === "GET") {
      try {
        const st = fs.statSync(target.fullPath);
        if (!st.isFile()) {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("Not found");
          return;
        }
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(st.size),
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(target.safeName)}`,
          "cache-control": "no-store",
        });
        fs.createReadStream(target.fullPath).pipe(res);
      } catch {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("Read error");
      }
      return;
    }
  }

  if (urlPath === "/_restart-chrome" && req.method === "POST") {
    spawn("pkill", ["-f", "kasm-profile"], { stdio: "ignore" });
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end('{"ok":true}');
    return;
  }

  // Proxy everything else to KasmVNC and inject QoL overlay into index.html
  const wantsHtml = urlPath === "/" || urlPath === "/index.html";
  const headers = { ...req.headers };
  if (wantsHtml) headers["accept-encoding"] = "identity";

  const proxyReq = http.request(
    { host: "127.0.0.1", port: KASM_PORT, path: req.url, method: req.method, headers },
    (proxyRes) => {
      const contentType = String(proxyRes.headers["content-type"] || "");
      if (wantsHtml && contentType.includes("text/html")) {
        const chunks = [];
        proxyRes.on("data", (c) => chunks.push(c));
        proxyRes.on("end", () => {
          let raw = Buffer.concat(chunks);
          if (proxyRes.headers["content-encoding"] === "gzip") {
            try { raw = zlib.gunzipSync(raw); } catch {}
          }
          let html = raw.toString("utf8");
          if (/<head[^>]*>/i.test(html)) {
            html = html.replace(/<head[^>]*>/i, (m) => m + HEAD_SEED_SNIPPET);
          } else {
            html = HEAD_SEED_SNIPPET + html;
          }
          if (html.includes("</body>")) {
            html = html.replace("</body>", OVERLAY_SNIPPET + "</body>");
          } else {
            html += OVERLAY_SNIPPET;
          }
          const outHeaders = { ...proxyRes.headers };
          delete outHeaders["content-encoding"];
          delete outHeaders["transfer-encoding"];
          outHeaders["content-length"] = String(Buffer.byteLength(html));
          outHeaders["cache-control"] = "no-store";
          res.writeHead(proxyRes.statusCode || 200, outHeaders);
          res.end(html);
        });
      } else {
        res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
        proxyRes.pipe(res);
      }
    }
  );

  proxyReq.on("error", () => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
    res.end("Waiting for KasmVNC...");
  });

  req.pipe(proxyReq);
});

server.on("upgrade", (req, socket, head) => {
  socket.setNoDelay(true);
  const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
  const urlPath = parsedUrl.pathname;

  // Opus Audio Output WebSocket (Stereo 160k or Mono 64k)
  if (urlPath === "/_audio-ws") {
    const key = req.headers["sec-websocket-key"];
    if (!key) { socket.destroy(); return; }
    const accept = crypto
      .createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");

    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    if (activeAudioCleanup) activeAudioCleanup();

    const mono = parsedUrl.searchParams.get("mode") === "mono";
    const ff = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel", "error",
        "-probesize", "32",
        "-analyzeduration", "0",
        "-fflags", "nobuffer",
        "-f", "pulse",
        "-channels", mono ? "1" : "2",
        "-sample_rate", "48000",
        "-fragment_size", "8192",
        "-i", "virtual_speaker.monitor",
        "-ac", mono ? "1" : "2",
        "-ar", "48000",
        "-c:a", "libopus",
        "-b:a", mono ? "64k" : "160k",
        "-vbr", "on",
        "-application", mono ? "voip" : "audio",
        "-frame_duration", "20",
        "-flush_packets", "1",
        "-f", "webm",
        "-live", "1",
        "-cluster_time_limit", "150",
        "-cluster_size_limit", "16384",
        "pipe:1",
      ],
      {
        env: { ...process.env, PULSE_LATENCY_MSEC: "60" },
        stdio: ["ignore", "pipe", "ignore"],
      }
    );

    ff.stdout.on("data", (chunk) => wsSendBinary(socket, chunk));

    socket.on("data", (buf) => {
      if (!buf.length) return;
      const opcode = buf[0] & 0x0f;
      if (opcode === 0x08) socket.end();
      else if (opcode === 0x09) socket.write(Buffer.from([0x8a, 0x00]));
    });

    const replaceAudio = () => {
      try { ff.kill("SIGKILL"); } catch {}
      if (!socket.destroyed && socket.writable) {
        try { socket.end(Buffer.from([0x88, 0x02, 0x0f, 0xa0])); } catch {}
      }
    };
    const killAudio = () => {
      try { ff.kill("SIGKILL"); } catch {}
      if (activeAudioCleanup === replaceAudio) activeAudioCleanup = null;
    };
    activeAudioCleanup = replaceAudio;

    socket.on("close", killAudio);
    socket.on("error", killAudio);
    ff.on("exit", () => { if (!socket.destroyed) socket.destroy(); });
    return;
  }

  // Microphone Input Passthrough WebSocket -> PulseAudio virtual_mic_sink
  if (urlPath === "/_mic-ws") {
    const key = req.headers["sec-websocket-key"];
    if (!key) { socket.destroy(); return; }
    const accept = crypto
      .createHash("sha1")
      .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");

    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    if (activeMicCleanup) activeMicCleanup();

    const pacat = spawn(
      "pacat",
      [
        "-d", "virtual_mic_sink",
        "--format=s16le",
        "--rate=48000",
        "--channels=1",
        "--raw",
        "--latency-msec=40",
      ],
      { stdio: ["pipe", "ignore", "ignore"] }
    );

    const parse = createWsFrameParser((opcode, payload) => {
      if (opcode === 0x02 && pacat.stdin.writable && payload.length) {
        pacat.stdin.write(payload);
      } else if (opcode === 0x08) {
        socket.end();
      } else if (opcode === 0x09) {
        socket.write(Buffer.from([0x8a, 0x00]));
      }
    });

    if (head && head.length) parse(head);
    socket.on("data", parse);

    const stopMic = () => {
      try { pacat.kill("SIGKILL"); } catch {}
      if (activeMicCleanup === stopMic) activeMicCleanup = null;
      if (!socket.destroyed) socket.destroy();
    };
    activeMicCleanup = stopMic;

    socket.on("close", stopMic);
    socket.on("error", stopMic);
    pacat.on("exit", () => { if (!socket.destroyed) socket.destroy(); });
    return;
  }

  // Standard KasmVNC WebSocket proxy
  const upstream = net.connect(KASM_PORT, "127.0.0.1", () => {
    upstream.setNoDelay(true);
    let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    }
    raw += "\r\n";
    upstream.write(raw);
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });

  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
  upstream.on("close", () => socket.destroy());
  socket.on("close", () => upstream.destroy());
});

server.listen(PUBLIC_PORT, "0.0.0.0", () => {
  console.log(`Private Chromium VIP v2.1 gateway ready on port ${PUBLIC_PORT}`);
});
