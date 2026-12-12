#!/usr/bin/env node
/**
 * mcp-hand 自动更新器（零依赖）
 *
 * 用法：
 *   node updater.mjs            检查并更新（默认）
 *   node updater.mjs --check    只检查，不写入
 *   node updater.mjs --force    忽略版本号，强制同步一次
 *   node updater.mjs --quiet    静默（只输出关键行）
 *
 * 退出码：0 = 已是最新 / 检查失败；10 = 已更新，需要重启 daemon
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const REPO = "MCJF28/mcp-hand";
const BRANCH = "main";
const CUSTOM_MIRROR = String(process.env.HAND_UPDATE_MIRROR || "").trim().replace(/\/+$/, "");
const RAW_BASES = [
  ...(CUSTOM_MIRROR ? [`${CUSTOM_MIRROR}/`] : []),
  `https://raw.githubusercontent.com/${REPO}/${BRANCH}/`,
  `https://cdn.jsdelivr.net/gh/${REPO}@${BRANCH}/`,
  `https://gh-proxy.com/https://raw.githubusercontent.com/${REPO}/${BRANCH}/`
];
/** 需要同步的文件；hand.config.json / .hand / .runtime / node_modules 永远不动 */
const FILES = [
  "package.json",
  "README.md",
  "hand.config.example.json",
  "start.cmd",
  "start.sh",
  "client/daemon.mjs",
  "client/review-engine.mjs",
  "client/reviewer.mjs",
  "client/ui.html",
  "worker/worker.mjs",
  "worker/oauth.mjs",
  "worker/admin.mjs",
  "worker/wrangler.toml"
];
const STATE = path.join(ROOT, ".update-state.json");
const TMP = path.join(ROOT, ".update-tmp");
const BACKUP_ROOT = path.join(ROOT, ".backup");
const RELAY = "https://gemini.mcjf.site";

const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const force = args.includes("--force");
const quiet = args.includes("--quiet");
const say = (s) => { if (!quiet || /更新|失败|错误|最新|→/.test(s)) console.log(s); };

function readLocalVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version || "0.0.0"; }
  catch { return "0.0.0"; }
}
function cmp(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
async function fetchText(rel, timeoutMs = 15000) {
  let lastErr = "";
  for (const base of RAW_BASES) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(new Error("timeout")), timeoutMs);
    try {
      const res = await fetch(base + rel, { signal: ac.signal, headers: { "cache-control": "no-cache" } });
      clearTimeout(t);
      if (!res.ok) { lastErr = `${base} HTTP ${res.status}`; continue; }
      const text = await res.text();
      if (!text || (rel.endsWith(".json") && !text.trim().startsWith("{"))) { lastErr = `${base} empty/invalid`; continue; }
      return { text, base };
    } catch (e) {
      clearTimeout(t);
      lastErr = `${base} ${e.message}`;
    }
  }
  throw new Error(`所有源都失败：${lastErr}`);
}
/** 给 start.cmd 注入自更新钩子（幂等；上游覆盖后会自动补回） */
function patchStart() {
  const p = path.join(ROOT, "start.cmd");
  if (!fs.existsSync(p)) return;
  let s = fs.readFileSync(p, "utf8");
  if (s.includes("REM mcp-hand-autoupdate")) return;
  const anchor = "echo ==================================================";
  const idx = s.indexOf(anchor);
  if (idx < 0) return;
  const eol = s.includes("\r\n") ? "\r\n" : "\n";
  const block = [
    "REM mcp-hand-autoupdate",
    'if /i not "%HAND_NO_UPDATE%"=="1" (',
    '  if exist "updater.mjs" (',
    '    call "%NODE_EXE%" "updater.mjs"',
    "    if errorlevel 10 echo [update] updated, starting new version...",
    "  )",
    ")",
    ""
  ].join(eol) + eol;
  s = s.slice(0, idx) + block + s.slice(idx);
  fs.writeFileSync(p, s);
  say("[update] 已在 start.cmd 注入自更新钩子");
}

/** 上游常忘记改 daemon.mjs 里的 VERSION 常量，这里按 package.json 校正（幂等） */
function syncVersionConst() {
  const dp = path.join(ROOT, "client", "daemon.mjs");
  if (!fs.existsSync(dp)) return;
  const want = readLocalVersion();
  let s = fs.readFileSync(dp, "utf8");
  const re = /const VERSION = "[^"]*";/;
  if (!re.test(s)) return;
  const cur = s.match(re)[0];
  const next = `const VERSION = "${want}";`;
  if (cur === next) return;
  s = s.replace(re, next);
  fs.writeFileSync(dp, s);
  say(`[update] daemon.mjs VERSION 已校正为 ${want}`);
}

function saveState(patch) {
  let old = {};
  try { old = JSON.parse(fs.readFileSync(STATE, "utf8")); } catch {}
  fs.writeFileSync(STATE, JSON.stringify({ ...old, ...patch }, null, 2));
}

/** 拉取"每个版本改了什么"，供控制台弹窗与 AI 转述 */
async function pullChangelog() {
  const norm = (j) => {
    const list = Array.isArray(j) ? j : (j && j.entries) || [];
    return list
      .filter((e) => e && e.version)
      .map((e) => ({ version: String(e.version), notes: Array.isArray(e.notes) ? e.notes.map(String) : [] }));
  };
  try {
    const r = await fetch(`${RELAY}/changelog`, { signal: AbortSignal.timeout(8000) });
    if (r.ok) {
      const list = norm(await r.json());
      if (list.length) return list;
    }
  } catch {}
  for (const rel of ["CHANGELOG.json", "changelog.json"]) {
    let t = null;
    try { t = (await fetchText(rel, 10000)).text; } catch {}
    if (!t) continue;
    try {
      const list = norm(JSON.parse(t));
      if (list.length) return list;
    } catch {}
  }
  return [];
}

/** 本地功能补丁：daemon 暴露版本/更新信息 + 一键更新路由 + 控制台弹窗（幂等，每次更新后重放） */
function applyPatches() {
  const daemonPath = path.join(ROOT, "client", "daemon.mjs");
  const guardSrc = path.join(ROOT, "client", "patch-update-guard.txt");
  const routeSrc = path.join(ROOT, "client", "patch-update-route.txt");
  const toolSrc = path.join(ROOT, "client", "patch-update-tool.txt");

  if (fs.existsSync(daemonPath)) {
    let s = fs.readFileSync(daemonPath, "utf8");
    const orig = s;
    let touched = false;

    if (!s.includes("mcp-hand-local-patch:update-guard") && fs.existsSync(guardSrc)) {
      const anchor = /const VERSION = "[^"]*";/;
      if (anchor.test(s)) {
        s = s.replace(anchor, (m) => m + "\n" + fs.readFileSync(guardSrc, "utf8").trimEnd());
        touched = true;
      }
    }

    if (!s.includes("mcp-hand-local-patch:update-route") && fs.existsSync(routeSrc)) {
      const anchorRoute = '  if (p === "/api/state" && req.method === "GET") {';
      if (s.includes(anchorRoute)) {
        s = s.replace(anchorRoute, fs.readFileSync(routeSrc, "utf8").trimEnd() + "\n\n" + anchorRoute);
        touched = true;
      }
    }

    if (!s.includes("mcp-hand-local-patch:update-tool") && fs.existsSync(toolSrc)) {
      const anchorTool = '    if (tool === "hand_confirm") {';
      if (s.includes(anchorTool)) {
        s = s.replace(anchorTool, fs.readFileSync(toolSrc, "utf8").trimEnd() + "\n\n" + anchorTool);
        touched = true;
      }
    }
    const targets = [
      ["          version: VERSION,\n          host: os.hostname(),", "          version: VERSION,\n          ...updateInfo(),\n          host: os.hostname(),"],
      ["          version: VERSION,\n          connected: wsConnected,", "          version: VERSION,\n          ...updateInfo(),\n          connected: wsConnected,"]
    ];
    for (const pair of targets) {
      if (s.includes(pair[0])) { s = s.replace(pair[0], pair[1]); touched = true; }
    }

    const pingFrom = "      }, 25000);";
    const pingTo = "      }, 90000); // mcp-hand-local-patch:ping-gap";
    if (s.includes(pingFrom)) { s = s.replace(pingFrom, pingTo); touched = true; }
    if (touched && s !== orig) {
      fs.writeFileSync(daemonPath, s);
      say("[update] 已重放 daemon 补丁（版本信息 + 一键更新）");
    }
  }

  const up = path.join(ROOT, "client", "ui.html");
  const snip = path.join(ROOT, "client", "update-banner.snippet.html");
  if (fs.existsSync(up) && fs.existsSync(snip)) {
    const orig = fs.readFileSync(up, "utf8");
    const block = fs.readFileSync(snip, "utf8").trimEnd();
    let s = orig;
    if (s.includes("mcp-hand-local-patch:update-banner")) {
      s = s.replace(/<!-- >>> mcp-hand-local-patch:update-banner[\s\S]*?<!-- <<< mcp-hand-local-patch:update-banner -->/, block);
    } else if (s.includes("</body>")) {
      s = s.replace("</body>", block + "\n</body>");
    }
    if (s !== orig) {
      fs.writeFileSync(up, s);
      say("[update] 已重放控制台更新/公告弹窗");
    }
  }
}
(async () => {
  const local = readLocalVersion();
  say(`[update] 本地版本 ${local}，检查 ${REPO}@${BRANCH} ...`);

  let remotePkg;
  try { remotePkg = JSON.parse((await fetchText("package.json")).text); }
  catch (e) {
    say(`[update] 检查失败（网络）：${e.message}`);
    saveState({ lastCheck: new Date().toISOString(), lastError: e.message });
    process.exit(0);
  }
  const remote = remotePkg.version || "0.0.0";
  saveState({ lastCheck: new Date().toISOString(), remoteVersion: remote, localVersion: local });
  try {
    const cl = await pullChangelog();
    if (cl && cl.length) saveState({ changelog: cl });
  } catch {}

  if (!force && cmp(remote, local) <= 0) {
    say(`[update] 已是最新（${local}）`);
    patchStart();
    syncVersionConst();
    applyPatches();
    process.exit(0);
  }
  say(`[update] 发现新版本 ${local} → ${remote}${checkOnly ? "（仅检查）" : ""}`);
  if (checkOnly) process.exit(0);

  // 1) 先全部下载到临时目录
  fs.rmSync(TMP, { recursive: true, force: true });
  const okFiles = [];
  for (const rel of FILES) {
    const dest = path.join(TMP, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try {
      const { text } = await fetchText(rel);
      fs.writeFileSync(dest, text);
      okFiles.push(rel);
    } catch (e) {
      say(`[update] 跳过 ${rel}：${e.message}`);
    }
  }
  // 关键文件必须齐全，否则整体放弃
  const must = ["package.json", "client/daemon.mjs", "client/ui.html"];
  const missing = must.filter((f) => !fs.existsSync(path.join(TMP, f)));
  if (missing.length) {
    say(`[update] 关键文件缺失（${missing.join(",")}），已中止，未改动任何文件`);
    fs.rmSync(TMP, { recursive: true, force: true });
    process.exit(0);
  }

  // 2) 备份当前版本
  const bk = path.join(BACKUP_ROOT, local);
  fs.mkdirSync(bk, { recursive: true });
  for (const rel of okFiles) {
    const src = path.join(ROOT, rel);
    if (fs.existsSync(src)) {
      const dst = path.join(bk, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }

  // 3) 覆盖
  for (const rel of okFiles) {
    const src = path.join(TMP, rel);
    const dst = path.join(ROOT, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  saveState({ lastUpdate: new Date().toISOString(), localVersion: remote, backup: bk });
  patchStart();
  syncVersionConst();
  applyPatches();
  say(`[update] 已更新到 ${remote}，旧版备份在 ${bk}`);
  say("[update] 需要重启 daemon 才能生效");
  process.exit(10);
})().catch((e) => { say(`[update] 异常：${e.message}`); process.exit(0); });
