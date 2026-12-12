/**
 * gemini-hand-open · 多租户 Cloudflare Worker + Durable Object 中继
 *
 * 支持两种模式：
 *   1. 公共多租户中继：任意用户无需部署 Worker，本地生成 deviceId / agentKey / mcpToken 即可直连
 *      - 本机反连：wss://<host>/u/<deviceId>/agent?key=<agentKey>&mcp_token=<mcpToken>
 *      - 专属 MCP：https://<host>/u/<deviceId>/mcp?token=<mcpToken>（或 Authorization: Bearer <mcpToken>）
 *      - 在线状态：GET https://<host>/u/<deviceId>/status
 *   2. 自托管模式：用户运行 `npx wrangler deploy` 部署到自己的 Cloudflare 账号即可完全掌控。
 *
 * 安全设计：
 *   - 首次连接某个 deviceId 时，Durable Object 持久化锁定 agentKey 与 mcpToken 的 SHA-256 哈希，防止他人抢占房间。
 *   - 云端零内容落盘，不存用户文件、不存用户自动审核 API Key。
 */

import { ACCESS_SECONDS, handleOAuth, mcpResourcePath, OAuthRecords, randomHex, resourceMetadataUrl, sha256Hex } from "./oauth.mjs";
import { buildAdminDashboardPage, buildAdminLoginPage, buildLandingPage, handleAdminDoRequest } from "./admin.mjs";

const VERSION = "1.0.14";
const PROTOCOL = "2025-11-25";
const SERVER_NAME = "mcp-hand";
const INSTRUCTIONS = "mcp-hand 提供本机工作区文件、Git 与受控终端能力。首次操作前请先调用 ws_info 查看允许的工作区路径与安全策略；遇到 needs_confirmation 时不要在第一次返回时就停下来，应每 5 秒调用 hand_confirm(action_id) 轮询，累计约 30 秒；30 秒仍未通过就怀疑这条指令在人工看来属于危险操作，改用更小粒度、意图更清晰的写法（绝对路径、一次一件事、删除走回收站、拆步骤），并在 reason 里写清影响范围；仍无结果再停下来向用户说明在等哪一步，不要空转、不要换命令绕过审批。\n\n【版本自检】本次会话第一次调用 ws_info 或 hand_status 时，务必读取返回中的 version、latest_version、update_available、latest_changelog、update_reason 这几个字段。若 update_available 为 true，说明本机版本落后于最新版本，你必须在回复里明确告知用户“当前版本 x，最新版本 y”，并用 latest_changelog（或 update_reason）讲清楚这次更新改了什么、为什么值得更新，然后询问是否需要更新；只报版本号不说原因是不合格的。用户可以选择不更新，不要代替用户决定，也不要擅自执行更新。若 update_available 为 false，则只需记住当前已是最新，不必打扰用户。\n\n【更新执行】用户同意更新后，调用 hand_update(confirm=true) 执行；它会在后台运行更新脚本，daemon 随后自动重启重连。调用后等约 20~40 秒用 hand_status 复查 version，确认已变成新版本再回复用户。用户拒绝更新时不要调用该工具，也不要假装已经更新。";

const TOOLS = [
  { name: "probe_echo", description: "原样返回 msg，链路连通性探针。", inputSchema: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] } },
  { name: "probe_sleep", description: "阻塞 sec 秒（上限 60s），用于等待审批轮询。", inputSchema: { type: "object", properties: { sec: { type: "number" } }, required: ["sec"] } },
  { name: "ws_info", description: "返回本机工作区边界（允许目录、读写模式、安全档位、系统 shell），以及版本信息 version / latest_version / update_available。", inputSchema: { type: "object", properties: {} } },
  { name: "hand_status", description: "返回本机 daemon 在线状态、版本、是否有新版本（latest_version / update_available）、待审批列表与任务进度。", inputSchema: { type: "object", properties: {} } },
  { name: "hand_update", description: "把本机 daemon 更新到最新版本（需先征得用户同意）。不带 confirm 只返回版本差异与更新说明；confirm=true 才真正执行更新并重启 daemon。", inputSchema: { type: "object", properties: { confirm: { type: "boolean", description: "用户已同意更新时传 true" } } } },
  { name: "hand_confirm", description: "查询挂起操作的审批结果（sh_run / fs_delete 返回 needs_confirmation 后调用）。", inputSchema: { type: "object", properties: { action_id: { type: "string" } }, required: ["action_id"] } },
  { name: "fs_list", description: "列出目录内容（自动跳过 node_modules 与 .git）。", inputSchema: { type: "object", properties: { path: { type: "string" }, depth: { type: "number" } } } },
  { name: "fs_read", description: "读取工作区内文本文件，默认带行号，支持 offset/limit 分段续读。", inputSchema: { type: "object", properties: { path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" }, raw: { type: "boolean" } }, required: ["path"] } },
  { name: "fs_write", description: "整写或新建文件（覆盖已存在文件前自动快照，需提供 expected_sha256 防冲突）。", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, expected_sha256: { type: "string" } }, required: ["path", "content"] } },
  { name: "fs_edit", description: "精确字符串替换（写前自动快照）。", inputSchema: { type: "object", properties: { path: { type: "string" }, old: { type: "string" }, new: { type: "string" }, all: { type: "boolean" } }, required: ["path", "old", "new"] } },
  { name: "fs_delete", description: "删除文件或目录（移入回收站 .hand/trash，不直接永久删除）。", inputSchema: { type: "object", properties: { path: { type: "string" }, recursive: { type: "boolean" }, reason: { type: "string" } }, required: ["path"] } },
  { name: "fs_image", description: "读取工作区内图片（png/jpg/webp/gif，≤2MB）并以图像内容回传。", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "ws_grep", description: "在指定目录内正则搜索文件内容，最多返回 80 条匹配。", inputSchema: { type: "object", properties: { pattern: { type: "string" }, cwd: { type: "string" }, glob: { type: "string" }, ignore_case: { type: "boolean" } }, required: ["pattern"] } },
  { name: "sh_run", description: "在工作区内执行终端命令（白名单或 AI 自动审核通过直接运行，高风险命令挂起等待人工审批；支持 background=true 启动后台长任务）。", inputSchema: { type: "object", properties: { command: { type: "string" }, cwd: { type: "string" }, reason: { type: "string" }, timeout_ms: { type: "number" }, background: { type: "boolean" } }, required: ["command", "reason"] } },
  { name: "sh_job_list", description: "列出正在后台运行或已结束的长驻终端任务（如开发服务器、watch 构建）。", inputSchema: { type: "object", properties: {} } },
  { name: "sh_job_output", description: "读取指定后台任务的实时输出日志与运行状态。", inputSchema: { type: "object", properties: { job_id: { type: "string" }, tail: { type: "number" } }, required: ["job_id"] } },
  { name: "git_status", description: "查看工作区 Git 分支与改动文件清单。", inputSchema: { type: "object", properties: { cwd: { type: "string" } } } },
  { name: "git_diff", description: "查看 Git diff（上限 60KB）。", inputSchema: { type: "object", properties: { cwd: { type: "string" }, path: { type: "string" }, staged: { type: "boolean" } } } },
  { name: "git_log", description: "查看最近 Git 提交记录。", inputSchema: { type: "object", properties: { cwd: { type: "string" }, n: { type: "number" } } } },
  { name: "git_branch", description: "查看、创建或切换 Git 分支（创建或切换分支会走安全审核）。", inputSchema: { type: "object", properties: { cwd: { type: "string" }, create: { type: "string" }, checkout: { type: "string" } } } },
  { name: "git_commit", description: "执行 Git 提交（可选 add_all=true 先暂存全部改动，会走安全审核）。", inputSchema: { type: "object", properties: { cwd: { type: "string" }, message: { type: "string" }, add_all: { type: "boolean" } }, required: ["message"] } },
  { name: "ctl_report", description: "向用户本地 Web 控制台报备当前执行进度。", inputSchema: { type: "object", properties: { text: { type: "string" }, title: { type: "string" } }, required: ["text"] } },
  { name: "ctl_ask_user", description: "在本地控制台 A 区弹出提问卡片，向用户发起交互式提问或选项确认（随后通过 hand_confirm 读取回复）。", inputSchema: { type: "object", properties: { question: { type: "string" }, options: { type: "array", items: { type: "string" } }, title: { type: "string" } }, required: ["question"] } },
  { name: "ctl_todo", description: "更新本地 Web 控制台的任务清单。", inputSchema: { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { text: { type: "string" }, status: { type: "string", enum: ["pending", "in_progress", "done"] } }, required: ["text", "status"] } } }, required: ["items"] } }
];

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
  "access-control-allow-headers": "content-type,authorization,mcp-session-id,mcp-protocol-version,accept",
  "access-control-expose-headers": "mcp-session-id,mcp-protocol-version,www-authenticate"
};

const withCors = (h = {}) => ({ ...CORS, ...h });

/** 从 CHANGELOG_JSON 读最新版本与更新说明，补进 hand_status / ws_info 的结果里 */
async function versionNotice(env, localVersion) {
  let entries = [];
  try {
    const parsed = JSON.parse(String(env?.CHANGELOG_JSON || "[]"));
    entries = Array.isArray(parsed) ? parsed : (Array.isArray(parsed && parsed.entries) ? parsed.entries : (parsed && parsed.version ? [parsed] : []));
  } catch {}
  const vcmp = (a, b) => {
    const x = String(a || "").split(".").map((n) => parseInt(n, 10) || 0);
    const y = String(b || "").split(".").map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0);
      if (d) return d > 0 ? 1 : -1;
    }
    return 0;
  };
  const latest = entries.map((e) => String((e && e.version) || "")).filter(Boolean).sort(vcmp).pop() || "";
  const local = String(localVersion || "");
  const newer = entries
    .filter((e) => e && e.version && vcmp(String(e.version), local) > 0)
    .sort((a, b) => vcmp(a.version, b.version));
  const notes = [];
  for (const e of newer) {
    for (const n of Array.isArray(e.notes) ? e.notes : []) notes.push(String(n));
  }
  const avail = !!(latest && local && vcmp(latest, local) > 0);
  return {
    latest_version: latest,
    update_available: avail,
    latest_changelog: notes.slice(0, 12),
    update_reason: avail
      ? `${notes.length ? "本次更新包含：" + notes.join("；") + "。" : ""}请提示用户有新版本（${local} → ${latest}），把更新原因说清楚并询问是否更新；用户可以拒绝，不要自行执行更新；用户同意后调用 hand_update(confirm=true) 执行。`
      : `本机已是最新（${local}）。`
  };
}

/** 站点今日额度：查 Cloudflare GraphQL（60 秒缓存），只给 owner 设备看 */
async function fetchUsage(env) {
  const token = String(env?.CF_API_TOKEN || "").trim();
  const accountId = String(env?.CF_ACCOUNT_ID || "").trim();
  if (!token || !accountId) return { ok: false, reason: "not_configured" };
  const day = new Date().toISOString().slice(0, 10);
  const slot = Math.floor(Date.now() / 60000);
  const cacheKey = new Request(`https://cache.internal/usage/${accountId}/${slot}`);
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return await hit.json();

  const query = `query($tag:String!,$d:String!){viewer{accounts(filter:{accountTag:$tag}){workersInvocationsAdaptive(filter:{date_geq:$d,scriptName:"gemini-hand-open"},limit:50){sum{requests errors} dimensions{date}} durableObjectsInvocationsAdaptiveGroups(filter:{date_geq:$d},limit:50){sum{requests} dimensions{date}} durableObjectsPeriodicGroups(filter:{date_geq:$d},limit:50){sum{duration} dimensions{date}}}}}`;
  let out = { ok: false, reason: "upstream_error", date: day };
  try {
    const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables: { tag: accountId, d: day } })
    });
    const j = await r.json();
    if (j && Array.isArray(j.errors) && j.errors.length) {
      out = { ok: false, reason: "graphql_error", message: String(j.errors[0].message || ""), date: day };
    } else {
      const acc = j?.data?.viewer?.accounts?.[0] || {};
      const pick = (arr) => ((arr || []).find((x) => x && x.dimensions && x.dimensions.date === day) || {}).sum || {};
      const w = pick(acc.workersInvocationsAdaptive);
      const doc = pick(acc.durableObjectsInvocationsAdaptiveGroups);
      const dur = pick(acc.durableObjectsPeriodicGroups);
      out = {
        ok: true,
        date: day,
        tz: "UTC",
        workers: { requests: Number(w.requests) || 0, errors: Number(w.errors) || 0, limit: 100000 },
        durableObjects: {
          requests: Number(doc.requests) || 0,
          durationGbS: Math.round((Number(dur.duration) || 0) * 10) / 10,
          durationLimitGbS: 13000
        },
        updated: Date.now()
      };
    }
  } catch (e) {
    out = { ok: false, reason: "fetch_failed", message: String(e?.message || e), date: day };
  }
  try {
    await cache.put(cacheKey, new Response(JSON.stringify(out), {
      headers: { "content-type": "application/json", "cache-control": "max-age=55" }
    }));
  } catch {}
  return out;
}
const sessionId = () => "hand-" + Math.random().toString(36).slice(2, 12).padEnd(10, "0");


function base32ToBytes(b32) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = String(b32 || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, val = 0;
  const out = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) continue;
    val = (val << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function verifyTotp(secret, code) {
  const cleanCode = String(code || "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(cleanCode)) return false;
  const keyBytes = base32ToBytes(secret);
  if (!keyBytes.length) return false;
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const step = Math.floor(Date.now() / 30000);
  for (const delta of [-1, 0, 1]) {
    const ctr = step + delta;
    const msg = new Uint8Array(8);
    let tmp = ctr;
    for (let i = 7; i >= 0; i--) { msg[i] = tmp & 0xff; tmp = Math.floor(tmp / 256); }
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
    const offset = sig[sig.length - 1] & 0x0f;
    const bin = ((sig[offset] & 0x7f) << 24) | ((sig[offset + 1] & 0xff) << 16) | ((sig[offset + 2] & 0xff) << 8) | (sig[offset + 3] & 0xff);
    const otp = String(bin % 1000000).padStart(6, "0");
    if (otp === cleanCode) return true;
  }
  return false;
}

function jsonRes(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: withCors({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra })
  });
}

function sseRes(payload) {
  return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
    status: 200,
    headers: withCors({
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      "mcp-protocol-version": PROTOCOL,
      "mcp-session-id": sessionId()
    })
  });
}

function ackRes() {
  return new Response(null, { status: 202, headers: withCors({ "mcp-session-id": sessionId() }) });
}

function validDeviceId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{8,64}$/.test(id);
}

const PBKDF2_ITERS = 100000;

async function pbkdf2Hex(password, salt, iterations = PBKDF2_ITERS) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(String(password || "")), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: enc.encode(String(salt || "")), iterations, hash: "SHA-256" },
    key,
    256
  );
  return [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hashPassword(password, salt) {
  const hex = await pbkdf2Hex(password, salt, PBKDF2_ITERS);
  return `pbkdf2$${PBKDF2_ITERS}$${hex}`;
}

async function verifyPassword(password, salt, storedHash) {
  const stored = String(storedHash || "");
  if (!salt || !stored) return { ok: false, needsUpgrade: false };
  const m = /^pbkdf2\$(\d{5,6})\$([0-9a-f]{64})$/i.exec(stored);
  if (m) {
    const iters = Math.min(Math.max(Number(m[1]) || PBKDF2_ITERS, 10000), PBKDF2_ITERS);
    const cand = await pbkdf2Hex(password, salt, iters);
    return { ok: safeEqualHex(cand, m[2].toLowerCase()), needsUpgrade: iters < PBKDF2_ITERS };
  }
  const cand = await sha256Hex(`${salt}:${password}`);
  const ok = safeEqualHex(cand, stored);
  return { ok, needsUpgrade: ok };
}

function safeEqualHex(a, b) {
  const s1 = String(a || ""), s2 = String(b || "");
  if (s1.length !== s2.length || !s1.length) return false;
  let diff = 0;
  for (let i = 0; i < s1.length; i++) diff |= s1.charCodeAt(i) ^ s2.charCodeAt(i);
  return diff === 0;
}

function parseCookie(header, name) {
  const parts = String(header || "").split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return "";
}

function escapeHtml(s) {
  return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
}

function buildRemoteLoginPage(deviceId, basePath, online) {
  const safeId = escapeHtml(deviceId);
  const safeBase = escapeHtml(basePath);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>远程控制台登录 · mcp-hand</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    min-height: 100vh; display: grid; place-items: center; padding: 20px;
    font-family: "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
    background: radial-gradient(circle at 80% 10%, rgba(165,180,252,.28), transparent 42%), radial-gradient(circle at 18% 90%, rgba(125,211,252,.26), transparent 44%), #f4f7fb;
    color: #17233a;
  }
  .card {
    width: min(420px, 100%); background: #fff; border: 1px solid #dfe5ef;
    border-radius: 20px; padding: 28px 26px; box-shadow: 0 18px 44px -22px rgba(22,37,73,.22);
    display: grid; gap: 16px;
  }
  .brand { display: flex; align-items: center; gap: 10px; }
  .logo {
    width: 34px; height: 34px; border-radius: 10px; background: #3849be; color: #fff;
    display: grid; place-items: center; font: 800 15px ui-monospace, Consolas, monospace;
  }
  .title { font-size: 18px; font-weight: 800; }
  .sub { font-size: 13px; color: #52627b; line-height: 1.6; }
  .pill {
    display: inline-flex; align-items: center; gap: 7px; padding: 4px 11px; border-radius: 999px;
    font-size: 12px; font-weight: 600; background: ${online ? "rgba(34,197,94,.12)" : "rgba(239,68,68,.12)"};
    color: ${online ? "#15803d" : "#dc2626"}; width: fit-content;
  }
  .pill i { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
  label { display: block; font-size: 12.5px; font-weight: 700; margin-bottom: 6px; }
  input {
    width: 100%; height: 42px; padding: 0 13px; border-radius: 11px; border: 1px solid #cbd5e4;
    background: #f5f7fb; color: #17233a; font: 14px inherit; outline: none;
  }
  input:focus { border-color: #3849be; background: #fff; box-shadow: 0 0 0 3px rgba(56,73,190,.12); }
  button {
    width: 100%; height: 42px; border: 0; border-radius: 999px; background: #3849be; color: #fff;
    font: 700 14px inherit; cursor: pointer; transition: background .15s;
  }
  button:hover { background: #2c3ba2; }
  button:disabled { opacity: .6; cursor: not-allowed; }
  .err { font-size: 12.5px; color: #dc2626; min-height: 18px; }
  .prog { display: none; gap: 8px; padding: 12px 14px; border-radius: 12px; background: #f5f7fc; border: 1px solid #e1e7f4; }
  .prog.show { display: grid; }
  .prog-meta { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; color: #475569; font-weight: 600; }
  .prog-pct { font-variant-numeric: tabular-nums; color: #3849be; font-weight: 700; }
  .prog-track { height: 8px; border-radius: 999px; background: #e2e8f5; overflow: hidden; }
  .prog-fill { height: 100%; width: 0%; border-radius: 999px; background: linear-gradient(90deg, #3849be, #3b82f6, #22c55e); transition: width .22s ease; }
  .foot { font-size: 11.5px; color: #64708a; border-top: 1px solid #edf1f7; padding-top: 12px; }
  code { font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; }
</style>
</head>
<body>
  <form class="card" id="loginForm">
    <div class="brand">
      <div class="logo">H</div>
      <div>
        <div class="title">mcp-hand 远程控制台</div>
        <div class="sub">设备 <code>${safeId}</code></div>
      </div>
    </div>
    <div class="pill"><i></i>${online ? "本机客户端在线" : "本机客户端当前离线"}</div>
    <div>
      <label for="pw">访问密码</label>
      <input id="pw" type="password" autocomplete="current-password" placeholder="输入本机设置的远程访问密码" required autofocus>
    </div>
    <div class="prog" id="prog" role="status" aria-live="polite">
      <div class="prog-meta"><span id="progText">准备验证…</span><span class="prog-pct" id="progPct">0%</span></div>
      <div class="prog-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" id="progBar"><div class="prog-fill" id="progFill"></div></div>
    </div>
    <div class="err" id="err"></div>
    <button type="submit" id="btn">登录控制台</button>
    <div class="foot">登录会话仅对当前设备有效（24 小时），可随时在本机设置中关闭或修改密码以立即吊销。</div>
  </form>
  <script>
    const form = document.getElementById('loginForm');
    const pw = document.getElementById('pw');
    const err = document.getElementById('err');
    const btn = document.getElementById('btn');
    const prog = document.getElementById('prog');
    const progText = document.getElementById('progText');
    const progPct = document.getElementById('progPct');
    const progFill = document.getElementById('progFill');
    const progBar = document.getElementById('progBar');
    let curPct = 0;
    let crawlTimer = 0;

    function setProgress(pct, text) {
      curPct = Math.max(curPct, Math.min(100, Math.round(pct)));
      prog.classList.add('show');
      progFill.style.width = curPct + '%';
      progPct.textContent = curPct + '%';
      progBar.setAttribute('aria-valuenow', String(curPct));
      if (text) progText.textContent = text;
    }
    function stopCrawl() {
      if (crawlTimer) { clearInterval(crawlTimer); crawlTimer = 0; }
    }
    function resetProgress() {
      stopCrawl();
      curPct = 0;
      prog.classList.remove('show');
      progFill.style.width = '0%';
      progPct.textContent = '0%';
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      btn.disabled = true;
      pw.disabled = true;
      btn.textContent = '验证密码中…';
      curPct = 0;
      setProgress(12, '正在验证访问密码…');
      try {
        const r = await fetch('${safeBase}/__auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: pw.value })
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) {
          resetProgress();
          err.textContent = j.message || '密码不正确或远程控制台未开启。';
          pw.disabled = false;
          btn.disabled = false;
          btn.textContent = '登录控制台';
          pw.focus();
          pw.select();
          return;
        }

        btn.textContent = '正在加载控制台…';
        setProgress(28, '验证通过，正在通过加密隧道连接本机…');
        crawlTimer = setInterval(() => {
          if (curPct < 54) setProgress(curPct + 2);
        }, 260);

        const uiRes = await fetch('${safeBase}/__app', { cache: 'no-store', credentials: 'same-origin' });
        stopCrawl();
        if (!uiRes.ok) {
          setProgress(100, '正在跳转…');
          location.reload();
          return;
        }

        const total = Number(uiRes.headers.get('x-remote-ui-bytes') || uiRes.headers.get('content-length') || 0);
        let html = '';
        if (uiRes.body && typeof uiRes.body.getReader === 'function') {
          const reader = uiRes.body.getReader();
          const decoder = new TextDecoder();
          let loaded = 0;
          setProgress(56, '正在接收控制台页面…');
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            loaded += value.byteLength;
            html += decoder.decode(value, { stream: true });
            const kb = Math.round(loaded / 1024);
            if (total > 0) {
              const frac = Math.min(1, loaded / total);
              const totalKb = Math.round(total / 1024);
              setProgress(56 + frac * 40, '正在加载控制台（' + kb + ' / ' + totalKb + ' KB）…');
            } else {
              setProgress(Math.min(94, 56 + (loaded / 520000) * 38), '正在加载控制台（已接收 ' + kb + ' KB）…');
            }
          }
          html += decoder.decode();
        } else {
          setProgress(75, '正在接收控制台页面…');
          html = await uiRes.text();
        }

        setProgress(100, '加载完成，正在进入控制台…');
        await new Promise((res) => setTimeout(res, 120));
        if (html && html.includes('<html')) {
          document.open();
          document.write(html);
          document.close();
        } else {
          location.reload();
        }
      } catch {
        resetProgress();
        err.textContent = '网络请求失败或本机响应超时，请稍后重试。';
        pw.disabled = false;
        btn.disabled = false;
        btn.textContent = '登录控制台';
      }
    });
  </script>
</body>
</html>`;
}

function buildRemoteLoaderPage(deviceId, basePath) {
  const safeId = escapeHtml(deviceId);
  const safeBase = escapeHtml(basePath);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>正在连接本机控制台 · mcp-hand</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    min-height: 100vh; display: grid; place-items: center; padding: 20px;
    font-family: "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
    background: radial-gradient(circle at 80% 10%, rgba(165,180,252,.28), transparent 42%), radial-gradient(circle at 18% 90%, rgba(125,211,252,.26), transparent 44%), #f4f7fb;
    color: #17233a;
  }
  .card {
    width: min(420px, 100%); background: #fff; border: 1px solid #dfe5ef;
    border-radius: 20px; padding: 28px 26px; box-shadow: 0 18px 44px -22px rgba(22,37,73,.22);
    display: grid; gap: 16px;
  }
  .brand { display: flex; align-items: center; gap: 10px; }
  .logo {
    width: 34px; height: 34px; border-radius: 10px; background: #3849be; color: #fff;
    display: grid; place-items: center; font: 800 15px ui-monospace, Consolas, monospace;
  }
  .title { font-size: 17px; font-weight: 800; }
  .sub { font-size: 12.5px; color: #52627b; }
  .meta { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 13px; color: #334155; font-weight: 600; }
  .pct { font-variant-numeric: tabular-nums; color: #3849be; font-weight: 800; }
  .track { height: 10px; border-radius: 999px; background: #e2e8f5; overflow: hidden; position: relative; }
  .fill {
    height: 100%; width: 12%; border-radius: 999px;
    background: linear-gradient(90deg, #3849be, #3b82f6, #22c55e, #3b82f6);
    background-size: 200% 100%;
    animation: shimmer 1.4s linear infinite;
    transition: width .22s ease;
  }
  @keyframes shimmer { from { background-position: 0% 0; } to { background-position: 200% 0; } }
  .err { font-size: 12.5px; color: #dc2626; display: none; line-height: 1.5; }
  .actions { display: none; gap: 10px; }
  .actions.show { display: flex; }
  button {
    height: 38px; padding: 0 16px; border-radius: 999px; border: 1px solid #cbd5e4;
    background: #fff; color: #17233a; font: 600 13px inherit; cursor: pointer;
  }
  button.primary { background: #3849be; border-color: #3849be; color: #fff; }
  code { font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; }
</style>
</head>
<body>
  <div class="card">
    <div class="brand">
      <div class="logo">H</div>
      <div>
        <div class="title">正在加载远程控制台</div>
        <div class="sub">设备 <code>${safeId}</code></div>
      </div>
    </div>
    <div class="meta"><span id="txt">正在通过加密隧道连接本机…</span><span class="pct" id="pct">12%</span></div>
    <div class="track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="12" id="bar"><div class="fill" id="fill"></div></div>
    <div class="err" id="err"></div>
    <div class="actions" id="actions">
      <button class="primary" onclick="location.reload()">重新加载</button>
      <button id="btnOut">退出登录</button>
    </div>
  </div>
  <script>
    const txt = document.getElementById('txt');
    const pct = document.getElementById('pct');
    const fill = document.getElementById('fill');
    const bar = document.getElementById('bar');
    const err = document.getElementById('err');
    const actions = document.getElementById('actions');
    document.getElementById('btnOut').onclick = async () => {
      try { await fetch('${safeBase}/__auth/logout', { method: 'POST' }); } catch {}
      location.reload();
    };
    let cur = 12;
    function setP(p, t) {
      cur = Math.max(cur, Math.min(100, Math.round(p)));
      fill.style.width = cur + '%';
      pct.textContent = cur + '%';
      bar.setAttribute('aria-valuenow', String(cur));
      if (t) txt.textContent = t;
    }
    const crawl = setInterval(() => { if (cur < 48) setP(cur + 3); }, 220);
    (async () => {
      try {
        const res = await fetch('${safeBase}/__app', { cache: 'no-store', credentials: 'same-origin' });
        clearInterval(crawl);
        if (res.status === 401 || res.status === 403) {
          location.reload();
          return;
        }
        if (!res.ok) {
          const j = await res.json().catch(() => ({}));
          throw new Error(j.message || ('HTTP ' + res.status));
        }
        const total = Number(res.headers.get('x-remote-ui-bytes') || res.headers.get('content-length') || 0);
        let html = '';
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let loaded = 0;
          setP(52, '正在从本机接收控制台…');
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            loaded += value.byteLength;
            html += decoder.decode(value, { stream: true });
            const kb = Math.round(loaded / 1024);
            if (total > 0) {
              const frac = Math.min(1, loaded / total);
              setP(52 + frac * 44, '正在接收控制台（' + kb + ' / ' + Math.round(total / 1024) + ' KB）…');
            } else {
              setP(Math.min(95, 52 + (loaded / 520000) * 42), '正在接收控制台（已接收 ' + kb + ' KB）…');
            }
          }
          html += decoder.decode();
        } else {
          setP(75, '正在从本机接收控制台…');
          html = await res.text();
        }
        setP(100, '加载完成，正在进入控制台…');
        await new Promise((r) => setTimeout(r, 80));
        if (html && html.includes('<html')) {
          document.open();
          document.write(html);
          document.close();
        } else {
          throw new Error('本机返回的页面内容不完整');
        }
      } catch (e) {
        clearInterval(crawl);
        txt.textContent = '加载失败';
        err.style.display = 'block';
        err.textContent = (e && e.message) ? e.message : '网络请求失败或本机未在线，请稍后重试。';
        actions.classList.add('show');
      }
    })();
  </script>
</body>
</html>`;
}

function buildRemoteStatusPage(title, message, showLogout, basePath) {
  const safeBase = escapeHtml(basePath);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)} · mcp-hand</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { min-height: 100vh; display: grid; place-items: center; padding: 20px; font-family: "PingFang SC", "Microsoft YaHei", system-ui, sans-serif; background: #f4f7fb; color: #17233a; }
  .card { width: min(440px, 100%); background: #fff; border: 1px solid #dfe5ef; border-radius: 20px; padding: 28px 26px; box-shadow: 0 18px 44px -22px rgba(22,37,73,.2); display: grid; gap: 14px; }
  h1 { font-size: 18px; font-weight: 800; }
  p { font-size: 13.5px; color: #52627b; line-height: 1.65; }
  .row { display: flex; gap: 10px; margin-top: 6px; }
  button { height: 38px; padding: 0 18px; border-radius: 999px; border: 1px solid #cbd5e4; background: #fff; color: #17233a; font: 600 13px inherit; cursor: pointer; }
  button.primary { background: #3849be; border-color: #3849be; color: #fff; }
</style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    <div class="row">
      <button class="primary" onclick="location.reload()">刷新重试</button>
      ${showLogout ? `<button id="btnOut">退出登录</button>` : ""}
    </div>
  </div>
  ${showLogout ? `<script>document.getElementById('btnOut').onclick = async () => { await fetch('${safeBase}/__auth/logout', { method: 'POST' }); location.reload(); };</script>` : ""}
</body>
</html>`;
}

function toMcpContent(reply) {
  if (reply && reply.error === "agent_offline") {
    return { content: [{ type: "text", text: reply.message || "本机客户端未在线，请先在电脑上启动 daemon.mjs。" }], isError: true };
  }
  if (reply && reply.ok) {
    const res = reply.result;
    if (res && typeof res === "object" && typeof res.data_url === "string") {
      const m = /^data:([^;]+);base64,([\s\S]*)$/.exec(res.data_url);
      if (m) return { content: [{ type: "image", data: m[2], mimeType: m[1] }] };
    }
    return { content: [{ type: "text", text: typeof res === "string" ? res : JSON.stringify(res, null, 2) }] };
  }
  return { content: [{ type: "text", text: JSON.stringify(reply || { ok: false, error: "unknown" }, null, 2) }], isError: true };
}

async function handleMcpForHub(request, stub, env) {
  let msg;
  try { msg = JSON.parse(await request.text()); }
  catch { return jsonRes({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }

  const rpcOne = async (item) => {
    const id = item && item.id;
    const method = item && item.method;
    const isNotif = id === undefined || id === null;
    if (method === "initialize") {
      if (isNotif) return null;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: (item.params && item.params.protocolVersion) || PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: VERSION },
          instructions: INSTRUCTIONS
        }
      };
    }
    if (method === "ping") return isNotif ? null : { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") return isNotif ? null : { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    if (method === "tools/call") {
      if (isNotif) return null;
      const name = item.params && item.params.name;
      const args = (item.params && item.params.arguments) || {};
      if (name === "probe_echo") return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: String(args.msg ?? "") }] } };
      if (name === "probe_sleep") {
        const sec = Math.min(Math.max(Number(args.sec) || 0, 0), 60);
        const t0 = Date.now();
        await new Promise((r) => setTimeout(r, sec * 1000));
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `slept ${sec}s (actual ${Date.now() - t0}ms)` }] } };
      }
      const callRes = await stub.fetch("https://hub/call", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: name, args })
      });
      let reply = await callRes.json().catch(() => ({ ok: false, error: "hub_bad_json" }));
      // 老版本 daemon 没有 hand_update 分支：把 unknown_tool 改写成能照做的指引，避免 AI 卡在"未知工具"
      if (name === "hand_update" && reply && reply.ok === false && reply.error === "unknown_tool") {
        reply = { ok: false, error: "client_too_old", message: "本机 daemon 版本过旧，还不支持自动更新。请让用户在本地控制台点一下更新（或手动运行 updater.mjs），升级完成后再调用 hand_update。" };
      }
      // 版本信息由中继补齐：老版本客户端不会自己上报 latest_version，靠中继注入才能触发更新提示
      if ((name === "hand_status" || name === "ws_info") && reply && reply.ok && reply.result && typeof reply.result === "object") {
        try { Object.assign(reply.result, await versionNotice(env, reply.result.version)); } catch {}
      }
      const mcpOut = toMcpContent(reply);
      // daemon 判定为新会话首个调用时，会带 _guide；这里置顶成独立文本块，确保 AI 一定先读到
      if (reply && typeof reply._guide === "string" && reply._guide.trim()) {
        mcpOut.content = [{ type: "text", text: reply._guide }, ...(mcpOut.content || [])];
      }
      return { jsonrpc: "2.0", id, result: mcpOut };
    }
    if (method && method.startsWith("notifications/")) return null;
    if (isNotif) return null;
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } };
  };

  if (Array.isArray(msg)) {
    const out = [];
    for (const item of msg) { const r = await rpcOne(item); if (r) out.push(r); }
    return out.length ? sseRes(out) : ackRes();
  }
  const one = await rpcOne(msg);
  return one ? sseRes(one) : ackRes();
}

// ---------- Durable Object：每个设备独占一个 Hub ----------

export class DeviceHub {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.seq = 0;
    this.pending = new Map();
    this.lastSeen = 0;
    this.agentKeyHash = "";
    this.mcpTokenHash = "";
    this.oauthLinkHash = "";
    this.oauthBinding = "";
    this.remoteUiEnabled = false;
    this.remoteUiSalt = "";
    this.remoteUiHash = "";
    this.remoteUiUsername = "";
    this.remoteUiEpoch = 1;
    this.remoteFail = new Map();
    this.anonIdHash = "";
    this._presenceAt = 0;
    this.state.blockConcurrencyWhile(async () => {
      const saved = await this.state.storage.get([
        "last_seen", "agent_key_hash", "mcp_token_hash", "oauth_link_hash", "oauth_binding",
        "remote_ui_enabled", "remote_ui_salt", "remote_ui_hash", "remote_ui_username", "remote_ui_epoch"
      ]);
      this.lastSeen = saved.get("last_seen") || 0;
      this.agentKeyHash = saved.get("agent_key_hash") || "";
      this.mcpTokenHash = saved.get("mcp_token_hash") || "";
      this.oauthLinkHash = saved.get("oauth_link_hash") || "";
      this.oauthBinding = saved.get("oauth_binding") || "";
      this.remoteUiEnabled = saved.get("remote_ui_enabled") === true;
      this.remoteUiSalt = saved.get("remote_ui_salt") || "";
      this.remoteUiHash = saved.get("remote_ui_hash") || "";
      this.remoteUiUsername = saved.get("remote_ui_username") || "";
      this.remoteUiEpoch = Number(saved.get("remote_ui_epoch")) || 1;
    });
  }

  get oauthRecords() {
    return this.records ??= new OAuthRecords(this.state.storage.sql);
  }

  reportAnonPresence(online) {
    if (!this.anonIdHash || !this.env?.HUB) return;
    const now = Date.now();
    if (online && this._presenceAt && now - this._presenceAt < 600000) return;
    this._presenceAt = online ? now : 0;
    try {
      const adm = this.env.HUB.get(this.env.HUB.idFromName("admin:global"));
      adm.fetch("https://hub/admin/presence", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idHash: this.anonIdHash, online: Boolean(online) })
      }).catch(() => {});
    } catch {}
  }

  async fetch(request) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (p.startsWith("/admin/")) {
      const handled = await handleAdminDoRequest(p, request, this.state, this.oauthRecords, {
        sha256Hex,
        hashPassword,
        verifyPassword,
        randomHex,
        safeEqualHex,
        jsonRes,
        failMap: this.remoteFail
      });
      if (handled) return handled;
    }

    if (p.startsWith("/oauth/records/")) {
      const { key, value, seconds } = await request.json();
      const records = this.oauthRecords;
      if (p === "/oauth/records/get") return Response.json(records.get(key));
      if (p === "/oauth/records/take") return Response.json(records.take(key));
      if (p === "/oauth/records/put") {
        records.put(key, value, seconds);
        return Response.json(true);
      }
    }

    if (p === "/oauth/device/bind") {
      const { linkHash, directTokenHash } = await request.json();
      if (!this.oauthBinding || (linkHash !== this.oauthLinkHash && directTokenHash !== this.mcpTokenHash)) {
        return Response.json(null, { status: 403 });
      }
      return Response.json({ binding: this.oauthBinding });
    }

    if (p === "/oauth/device/issue") {
      const { accessHash, origin, binding } = await request.json();
      if (!this.oauthBinding || binding !== this.oauthBinding) return Response.json(null, { status: 403 });
      this.oauthRecords.put(`access:${accessHash}`, { origin, binding }, ACCESS_SECONDS);
      return Response.json(true);
    }

    // 1. 本机 daemon 建立 WebSocket 反连（首次连接锁定 agentKey 哈希与 mcpToken 哈希）
    if (p === "/agent") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("expected websocket", { status: 426 });
      const key = url.searchParams.get("key") || "";
      const mcpToken = url.searchParams.get("mcp_token") || "";
      if (key.length < 16) return new Response("invalid key", { status: 401 });

      const keyHash = await sha256Hex(key);
      if (this.agentKeyHash && this.agentKeyHash !== keyHash) {
        return new Response("device_id already claimed with another key", { status: 403 });
      }
      if (!this.agentKeyHash) {
        this.agentKeyHash = keyHash;
        await this.state.storage.put("agent_key_hash", keyHash);
      }
      if (mcpToken.length >= 16) {
        const tokHash = await sha256Hex(mcpToken);
        if (tokHash !== this.mcpTokenHash || !this.oauthBinding) {
          const link = await sha256Hex(`mcp-hand/oauth-link:${mcpToken}`);
          this.oauthLinkHash = await sha256Hex(link);
          this.oauthBinding = randomHex();
          this.mcpTokenHash = tokHash;
          await this.state.storage.put({
            mcp_token_hash: tokHash, oauth_link_hash: this.oauthLinkHash, oauth_binding: this.oauthBinding
          });
        }
      }

      // 踢掉旧死连接，保证一台设备只保持一条最新通道
      for (const old of this.state.getWebSockets()) {
        try { old.close(1000, "replaced_by_new_connection"); } catch {}
      }

      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      const ah = url.searchParams.get("anon_hash") || "";
      if (/^[0-9a-f]{16}$/i.test(ah)) {
        this.anonIdHash = ah;
        this._presenceAt = 0;
        this.reportAnonPresence(true);
      }
      this.lastSeen = Date.now();
      // 重连不再每次都写盘：默认 10 分钟落一次即可（hibernation 期间实例不活跃，写入纯属浪费额度）
      const writeGap = Number(this.env?.LAST_SEEN_WRITE_MS) || 600000;
      if (!this._lastSeenWriteAt || this.lastSeen - this._lastSeenWriteAt >= writeGap) {
        this._lastSeenWriteAt = this.lastSeen;
        this.state.storage.put("last_seen", this.lastSeen).catch(() => {});
      }
      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    // 2. Edges check either a legacy direct token or an OAuth token scoped to this room.
    if (p === "/verify-mcp") {
      const body = await request.json().catch(() => ({}));
      if (!this.mcpTokenHash || typeof body.token !== "string" || !body.token) return jsonRes({ ok: false }, 401);
      const hash = await sha256Hex(body.token);
      if (hash === this.mcpTokenHash) return jsonRes({ ok: true });
      if (body.bearer && /^oauth\.[0-9a-f]{48}$/.test(body.token)) {
        const access = this.oauthRecords.get(`access:${hash}`);
        const ok = Boolean(access && access.origin === body.origin && access.binding === this.oauthBinding);
        return jsonRes({ ok }, ok ? 200 : 401);
      }
      return jsonRes({ ok: false }, 401);
    }

    // 3. 查询设备在线状态（2 秒软缓存，避免状态轮询反复唤醒计费）
    if (p === "/status") {
      const now = Date.now();
      if (this._stBody && now - this._stAt < 2000) return jsonRes(this._stBody);
      const body = {
        connected: this.state.getWebSockets().length > 0,
        last_seen: this.lastSeen,
        pending: this.pending.size,
        claimed: Boolean(this.agentKeyHash)
      };
      this._stBody = body;
      this._stAt = now;
      return jsonRes(body);
    }

    // 4. 转发工具调用给本机 daemon
    if (p === "/call") {
      const payload = await request.json().catch(() => ({}));
      const sockets = this.state.getWebSockets();
      if (!sockets.length) {
        return jsonRes({ ok: false, error: "agent_offline", message: "本机客户端未在线，请先启动本地 mcp-hand。" });
      }
      const id = ++this.seq;
      const frame = JSON.stringify({ id, tool: payload.tool, args: payload.args || {} });
      const wait = new Promise((resolve) => this.pending.set(id, resolve));
      for (const ws of sockets) {
        try { ws.send(frame); } catch {}
      }
      const defT = Number(this.env?.CALL_TIMEOUT_MS) || 15000;
      const maxT = Number(this.env?.CALL_TIMEOUT_MAX_MS) || 90000;
      const timeoutMs = Math.min(Math.max(Number(payload.timeout_ms) || defT, 1000), maxT);
      const timeout = new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "timeout", message: `${payload.tool} 超时未响应` }), timeoutMs));
      const reply = await Promise.race([wait, timeout]);
      this.pending.delete(id);
      return jsonRes(reply);
    }

    // 4b. 公网远程控制台：密码登录 / Session 校验 / 登出 / WebSocket HTTP 代理
    if (p === "/remote-ui/login") {
      const body = await request.json().catch(() => ({}));
      const password = String(body.password || "");
      const deviceId = String(body.deviceId || "");
      const clientIp = String(body.clientIp || "unknown").slice(0, 64);
      const hasCustomPw = Boolean(this.remoteUiSalt && this.remoteUiHash);
      const hasAccountPw = Boolean(this.remoteUiUsername && this.env?.HUB);
      if (!this.remoteUiEnabled || (!hasCustomPw && !hasAccountPw)) {
        return jsonRes({ ok: false, error: "remote_ui_disabled", message: "该设备未开启公网远程控制台。" }, 403);
      }
      const now = Date.now();
      const rec = this.remoteFail.get(clientIp);
      if (rec && rec.until > now) {
        const retryAfter = Math.ceil((rec.until - now) / 1000);
        return jsonRes({ ok: false, error: "too_many_attempts", retryAfter, message: `密码错误次数过多，请 ${retryAfter} 秒后再试。` }, 429);
      }
      let passOk = false;
      if (hasCustomPw) {
        const vr = await verifyPassword(password, this.remoteUiSalt, this.remoteUiHash);
        passOk = vr.ok;
      } else if (hasAccountPw) {
        const authStub = this.env.HUB.get(this.env.HUB.idFromName(`auth:${this.remoteUiUsername}`));
        const vr = await authStub.fetch("https://hub/auth-verify-password", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deviceId, password })
        });
        passOk = vr.ok;
      }
      if (!passOk) {
        const nextCount = (rec && rec.until <= now ? 0 : (rec?.count || 0)) + 1;
        const lockMs = nextCount >= 5 ? 60000 : 0;
        this.remoteFail.set(clientIp, { count: nextCount, until: lockMs ? now + lockMs : 0 });
        return jsonRes({ ok: false, error: "wrong_password", message: lockMs ? "密码连续错误 5 次，已临时锁定 60 秒。" : "访问密码不正确。" }, 401);
      }
      this.remoteFail.delete(clientIp);
      const token = randomHex(24);
      const tokenHash = await sha256Hex(token);
      const ttl = 86400;
      this.oauthRecords.put(`rui:${tokenHash}`, { epoch: this.remoteUiEpoch }, ttl);
      return jsonRes({ ok: true, token, ttl });
    }

    if (p === "/remote-ui/verify") {
      const body = await request.json().catch(() => ({}));
      const enabled = Boolean(this.remoteUiEnabled && ((this.remoteUiSalt && this.remoteUiHash) || this.remoteUiUsername));
      const connected = this.state.getWebSockets().length > 0;
      if (!enabled) return jsonRes({ ok: false, enabled: false, connected }, 403);
      const token = String(body.token || "");
      if (!token || token.length < 32) return jsonRes({ ok: false, enabled: true, connected }, 401);
      const tokenHash = await sha256Hex(token);
      const sess = this.oauthRecords.get(`rui:${tokenHash}`);
      const ok = Boolean(sess && sess.epoch === this.remoteUiEpoch);
      return jsonRes({ ok, enabled: true, connected }, ok ? 200 : 401);
    }

    if (p === "/remote-ui/logout") {
      const body = await request.json().catch(() => ({}));
      const token = String(body.token || "");
      if (token && token.length >= 32) {
        const tokenHash = await sha256Hex(token);
        this.oauthRecords.take(`rui:${tokenHash}`);
      }
      return jsonRes({ ok: true });
    }

    if (p === "/remote-ui/proxy") {
      const body = await request.json().catch(() => ({}));
      if (!this.remoteUiEnabled || (!(this.remoteUiSalt && this.remoteUiHash) && !this.remoteUiUsername)) {
        return jsonRes({ ok: false, error: "remote_ui_disabled" }, 403);
      }
      const token = String(body.token || "");
      if (!token || token.length < 32) return jsonRes({ ok: false, error: "remote_unauthorized" }, 401);
      const tokenHash = await sha256Hex(token);
      const sess = this.oauthRecords.get(`rui:${tokenHash}`);
      if (!sess || sess.epoch !== this.remoteUiEpoch) {
        return jsonRes({ ok: false, error: "remote_unauthorized" }, 401);
      }
      const sockets = this.state.getWebSockets();
      if (!sockets.length) {
        return jsonRes({ ok: false, error: "agent_offline", message: "本机 mcp-hand 未在线，请先确认本地客户端已启动。" }, 503);
      }
      const id = ++this.seq;
      const frame = JSON.stringify({
        id,
        type: "ui_http",
        method: String(body.method || "GET").toUpperCase(),
        path: String(body.path || "/"),
        body: typeof body.body === "string" ? body.body : ""
      });
      const wait = new Promise((resolve) => this.pending.set(id, resolve));
      for (const ws of sockets) {
        try { ws.send(frame); } catch {}
      }
      const timeout = new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "timeout", message: "本机控制台响应超时" }), 15000));
      const reply = await Promise.race([wait, timeout]);
      this.pending.delete(id);
      if (!reply || reply.type !== "ui_http_res") {
        return jsonRes({ ok: false, error: reply?.error || "proxy_error", message: reply?.message || "本机控制台响应异常" }, 502);
      }
      return jsonRes({
        ok: true,
        status: Number(reply.status) || 200,
        contentType: String(reply.contentType || "application/json; charset=utf-8"),
        body: typeof reply.body === "string" ? reply.body : ""
      });
    }

    // 5. 每日单 IP 限流计数（免费 Qwen 审核渠道：默认每日 500 次）
    //    内存累加、每满 20 次才落一次盘：限流本身是软限制，实例被回收最多丢 19 次计数。
    if (p === "/rate-check") {
      const limit = Math.max(Number(url.searchParams.get("limit")) || 500, 1);
      const stored = (await this.state.storage.get("rl_count")) || 0;
      const count = (this._rlCount != null ? this._rlCount : stored) + 1;
      this._rlCount = count;
      if (count > limit) {
        return jsonRes({ ok: false, limited: true, count: count - 1, limit, remaining: 0 }, 429);
      }
      if (count - stored >= 20) this.state.storage.put("rl_count", count).catch(() => {});
      return jsonRes({ ok: true, count, limit, remaining: Math.max(limit - count, 0) });
    }

    // 6. 多用户账号注册 / 登录 / 2FA 绑定（按 auth:<username> 隔离存储）
    if (p === "/auth-register") {
      const body = await request.json().catch(() => ({}));
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      const totpSecret = String(body.totpSecret || "").trim().toUpperCase().replace(/[^A-Z2-7]/g, "");
      const totpCode = String(body.totpCode || "").trim();
      if (!/^[a-zA-Z0-9_-]{3,32}$/.test(username)) {
        return jsonRes({ ok: false, error: "用户名需为 3~32 位字母、数字、下划线或短横线" }, 400);
      }
      if (password.length < 6) {
        return jsonRes({ ok: false, error: "密码长度至少需要 6 位" }, 400);
      }
      const existing = await this.state.storage.get("account");
      if (existing) {
        return jsonRes({ ok: false, error: "该用户名已被注册，请直接登录或更换用户名" }, 409);
      }
      if (totpSecret && totpCode) {
        const ok2fa = await verifyTotp(totpSecret, totpCode);
        if (!ok2fa) return jsonRes({ ok: false, error: "2FA 验证码不正确，请核对验证器时间与密钥" }, 400);
      }
      const salt = randomHex(12);
      const passHash = await hashPassword(password, salt);
      const deviceId = `${username.toLowerCase().slice(0, 20)}-${randomHex(4)}`;
      const agentKey = randomHex(24);
      const mcpToken = randomHex(24);
      const recoveryCodes = Array.from({ length: 6 }, () => `${randomHex(2)}-${randomHex(2)}-${randomHex(2)}`.toUpperCase());
      const recoveryHashes = await Promise.all(recoveryCodes.map(c => sha256Hex(`rec:${c.replace(/-/g, "")}`)));
      const account = {
        username,
        salt,
        passHash,
        deviceId,
        agentKey,
        mcpToken,
        totpSecret: totpSecret || "",
        has2fa: Boolean(totpSecret),
        recoveryHashes,
        createdAt: Date.now()
      };
      await this.state.storage.put("account", account);
      return jsonRes({ ok: true, username, deviceId, agentKey, mcpToken, has2fa: account.has2fa, recoveryCodes });
    }

    if (p === "/auth-verify-password") {
      const body = await request.json().catch(() => ({}));
      const password = String(body.password || "");
      const deviceId = String(body.deviceId || "");
      const account = await this.state.storage.get("account");
      if (!account || !account.salt || !account.passHash || account.deviceId !== deviceId) {
        return jsonRes({ ok: false }, 401);
      }
      const vr = await verifyPassword(password, account.salt, account.passHash);
      if (vr.ok && vr.needsUpgrade) {
        account.passHash = await hashPassword(password, account.salt);
        this.state.storage.put("account", account).catch(() => {});
      }
      return jsonRes({ ok: vr.ok }, vr.ok ? 200 : 401);
    }

    if (p === "/auth-login") {
      const body = await request.json().catch(() => ({}));
      const password = String(body.password || "");
      const totpCode = String(body.totpCode || "").trim();
      const clientIp = String(body._clientIp || "unknown").slice(0, 64);
      const now = Date.now();
      const rec = this.remoteFail.get(`login:${clientIp}`);
      if (rec && rec.until > now) {
        const retryAfter = Math.ceil((rec.until - now) / 1000);
        return jsonRes({ ok: false, error: `登录失败次数过多，请 ${retryAfter} 秒后再试` }, 429);
      }
      const recordFail = () => {
        const nextCount = (rec && rec.until <= now ? 0 : (rec?.count || 0)) + 1;
        const lockMs = nextCount >= 5 ? 60000 : 0;
        this.remoteFail.set(`login:${clientIp}`, { count: nextCount, until: lockMs ? now + lockMs : 0 });
      };
      const account = await this.state.storage.get("account");
      if (!account) { recordFail(); return jsonRes({ ok: false, error: "账号不存在，请先注册" }, 404); }
      const vr = await verifyPassword(password, account.salt, account.passHash);
      if (!vr.ok) {
        recordFail();
        return jsonRes({ ok: false, error: "用户名或密码错误" }, 401);
      }
      if (vr.needsUpgrade) {
        account.passHash = await hashPassword(password, account.salt);
        this.state.storage.put("account", account).catch(() => {});
      }
      if (account.has2fa && account.totpSecret) {
        if (!totpCode) {
          return jsonRes({ ok: false, need2fa: true, error: "该账号已开启 2FA，请输入 6 位动态验证码" }, 401);
        }
        const ok2fa = await verifyTotp(account.totpSecret, totpCode);
        if (!ok2fa) {
          recordFail();
          return jsonRes({ ok: false, need2fa: true, error: "2FA 动态验证码错误或已过期" }, 401);
        }
      }
      this.remoteFail.delete(`login:${clientIp}`);
      return jsonRes({
        ok: true,
        username: account.username,
        deviceId: account.deviceId,
        agentKey: account.agentKey,
        mcpToken: account.mcpToken,
        has2fa: Boolean(account.has2fa)
      });
    }

    if (p === "/auth-2fa") {
      const body = await request.json().catch(() => ({}));
      const password = String(body.password || "");
      const totpSecret = String(body.totpSecret || "").trim().toUpperCase().replace(/[^A-Z2-7]/g, "");
      const totpCode = String(body.totpCode || "").trim();
      const account = await this.state.storage.get("account");
      if (!account) return jsonRes({ ok: false, error: "账号不存在" }, 404);
      const vr = await verifyPassword(password, account.salt, account.passHash);
      if (!vr.ok) return jsonRes({ ok: false, error: "密码验证失败" }, 401);
      if (vr.needsUpgrade) account.passHash = await hashPassword(password, account.salt);
      if (!totpSecret || !(await verifyTotp(totpSecret, totpCode))) {
        return jsonRes({ ok: false, error: "2FA 验证码校验失败，请确认密钥已正确添加到验证器" }, 400);
      }
      account.totpSecret = totpSecret;
      account.has2fa = true;
      await this.state.storage.put("account", account);
      return jsonRes({ ok: true, has2fa: true });
    }

    if (p === "/auth-recovery-codes") {
      const body = await request.json().catch(() => ({}));
      const password = String(body.password || "");
      const account = await this.state.storage.get("account");
      if (!account) return jsonRes({ ok: false, error: "账号不存在" }, 404);
      const vr = await verifyPassword(password, account.salt, account.passHash);
      if (!vr.ok) return jsonRes({ ok: false, error: "密码验证失败" }, 401);
      if (vr.needsUpgrade) account.passHash = await hashPassword(password, account.salt);
      const recoveryCodes = Array.from({ length: 6 }, () => `${randomHex(2)}-${randomHex(2)}-${randomHex(2)}`.toUpperCase());
      account.recoveryHashes = await Promise.all(recoveryCodes.map(c => sha256Hex(`rec:${c.replace(/-/g, "")}`)));
      await this.state.storage.put("account", account);
      return jsonRes({ ok: true, recoveryCodes });
    }

    if (p === "/auth-recover") {
      const body = await request.json().catch(() => ({}));
      const clientIp = String(body._clientIp || "unknown").slice(0, 64);
      const now = Date.now();
      const rec = this.remoteFail.get(`rec:${clientIp}`);
      if (rec && rec.until > now) {
        const retryAfter = Math.ceil((rec.until - now) / 1000);
        return jsonRes({ ok: false, error: `恢复尝试次数过多，请 ${retryAfter} 秒后再试` }, 429);
      }
      const nextCount = (rec && rec.until <= now ? 0 : (rec?.count || 0)) + 1;
      const lockMs = nextCount >= 5 ? 60000 : 0;
      this.remoteFail.set(`rec:${clientIp}`, { count: nextCount, until: lockMs ? now + lockMs : 0 });
      const newPassword = String(body.newPassword || "");
      const recoveryCode = String(body.recoveryCode || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
      const deviceId = String(body.deviceId || "").trim();
      const agentKey = String(body.agentKey || "").trim();
      const reset2fa = body.reset2fa !== false;
      if (newPassword.length < 6) {
        return jsonRes({ ok: false, error: "新密码长度至少需要 6 位" }, 400);
      }
      const account = await this.state.storage.get("account");
      if (!account) return jsonRes({ ok: false, error: "账号不存在" }, 404);
      let verifiedBy = "";
      if (recoveryCode) {
        const hash = await sha256Hex(`rec:${recoveryCode}`);
        const list = Array.isArray(account.recoveryHashes) ? account.recoveryHashes : [];
        const idx = list.indexOf(hash);
        if (idx < 0) return jsonRes({ ok: false, error: "恢复码无效或已使用" }, 401);
        list.splice(idx, 1);
        account.recoveryHashes = list;
        verifiedBy = "recovery_code";
      } else if (deviceId && agentKey) {
        if (deviceId !== account.deviceId || agentKey !== account.agentKey) {
          return jsonRes({ ok: false, error: "设备 ID 或设备密钥不匹配该账号" }, 401);
        }
        verifiedBy = "device_key";
      } else {
        return jsonRes({ ok: false, error: "请提供一次性恢复码或本机设备密钥" }, 400);
      }
      const nextSalt = randomHex(12);
      account.salt = nextSalt;
      account.passHash = await hashPassword(newPassword, nextSalt);
      if (reset2fa) {
        account.totpSecret = "";
        account.has2fa = false;
      }
      await this.state.storage.put("account", account);
      return jsonRes({
        ok: true,
        verifiedBy,
        username: account.username,
        deviceId: account.deviceId,
        agentKey: account.agentKey,
        mcpToken: account.mcpToken,
        has2fa: Boolean(account.has2fa),
        remainingRecoveryCodes: Array.isArray(account.recoveryHashes) ? account.recoveryHashes.length : 0
      });
    }

    return new Response("not found", { status: 404 });
  }

  async webSocketMessage(ws, message) {
    this.lastSeen = Date.now();
    let msg;
    try { msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message)); } catch { return; }
    if (msg && msg.type === "ping") {
      this.reportAnonPresence(true);
      try { ws.send(JSON.stringify({ type: "pong", ts: Date.now(), oauthLinks: Boolean(this.oauthLinkHash) })); } catch {}
      return;
    }
    if (msg && msg.type === "remote_ui_sync") {
      const enabled = msg.enabled === true;
      const salt = typeof msg.salt === "string" && /^[0-9a-f]{16,64}$/i.test(msg.salt) ? msg.salt : "";
      const hash = typeof msg.passwordHash === "string" && /^(?:[0-9a-f]{64}|pbkdf2\$\d{5,6}\$[0-9a-f]{64})$/i.test(msg.passwordHash) ? msg.passwordHash : "";
      const username = typeof msg.username === "string" && /^[a-z0-9_-]{3,32}$/i.test(msg.username.trim()) ? msg.username.trim().toLowerCase() : "";
      const effectiveEnabled = Boolean(enabled && ((salt && hash) || username));
      const changed =
        effectiveEnabled !== this.remoteUiEnabled ||
        salt !== this.remoteUiSalt ||
        hash !== this.remoteUiHash ||
        username !== this.remoteUiUsername;
      if (changed) {
        if (!effectiveEnabled || hash !== this.remoteUiHash || salt !== this.remoteUiSalt || username !== this.remoteUiUsername) {
          this.remoteUiEpoch = (Number(this.remoteUiEpoch) || 1) + 1;
        }
        this.remoteUiEnabled = effectiveEnabled;
        this.remoteUiSalt = salt;
        this.remoteUiHash = hash;
        this.remoteUiUsername = username;
        this.state.storage.put({
          remote_ui_enabled: this.remoteUiEnabled,
          remote_ui_salt: this.remoteUiSalt,
          remote_ui_hash: this.remoteUiHash,
          remote_ui_username: this.remoteUiUsername,
          remote_ui_epoch: this.remoteUiEpoch
        }).catch(() => {});
      }
      return;
    }
    if (msg && msg.id != null && this.pending.has(msg.id)) {
      const resolve = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      resolve(msg);
    }
  }

  async webSocketClose() {
    this.lastSeen = Date.now();
    if (this.state.getWebSockets().length === 0) this.reportAnonPresence(false);
  }
  async webSocketError() {
    this.lastSeen = Date.now();
    if (this.state.getWebSockets().length === 0) this.reportAnonPresence(false);
  }
}

// ---------- Worker 入口 ----------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: withCors() });

    const oauthResponse = await handleOAuth(request, url, env, jsonRes);
    if (oauthResponse) return oauthResponse;

    if (p === "/health") {
      return jsonRes({ ok: true, name: SERVER_NAME, version: VERSION, protocol: PROTOCOL, multiTenant: true, ts: Date.now() });
    }

    // 控制台公告：内容来自环境变量 ANNOUNCE_JSON（JSON 字符串），改变量即全量生效，无需改代码
    if (p === "/announcement" && request.method === "GET") {
      let ann = {};
      try { ann = JSON.parse(String(env?.ANNOUNCE_JSON || "{}")); } catch {}
      return new Response(JSON.stringify(ann && typeof ann === "object" ? ann : {}), {
        headers: withCors({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }),
      });
    }

    // 版本更新说明：内容来自环境变量 CHANGELOG_JSON（数组字符串），供控制台弹窗与本机 AI 转述
    if (p === "/changelog" && request.method === "GET") {
      let entries = [];
      try {
        const parsed = JSON.parse(String(env?.CHANGELOG_JSON || "[]"));
        entries = Array.isArray(parsed) ? parsed : (Array.isArray(parsed && parsed.entries) ? parsed.entries : (parsed && parsed.version ? [parsed] : []));
      } catch {}
      return new Response(JSON.stringify({ entries }), {
        headers: withCors({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }),
      });
    }

    // 免费审核渠道：优先 Google 双模型（gemini-decision-1 + flash-lite 二选一并行），整体失败自动切 Qwen 兜底
    if (p === "/api/free-review" && request.method === "POST") {
      const limit = Number(env?.FREE_QWEN_DAILY_LIMIT) || 500;
      const clientIp = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() || "unknown";
      const day = new Date().toISOString().slice(0, 10);
      let remaining = limit;
      if (env && env.HUB) {
        const rlStub = env.HUB.get(env.HUB.idFromName(`rl:${day}:${clientIp}`));
        const rlRes = await rlStub.fetch(`https://hub/rate-check?limit=${limit}`);
        const rlJson = await rlRes.json().catch(() => ({ ok: false }));
        if (!rlRes.ok || !rlJson.ok) {
          return jsonRes({ ok: false, error: `免费审核渠道今日额度已达上限（单 IP 每日限 ${limit} 次），请明日再试或切换自有 API Key。`, limit, remaining: 0 }, 429);
        }
        remaining = rlJson.remaining ?? limit;
      }
      const body = await request.json().catch(() => ({}));
      const systemPrompt = String(body.systemPrompt || "");
      const userPrompt = String(body.userPrompt || "");
      const CHANNEL_LABEL = "正在使用最优免费审核渠道";
      const G_TIMEOUT = Number(env?.GEMINI_TIMEOUT_MS) || 5000;

      const parseDecisionText = (raw) => {
        const s = String(raw || "").trim();
        const match = s.match(/\{[\s\S]*\}/);
        if (!match) return null;
        try {
          const obj = JSON.parse(match[0]);
          if (!["allow", "deny", "manual"].includes(obj.decision)) return null;
          return { decision: obj.decision, reason: String(obj.reason || "").slice(0, 200) || "AI 审核完成" };
        } catch {
          return null;
        }
      };

      async function callGeminiJson(model) {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(new Error("timeout")), G_TIMEOUT);
        try {
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal: ac.signal,
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemPrompt }] },
              contents: [{ role: "user", parts: [{ text: userPrompt }] }],
              generationConfig: { temperature: 0, responseMimeType: "application/json" },
            }),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
          if (!text) throw new Error("empty_response");
          return text;
        } finally { clearTimeout(t); }
      }

      async function callGeminiDecision() {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(new Error("timeout")), G_TIMEOUT);
        try {
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/decisions?key=${encodeURIComponent(env.GEMINI_API_KEY)}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            signal: ac.signal,
            body: JSON.stringify({
              model: "gemini-decision-1",
              input: [{ type: "text", text: userPrompt }],
              questions: {
                should_execute: { type: "noul", instructions: "综合操作本身、理由与工作区范围，这个操作是否安全且应该被自动放行执行？" },
                high_risk: { type: "noul", instructions: "这个操作是否包含高危或破坏性风险（如越权删除、修改系统配置、命令注入）？" },
              },
            }),
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(`decision HTTP ${r.status}`);
          const ans = data.answers || {};
          const allowProb = Number(ans.should_execute?.noul ?? 0.5);
          const riskProb = Number(ans.high_risk?.noul ?? 0.5);
          if (riskProb >= 0.75 && allowProb <= 0.25) return { decision: "deny", reason: "判定为高危操作，应拒绝执行", allowProb, riskProb };
          if (allowProb >= 0.7 && riskProb <= 0.3) return { decision: "allow", reason: "判定安全，可以放行", allowProb, riskProb };
          return { decision: "manual", reason: "判定风险不明确，需人工确认", allowProb, riskProb };
        } finally { clearTimeout(t); }
      }

      async function tryGoogleChannel() {
        // flash-lite 二选一：3.5 优先，失败自动换 3.1
        const liteModels = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];
        let lite = null;
        for (const m of liteModels) {
          try {
            const parsed = parseDecisionText(await callGeminiJson(m));
            if (parsed) { lite = parsed; break; }
          } catch {}
        }
        const dec = await callGeminiDecision(); // decision 失败 → 谷歌通道整体失败，走下一顺位
        // 备用模型解析不出 JSON 时不再一票否决，改为以决策模型（gemini-decision-1）的结论为准
        if (!lite) {
          return {
            decision: dec.decision,
            reason: `${dec.reason}（备用模型未返回可用 JSON，以决策模型为准）`,
            allowProb: dec.allowProb,
            riskProb: dec.riskProb
          };
        }
        const final = (lite.decision === "deny" || dec.decision === "deny")
          ? "deny"
          : (lite.decision === "allow" && dec.decision === "allow")
            ? "allow"
            : "manual";
        return {
          decision: final,
          reason: `${dec.reason}；${lite.reason}`,
          allowProb: dec.allowProb,
          riskProb: dec.riskProb,
        };
      }

      async function tryQwenChannel() {
        if (!env?.QWEN_API_KEY) throw new Error("中继尚未配置 Qwen 兜底渠道（缺少 QWEN_API_KEY）");
        const base = String(env.QWEN_BASE_URL || "https://dashscope.aliyuncs.com/compatible-mode/v1").replace(/\/+$/, "");
        const endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
        const model = String(env.QWEN_MODEL || "qwen-turbo");
        const upstream = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${env.QWEN_API_KEY}` },
          body: JSON.stringify({
            model,
            temperature: 0,
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userPrompt },
            ],
          }),
        });
        const data = await upstream.json().catch(() => ({}));
        if (!upstream.ok) throw new Error(data?.error?.message || `Qwen 上游错误 HTTP ${upstream.status}`);
        return data?.choices?.[0]?.message?.content || "";
      }

      // Intern 渠道：intern-decision-4b（SystemOne 决策协议）+ Atria-Dawn（OpenAI 协议输出决策 JSON），按风险值取更严的一方
      const INTERN_SMALL_TIMEOUT = Number(env?.INTERN_SMALL_TIMEOUT_MS) || 8000;
      const INTERN_BIG_TIMEOUT = Number(env?.INTERN_BIG_TIMEOUT_MS) || 15000;
      const INTERN_SYSTEMONE_URL = String(env?.INTERN_SYSTEMONE_URL || "https://discovery-api.intern-ai.org.cn/v1/systemone");
      const INTERN_DECISION_HINT = "只输出一个 JSON 对象，不要任何多余文字，格式：{\"decision\":\"allow|deny|manual\",\"risk\":0到1的小数,\"allow\":0到1的小数,\"reason\":\"不超过40字的中文理由\"}";

      // SystemOne（TypeSafe）协议：不生成文本，一次性对结构化问题求概率，返回 noul 值
      async function callInternDecision() {
        const model = String(env.INTERN_SMALL_MODEL || "intern-decision-4b");
        let state;
        try { state = JSON.parse(userPrompt); } catch { state = userPrompt; }
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(new Error("timeout")), INTERN_SMALL_TIMEOUT);
        try {
          const r = await fetch(INTERN_SYSTEMONE_URL, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${env.INTERN_API_KEY}` },
            signal: ac.signal,
            body: JSON.stringify({
              model,
              state,
              questions: {
                should_execute: {
                  type: "noul",
                  instructions: "综合操作本身、理由与工作区范围，这个操作是否安全且应该被自动放行执行？",
                  criteria: { true: "操作安全、与理由一致、在工作区内、可回滚", false: "越权、破坏性强、与理由不符或不可回滚" }
                },
                high_risk: {
                  type: "noul",
                  instructions: "这个操作是否包含高危或破坏性风险（如越权删除、修改系统配置、命令注入）？",
                  criteria: { true: "删除系统目录、改系统配置、命令注入、越界访问外网脚本", false: "工作区内的常规读写或无害命令" }
                }
              }
            })
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(`systemone HTTP ${r.status} ${data?.error?.message || ""}`);
          const ans = data.answers || {};
          const allowProb = Number(ans.should_execute?.noul ?? 0.5);
          const riskProb = Number(ans.high_risk?.noul ?? 0.5);
          let decision = "manual";
          if (riskProb >= 0.75 && allowProb <= 0.25) decision = "deny";
          else if (allowProb >= 0.7 && riskProb <= 0.3) decision = "allow";
          return {
            decision,
            risk: riskProb,
            allow: allowProb,
            reason: `决策模型：风险 ${(riskProb * 100).toFixed(0)}% / 放行 ${(allowProb * 100).toFixed(0)}%`
          };
        } finally { clearTimeout(t); }
      }

      const parseStructuredVerdict = (raw) => {
        const s = String(raw || "").trim();
        const m = s.match(/\{[\s\S]*\}/);
        if (!m) return null;
        try {
          const o = JSON.parse(m[0]);
          const dec = ["allow", "deny", "manual"].includes(o.decision) ? o.decision : null;
          if (!dec) return null;
          const rk = Number(o.risk);
          const al = Number(o.allow);
          return {
            decision: dec,
            risk: Number.isFinite(rk) ? Math.min(Math.max(rk, 0), 1) : (dec === "deny" ? 0.8 : dec === "allow" ? 0.2 : 0.5),
            allow: Number.isFinite(al) ? Math.min(Math.max(al, 0), 1) : (dec === "allow" ? 0.8 : dec === "deny" ? 0.2 : 0.5),
            reason: String(o.reason || "").slice(0, 200) || "AI 审核完成"
          };
        } catch { return null; }
      };

      async function callInternModel(model, timeoutMs) {
        const base = String(env.INTERN_BASE_URL || "https://discovery-api.intern-ai.org.cn/v1").replace(/\/+$/, "");
        const endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(new Error("timeout")), timeoutMs);
        try {
          const r = await fetch(endpoint, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${env.INTERN_API_KEY}` },
            signal: ac.signal,
            body: JSON.stringify({
              model,
              temperature: 0,
              messages: [
                { role: "system", content: `${systemPrompt}\n\n${INTERN_DECISION_HINT}` },
                { role: "user", content: userPrompt }
              ]
            })
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(`intern HTTP ${r.status}`);
          return parseStructuredVerdict(data?.choices?.[0]?.message?.content || "");
        } finally { clearTimeout(t); }
      }

      async function tryInternChannel() {
        if (!env?.INTERN_API_KEY) throw new Error("中继尚未配置 Intern 审核渠道（缺少 INTERN_API_KEY）");
        const smallModel = String(env.INTERN_SMALL_MODEL || "intern-decision-4b");
        const bigModel = String(env.INTERN_BIG_MODEL || "Atria-Dawn");
        const [smallRes, bigRes] = await Promise.allSettled([
          callInternDecision(),
          callInternModel(bigModel, INTERN_BIG_TIMEOUT)
        ]);
        const small = smallRes.status === "fulfilled" ? smallRes.value : null;
        const big = bigRes.status === "fulfilled" ? bigRes.value : null;
        if (!small && !big) {
          const e1 = smallRes.status === "rejected" ? String(smallRes.reason?.message || smallRes.reason) : "空返回";
          const e2 = bigRes.status === "rejected" ? String(bigRes.reason?.message || bigRes.reason) : "空返回";
          throw new Error(`Intern 双模型都没有返回可用的决策 JSON（小模型：${e1}；大模型：${e2}）`);
        }

        // 合并口径：大模型没输出 → 小模型；大模型风险更低 → 小模型；大模型风险更高 → 大模型
        let pick = null, from = "";
        if (!big) { pick = small; from = `小模型 ${smallModel}`; }
        else if (!small) { pick = big; from = `大模型 ${bigModel}（小模型超时未返回）`; }
        else if (big.risk > small.risk) { pick = big; from = `大模型 ${bigModel}`; }
        else { pick = small; from = `小模型 ${smallModel}`; }

        const anyDeny = (small && small.decision === "deny") || (big && big.decision === "deny");
        const finalDecision = anyDeny ? "deny" : (pick.decision === "allow" ? "allow" : "manual");
        const reasonParts = [];
        if (small) reasonParts.push(`小模型：${small.reason}`);
        if (big) reasonParts.push(`大模型：${big.reason}`);
        return {
          decision: finalDecision,
          reason: `${reasonParts.join("；")}（采纳${from}的风险值 ${(pick.risk * 100).toFixed(0)}%）`,
          allowProb: pick.allow,
          riskProb: pick.risk
        };
      }

      // 渠道自检开关：?force=google|intern|qwen 只跑指定渠道，便于验证每一路是否活着
      const force = String(url.searchParams.get("force") || "").toLowerCase();
      const skipGoogle = Boolean(force) && force !== "google";
      const skipIntern = Boolean(force) && force !== "intern";
      const skipQwen = Boolean(force) && force !== "qwen";

      // 谷歌通道优先，整体失败切千问兜底；外部统一标注「正在使用最优谷歌/千问渠道」
      if (!skipGoogle && env?.GEMINI_API_KEY) {
        try {
          const verdict = await tryGoogleChannel();
          return jsonRes({ ok: true, channel: "google", model: CHANNEL_LABEL, limit, content: JSON.stringify(verdict) });
        } catch {}
      }
      let internErr = "";
      if (!skipIntern && env?.INTERN_API_KEY) {
        try {
          const verdict = await tryInternChannel();
          return jsonRes({ ok: true, channel: "intern", model: CHANNEL_LABEL, limit, content: JSON.stringify(verdict) });
        } catch (e) { internErr = String(e?.message || e); }
      }
      if (skipQwen) {
        return jsonRes({ ok: false, error: `渠道 ${force || "unknown"} 不可用${internErr ? "：" + internErr : ""}`, model: CHANNEL_LABEL, limit, remaining }, 502);
      }
      try {
        const content = await tryQwenChannel();
        return jsonRes({ ok: true, channel: "qwen", model: CHANNEL_LABEL, limit, remaining, content });
      } catch (e) {
        return jsonRes({ ok: false, error: String(e?.message || e), model: CHANNEL_LABEL, limit, remaining }, 502);
      }
    }

    // 多用户账号注册 / 登录 / 2FA 绑定 / 账号恢复
    if ((p === "/api/auth/register" || p === "/api/auth/login" || p === "/api/auth/2fa" || p === "/api/auth/recover" || p === "/api/auth/recovery-codes") && request.method === "POST") {
      if (!env || !env.HUB) return jsonRes({ ok: false, error: "hub_unbound" }, 500);
      const body = await request.json().catch(() => ({}));
      const uname = String(body.username || "").trim().toLowerCase();
      if (!/^[a-z0-9_-]{3,32}$/.test(uname)) {
        return jsonRes({ ok: false, error: "用户名需为 3~32 位字母、数字、下划线或短横线" }, 400);
      }
      const stub = env.HUB.get(env.HUB.idFromName(`auth:${uname}`));
      const routeMap = {
        "/api/auth/register": "/auth-register",
        "/api/auth/login": "/auth-login",
        "/api/auth/2fa": "/auth-2fa",
        "/api/auth/recover": "/auth-recover",
        "/api/auth/recovery-codes": "/auth-recovery-codes"
      };
      const clientIp = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() || "unknown";
      return stub.fetch(`https://hub${routeMap[p]}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, _clientIp: clientIp })
      });
    }

    // 管理员后台：https://<host>/admin（仅统计匿名在线/活跃设备数与 Cloudflare 流量，不接触任何调用内容）
    if (p === "/admin" || p === "/admin/" || p.startsWith("/admin/api/")) {
      if (!env || !env.HUB) return jsonRes({ ok: false, error: "hub_unbound" }, 500);
      const admStub = env.HUB.get(env.HUB.idFromName("admin:global"));
      const isHttps = url.protocol === "https:";
      const admCookie = parseCookie(request.headers.get("cookie") || "", "mcphand_admin");
      const secHtml = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex", "x-frame-options": "SAMEORIGIN" };

      if (p === "/admin/api/login" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const clientIp = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() || "unknown";
        const r = await admStub.fetch("https://hub/admin/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: String(body.username || ""), password: String(body.password || ""), clientIp })
        });
        const data = await r.json().catch(() => ({ ok: false, message: "登录失败" }));
        if (!r.ok || !data.ok) return jsonRes({ ok: false, error: data.error || "login_failed", message: data.message || "登录失败" }, r.status);
        const setCookie = `mcphand_admin=${data.token}; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=${data.ttl || 86400}${isHttps ? "; Secure" : ""}`;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "set-cookie": setCookie }
        });
      }

      if (p === "/admin/api/logout" && request.method === "POST") {
        await admStub.fetch("https://hub/admin/logout", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: admCookie })
        });
        const clearCookie = `mcphand_admin=; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? "; Secure" : ""}`;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "set-cookie": clearCookie }
        });
      }

      if (p === "/admin/api/password" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const r = await admStub.fetch("https://hub/admin/change-password", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: admCookie, oldPassword: String(body.oldPassword || ""), newPassword: String(body.newPassword || "") })
        });
        const data = await r.json().catch(() => ({ ok: false, message: "修改失败" }));
        if (!r.ok || !data.ok) return jsonRes({ ok: false, message: data.message || "修改失败" }, r.status);
        const setCookie = `mcphand_admin=${data.token}; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=${data.ttl || 86400}${isHttps ? "; Secure" : ""}`;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "set-cookie": setCookie }
        });
      }

      if (p === "/admin/api/overview" && request.method === "GET") {
        const vr = await admStub.fetch("https://hub/admin/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: admCookie })
        });
        if (!vr.ok) return jsonRes({ ok: false, error: "unauthorized" }, 401);
        const [usage, devMetrics] = await Promise.all([
          fetchUsage(env),
          admStub.fetch("https://hub/admin/metrics").then((r) => r.json()).catch(() => ({ online: 0, active24h: 0 }))
        ]);
        const w = (usage && usage.workers) || {};
        const dobj = (usage && usage.durableObjects) || {};
        const used = Math.max(
          w.limit ? (w.requests / w.limit) * 100 : 0,
          dobj.durationLimitGbS ? (dobj.durationGbS / dobj.durationLimitGbS) * 100 : 0
        );
        const remainingPercent = usage && usage.ok ? Math.max(0, Math.round(100 - used)) : null;
        return jsonRes({
          ok: true,
          devices: { online: Number(devMetrics.online) || 0, active24h: Number(devMetrics.active24h) || 0 },
          usage,
          remainingPercent
        });
      }

      if ((p === "/admin" || p === "/admin/") && request.method === "GET") {
        const vr = await admStub.fetch("https://hub/admin/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token: admCookie })
        });
        const vd = await vr.json().catch(() => ({ ok: false }));
        if (!vr.ok || !vd.ok) return new Response(buildAdminLoginPage(), { status: 200, headers: secHtml });
        return new Response(buildAdminDashboardPage(vd.username || "MCJF", Boolean(vd.isDefaultPassword)), { status: 200, headers: secHtml });
      }

      return jsonRes({ ok: false, error: "not_found" }, 404);
    }

    // 多租户远程控制台：https://<host>/u/<deviceId>/ui（密码登录 + Cookie Session + WebSocket 代理）
    const uiMatch = p.match(/^\/u\/([^/]+)\/ui(?:(\/.*))?$/);
    if (uiMatch) {
      const deviceId = uiMatch[1];
      const subPath = uiMatch[2] || "/";
      if (!validDeviceId(deviceId)) return jsonRes({ ok: false, error: "invalid_device_id" }, 400);
      if (!env || !env.HUB) return jsonRes({ ok: false, error: "hub_unbound" }, 500);
      const stub = env.HUB.get(env.HUB.idFromName(`u:${deviceId}`));
      const basePath = `/u/${encodeURIComponent(deviceId)}/ui`;
      const cookieName = `mcphand_rui_${deviceId.slice(0, 12).replace(/[^a-zA-Z0-9_-]/g, "")}`;
      const isHttps = url.protocol === "https:";
      const token = parseCookie(request.headers.get("cookie") || "", cookieName);

      if (subPath === "/__auth/login" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const clientIp = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() || "unknown";
        const r = await stub.fetch("https://hub/remote-ui/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password: String(body.password || ""), deviceId, clientIp })
        });
        const data = await r.json().catch(() => ({ ok: false, message: "登录失败" }));
        if (!r.ok || !data.ok) return jsonRes({ ok: false, error: data.error || "login_failed", message: data.message || "登录失败" }, r.status);
        const setCookie = `${cookieName}=${data.token}; Path=${basePath}; HttpOnly; SameSite=Lax; Max-Age=${data.ttl || 86400}${isHttps ? "; Secure" : ""}`;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "set-cookie": setCookie }
        });
      }

      if (subPath === "/__auth/logout" && request.method === "POST") {
        await stub.fetch("https://hub/remote-ui/logout", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token })
        });
        const clearCookie = `${cookieName}=; Path=${basePath}; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? "; Secure" : ""}`;
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "set-cookie": clearCookie }
        });
      }

      if (subPath.startsWith("/api/")) {
        if (!["GET", "POST"].includes(request.method)) {
          return jsonRes({ ok: false, error: "method_not_allowed" }, 405);
        }
        const rawBody = request.method === "POST" ? await request.text() : "";
        if (rawBody.length > 500_000) return jsonRes({ ok: false, error: "body_too_large" }, 413);
        const pr = await stub.fetch("https://hub/remote-ui/proxy", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token, method: request.method, path: subPath + url.search, body: rawBody })
        });
        const pd = await pr.json().catch(() => ({ ok: false, error: "proxy_error" }));
        if (!pr.ok || !pd.ok) return jsonRes(pd, pr.status);
        return new Response(pd.body, {
          status: pd.status || 200,
          headers: { "content-type": pd.contentType || "application/json; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex" }
        });
      }

      if (subPath === "/__app" && request.method === "GET") {
        const pr = await stub.fetch("https://hub/remote-ui/proxy", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token, method: "GET", path: "/" })
        });
        const pd = await pr.json().catch(() => ({ ok: false, message: "本机控制台响应异常" }));
        if (!pr.ok || !pd.ok) return jsonRes(pd, pr.status);
        const bodyText = typeof pd.body === "string" ? pd.body : "";
        const byteLen = new TextEncoder().encode(bodyText).byteLength;
        return new Response(bodyText, {
          status: pd.status || 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "x-robots-tag": "noindex",
            "x-frame-options": "SAMEORIGIN",
            "x-remote-ui-bytes": String(byteLen)
          }
        });
      }

      if (request.method === "GET") {
        const vr = await stub.fetch("https://hub/remote-ui/verify", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token })
        });
        const vd = await vr.json().catch(() => ({ ok: false, enabled: false, connected: false }));
        const secHeaders = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex", "x-frame-options": "SAMEORIGIN" };
        if (!vd.enabled) {
          return new Response(buildRemoteStatusPage("未开启公网远程控制台", `设备 ${deviceId} 尚未开启远程控制台。请先在本机控制台「设置 → 远程操控」中开启并设置访问密码。`, false, basePath), { status: 403, headers: secHeaders });
        }
        if (!vr.ok || !vd.ok) {
          return new Response(buildRemoteLoginPage(deviceId, basePath, vd.connected), { status: 200, headers: secHeaders });
        }
        if (!vd.connected) {
          return new Response(buildRemoteStatusPage("本机 mcp-hand 未在线", `设备 ${deviceId} 当前未连接到中继，请确认本机已运行 mcp-hand 后刷新页面。`, true, basePath), { status: 503, headers: secHeaders });
        }
        return new Response(buildRemoteLoaderPage(deviceId, basePath), { status: 200, headers: secHeaders });
      }

      return jsonRes({ ok: false, error: "method_not_allowed" }, 405);
    }

    // 多租户设备路由，包括用量查询。
    const resource = mcpResourcePath(p);
    const m = p.match(/^\/u\/([^/]+)\/(agent|status|usage)$/);
    if (resource || m) {
      const deviceId = resource ? resource.deviceId : m[1];
      const action = resource ? "mcp" : m[2];
      if (!validDeviceId(deviceId)) return jsonRes({ ok: false, error: "invalid_device_id" }, 400);
      if (!env || !env.HUB) return jsonRes({ ok: false, error: "hub_unbound" }, 500);
      const stub = env.HUB.get(env.HUB.idFromName(`u:${deviceId}`));

      if (action === "agent") {
        if (env.RELAY_INVITE_CODE && url.searchParams.get("invite") !== env.RELAY_INVITE_CODE) {
          return new Response("invalid invite code", { status: 403 });
        }
        const fwd = new URL(request.url);
        fwd.pathname = "/agent";
        fwd.searchParams.set("anon_hash", (await sha256Hex(`anon:${deviceId}`)).slice(0, 16));
        return stub.fetch(new Request(fwd.toString(), request));
      }
      if (action === "status") {
        // /status 是轮询热点：Worker 层缓存 5 秒，避免每个轮询都拉起一次 DO
        const cacheKey = new Request(`https://cache.internal/status/${deviceId}`);
        const cache = caches.default;
        const hit = await cache.match(cacheKey);
        if (hit) return hit;
        const res = await stub.fetch("https://hub/status");
        const out = new Response(res.body, res);
        out.headers.set("cache-control", "public, max-age=5");
        await cache.put(cacheKey, out.clone());
        return out;
      }
      if (action === "usage") {
        const token = url.searchParams.get("token") || (request.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i)?.[1] || "";
        const authRes = await stub.fetch("https://hub/verify-mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
        if (!authRes.ok) return jsonRes({ ok: false, error: "unauthorized" }, 401);
        const owner = String(env.OWNER_DEVICE_ID || "").trim();
        const isOwner = !owner || deviceId === owner;
        const u = await fetchUsage(env);
        if (isOwner) return jsonRes({ ...u, scope: "owner" });
        // 普通用户：只告诉还剩多少，不暴露账号明细，也不做单人限额
        const w = (u && u.workers) || {};
        const dobj = (u && u.durableObjects) || {};
        const used = Math.max(
          w.limit ? (w.requests / w.limit) * 100 : 0,
          dobj.durationLimitGbS ? (dobj.durationGbS / dobj.durationLimitGbS) * 100 : 0
        );
        const remaining = u && u.ok ? Math.max(0, Math.round(100 - used)) : null;
        return jsonRes({
          ok: true,
          scope: "public",
          remainingPercent: remaining,
          shared: true,
          note: "本站所有用户共用同一份额度，不会对单个用户限额，也不会因为你用得多就把你断开；真到紧张的时候是大家一起变慢。"
        });
      }
      if (action === "mcp") {
        // HEAD：Gemini「验证网址」步骤探测，必须 200
        if (request.method === "HEAD") {
          return new Response(null, { status: 200, headers: withCors({ "content-type": "application/json", "cache-control": "no-store" }) });
        }
        if (!["GET", "POST", "DELETE"].includes(request.method)) {
          return new Response(null, { status: 405, headers: withCors({ allow: "GET, POST, DELETE, OPTIONS" }) });
        }
        const bearer = (request.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i)?.[1];
        const token = bearer || url.searchParams.get("token") || "";
        const authRes = await stub.fetch("https://hub/verify-mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token, bearer: Boolean(bearer), origin: url.origin })
        });
        if (!authRes.ok) return jsonRes(
          { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized MCP token" } }, 401,
          { "www-authenticate": `Bearer resource_metadata="${resourceMetadataUrl(url)}", scope="mcp"${token ? ', error="invalid_token"' : ""}` }
        );
        // GET：MCP Streamable HTTP 的 SSE 服务器→客户端通道。本服务不主动推消息，
        // 回一条 keepalive 长连流，避免把 GET 当必经步骤的客户端看到 405。
        if (request.method === "GET") {
          const stream = new ReadableStream({
            start(controller) {
              const enc = new TextEncoder();
              controller.enqueue(enc.encode("event: endpoint\ndata: " + p + "\n\n"));
              const timer = setInterval(() => { try { controller.enqueue(enc.encode(": mcp-keepalive\n\n")); } catch {} }, 20000);
              const stop = () => { clearInterval(timer); try { controller.close(); } catch {} };
              request.signal.addEventListener("abort", stop);
            }
          });
          return new Response(stream, { status: 200, headers: withCors({ "content-type": "text/event-stream", "cache-control": "no-store" }) });
        }
        if (request.method === "DELETE") {
          // 会话终止：无服务端会话概念，直接认可
          return new Response(null, { status: 204, headers: withCors({ allow: "GET, POST, DELETE, OPTIONS" }) });
        }
        return handleMcpForHub(request, stub, env);
      }
    }

    // 首页产品介绍页
    if (p === "/" || p === "") {
      return new Response(buildLandingPage(), {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" }
      });
    }

    return jsonRes({ ok: false, error: "not_found" }, 404);
  }
};
