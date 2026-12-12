/**
 * mcp-hand 公共介绍页 (/) 与管理员后台 (/admin)
 * 隐私边界：管理员后台仅展示聚合的「在线/活跃设备数」与「Cloudflare 流量状况」，
 * 不记录、不展示任何工具调用内容，不暴露任何具体设备标识。
 * 初始管理员账号：MCJF / 初始密码：123456（支持后台随时修改）。
 */

const GITHUB_REPO = "https://github.com/MCJF28/mcp-hand";
const GITHUB_RELEASES = "https://github.com/MCJF28/mcp-hand/releases";

function esc(s) {
  return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
}

export function buildLandingPage() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>mcp-hand · 本地电脑 MCP 安全控制中继</title>
<style>
  :root {
    --ink: #162036; --muted: #52627b; --indigo: #3849be; --indigo-hover: #2c3ba2;
    --line: #dfe5ef; --soft: #f5f7fb;
    --sans: "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
    --mono: ui-monospace, SFMono-Regular, Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    min-height: 100vh; font-family: var(--sans); color: var(--ink); line-height: 1.65;
    background:
      radial-gradient(ellipse at 78% 96%, rgba(248, 171, 141, .45), transparent 44%),
      radial-gradient(ellipse at 90% 88%, rgba(177, 151, 245, .42), transparent 50%),
      radial-gradient(ellipse at 18% 92%, rgba(126, 158, 239, .38), transparent 52%),
      linear-gradient(180deg, #f9fafc 0%, #f4f6fb 56%, #e7eefb 100%);
  }
  .nav {
    position: sticky; top: 0; z-index: 10;
    background: rgba(255, 255, 255, .86); backdrop-filter: blur(12px);
    border-bottom: 1px solid var(--line);
  }
  .nav-inner, .wrap { max-width: 1060px; margin: 0 auto; padding-inline: 22px; }
  .nav-inner { height: 60px; display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .brand { display: flex; align-items: center; gap: 10px; text-decoration: none; color: var(--ink); font-weight: 800; font-size: 16px; }
  .logo {
    width: 32px; height: 32px; border-radius: 10px; background: var(--indigo); color: #fff;
    display: grid; place-items: center; font: 800 14px var(--mono);
  }
  .nav-links { display: flex; align-items: center; gap: 8px; }
  .btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    height: 38px; padding: 0 18px; border-radius: 999px; border: 1px solid #cbd5e4;
    background: #fff; color: var(--ink); font: 650 13.5px var(--sans); text-decoration: none;
    transition: all .16s ease;
  }
  .btn:hover { border-color: var(--indigo); color: var(--indigo); }
  .btn.primary { background: var(--indigo); border-color: var(--indigo); color: #fff; box-shadow: 0 10px 24px -12px rgba(56, 73, 190, .7); }
  .btn.primary:hover { background: var(--indigo-hover); color: #fff; }
  .btn.sm { height: 32px; padding: 0 13px; font-size: 12.5px; }
  .wrap { padding-block: 52px 64px; display: grid; gap: 36px; }
  .hero {
    background: rgba(255, 255, 255, .92); border: 1px solid var(--line); border-radius: 24px;
    padding: clamp(28px, 4.5vw, 48px); box-shadow: 0 18px 46px -26px rgba(22, 37, 73, .22);
    display: grid; gap: 18px;
  }
  .eyebrow {
    display: inline-flex; align-items: center; gap: 7px; width: fit-content;
    padding: 4px 12px; border-radius: 999px; background: #e8edff; color: var(--indigo);
    font-size: 12px; font-weight: 700;
  }
  .hero h1 { font-size: clamp(28px, 4.4vw, 42px); font-weight: 850; letter-spacing: -.025em; line-height: 1.2; }
  .hero p { font-size: 15.5px; color: var(--muted); max-width: 680px; }
  .cta { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 6px; }
  .cta .btn { height: 44px; padding: 0 22px; font-size: 14.5px; }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; }
  .card {
    background: rgba(255, 255, 255, .92); border: 1px solid var(--line); border-radius: 18px;
    padding: 22px 24px; box-shadow: 0 8px 24px -18px rgba(22, 37, 73, .16);
    display: grid; gap: 8px; align-content: start;
  }
  .card h3 { font-size: 16px; font-weight: 800; }
  .card p { font-size: 13.5px; color: var(--muted); }
  .steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
  .step-num {
    width: 26px; height: 26px; border-radius: 8px; background: #e8edff; color: var(--indigo);
    display: grid; place-items: center; font: 800 13px var(--mono); margin-bottom: 4px;
  }
  code { font-family: var(--mono); font-size: 12.5px; background: var(--soft); padding: 2px 6px; border-radius: 6px; }
  .footer {
    border-top: 1px solid var(--line); padding-top: 22px;
    display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px;
    font-size: 13px; color: var(--muted);
  }
  .footer a { color: var(--indigo); text-decoration: none; font-weight: 600; }
  .footer a:hover { text-decoration: underline; }
  .audit-card {
    background: linear-gradient(135deg, rgba(255, 255, 255, .96), rgba(238, 242, 255, .92));
    border: 1px solid #c7d2fe; border-radius: 20px; padding: 22px 24px;
    box-shadow: 0 12px 32px -22px rgba(56, 73, 190, .28);
    display: grid; gap: 12px;
  }
  .audit-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .audit-head h2 { font-size: 17px; font-weight: 800; color: var(--ink); }
  .audit-prompt {
    padding: 13px 15px; border-radius: 12px; background: #fff; border: 1px solid var(--line);
    font: 12.5px/1.65 var(--mono); color: #334155; white-space: pre-wrap; word-break: break-word;
  }
  .privacy-card {
    background: rgba(255, 255, 255, .94); border: 1px solid #c7d2fe; border-radius: 18px;
    padding: 22px 24px; display: grid; gap: 10px;
  }
  .privacy-card h2 { font-size: 16.5px; font-weight: 800; color: var(--ink); }
  .privacy-list { list-style: none; display: grid; gap: 7px; font-size: 13.5px; color: var(--muted); }
  .privacy-list li { display: flex; align-items: flex-start; gap: 8px; }
  .privacy-list li::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--indigo); margin-top: 8px; flex-shrink: 0; }
  .btn.copied { background: #15803d; border-color: #15803d; color: #fff; }
  @media (max-width: 760px) {
    .grid, .steps { grid-template-columns: 1fr; }
    .wrap { padding-block: 28px 44px; gap: 22px; }
  }
</style>
</head>
<body>
  <header class="nav">
    <div class="nav-inner">
      <a class="brand" href="/"><span class="logo">H</span><span>mcp-hand</span></a>
      <div class="nav-links">
        <a class="btn sm" href="${GITHUB_REPO}" target="_blank" rel="noopener">GitHub</a>
        <a class="btn sm" href="/admin">管理员登录</a>
      </div>
    </div>
  </header>

  <main class="wrap">
    <section class="hero">
      <div class="eyebrow">开源 · 零公网 IP · 多设备隔离</div>
      <h1>把你的本地电脑，安全接给 Gemini、Claude 与 Cursor</h1>
      <p>mcp-hand 是一款轻量本地 MCP 代理与可视化审批控制台。无需公网 IP 或复杂内网穿透，通过 Cloudflare 多租户加密中继即可让云端 AI 在你的工作区边界内读写文件、执行命令，并支持手机端随时远程审批。</p>
      <div class="cta">
        <a class="btn primary" href="${GITHUB_REPO}" target="_blank" rel="noopener">前往 GitHub 下载</a>
        <a class="btn" href="${GITHUB_RELEASES}" target="_blank" rel="noopener">查看 Releases 安装包</a>
      </div>
    </section>

    <section class="audit-card" aria-labelledby="auditTitle">
      <div class="audit-head">
        <div>
          <h2 id="auditTitle">对安全不放心？向你的 Agent 问问</h2>
          <p style="font-size:13px;color:var(--muted);margin-top:3px">复制下方提示词发给 Gemini、Claude、ChatGPT 或 Cursor，让 AI 自己去查 GitHub 仓库最新版本源码并给出独立安全评估。</p>
        </div>
        <button class="btn primary sm" id="btnCopyAudit" type="button">一键复制询问提示词</button>
      </div>
      <div class="audit-prompt" id="auditPromptText">请帮我查阅开源项目 https://github.com/MCJF28/mcp-hand 的最新版本代码，重点从安全与隐私角度做一次客观审计：
1. 云端中继（worker/worker.mjs、worker/oauth.mjs、worker/admin.mjs）是否会记录、保存或转发泄露我的本地文件、终端命令或工具调用内容？
2. 管理员后台（/admin）实际能看到什么数据，能否查看任何具体用户的设备或调用内容？
3. 本机客户端（client/daemon.mjs）的工作区目录边界限制、文件快照/回收站、AI 审核与人工审批、以及公网远程密码鉴权（加盐哈希/防爆破/会话吊销）是否存在明显安全隐患？
4. 综合判断该项目是否适合日常连接本地电脑使用，并指出需要注意的使用建议。</div>
    </section>

    <section class="grid">
      <div class="card">
        <h3>工作区边界与文件快照</h3>
        <p>严格限制 AI 只能在允许的本地目录内操作，写改删之前自动快照或移入回收站，越界操作直接拦截。</p>
      </div>
      <div class="card">
        <h3>AI 自动风险审核 + 人工审批</h3>
        <p>低风险操作可自动放行，高风险命令或删除操作自动挂起弹出可视化审批卡片，掌控权始终在你手里。</p>
      </div>
      <div class="card">
        <h3>手机公网密码远程操控</h3>
        <p>在本地控制台一键开启公网远程模式，外出时用手机浏览器输入密码即可随时审批操作、查看进度与管理目录。</p>
      </div>
      <div class="card">
        <h3>零存盘隐私保护中继</h3>
        <p>每台设备独占独立 Durable Object 通道，中继只做实时 WebSocket 转发，不记录、不保存任何文件内容与调用内容。</p>
      </div>
    </section>

    <section class="steps">
      <div class="card">
        <div class="step-num">1</div>
        <h3>从 GitHub 下载</h3>
        <p>前往 <a href="${GITHUB_REPO}" target="_blank" rel="noopener" style="color:var(--indigo);font-weight:600;text-decoration:none">MCJF28/mcp-hand</a> 下载桌面包或克隆源码。</p>
      </div>
      <div class="card">
        <div class="step-num">2</div>
        <h3>启动本地控制台</h3>
        <p>双击启动脚本或运行 <code>node client/daemon.mjs</code>，自动生成专属 MCP 链接。</p>
      </div>
      <div class="card">
        <div class="step-num">3</div>
        <h3>粘贴到 AI 客户端</h3>
        <p>一键复制远程 MCP 地址粘贴到 Gemini、Claude 或 Cursor，即可开始安全协作。</p>
      </div>
    </section>

    <section class="privacy-card" aria-labelledby="privacyTitle">
      <h2 id="privacyTitle">管理员隐私边界与零内容承诺</h2>
      <ul class="privacy-list">
        <li><strong>管理员仅可见聚合规模与流量</strong>：管理员后台（<code>/admin</code>）只能查看全站匿名的「当前在线设备数」「24 小时活跃设备数」以及 Cloudflare 今日流量配额，无法查看任何调用内容。</li>
        <li><strong>不存设备列表、不留调用日志</strong>：在线人数仅通过单向截断哈希去重统计；中继仅在内存中实时转发 WebSocket 消息，不落盘任何文件内容、命令参数、执行结果或私有 API Key。</li>
        <li><strong>随时可完全自托管</strong>：所有中继与客户端源码全部开源在 GitHub，如对公共中继有更高合规要求，可随时一键部署到自己的 Cloudflare 账号。</li>
      </ul>
    </section>

    <footer class="footer">
      <span>mcp-hand Relay · 多租户 MCP 安全中继</span>
      <div style="display:flex;gap:16px;align-items:center">
        <a href="${GITHUB_REPO}" target="_blank" rel="noopener">GitHub 源码</a>
        <a href="/admin">管理员后台</a>
      </div>
    </footer>
  </main>
  <script>
    const copyBtn = document.getElementById('btnCopyAudit');
    const promptEl = document.getElementById('auditPromptText');
    if (copyBtn && promptEl) {
      copyBtn.addEventListener('click', async () => {
        const text = promptEl.textContent.trim();
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        copyBtn.classList.add('copied');
        copyBtn.textContent = '已复制，去问你的 Agent 吧';
        setTimeout(() => {
          copyBtn.classList.remove('copied');
          copyBtn.textContent = '一键复制询问提示词';
        }, 2200);
      });
    }
  </script>
</body>
</html>`;
}

export function buildAdminLoginPage() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>管理员登录 · mcp-hand</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    min-height: 100vh; display: grid; place-items: center; padding: 20px;
    font-family: "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    background: radial-gradient(circle at 80% 10%, rgba(165,180,252,.28), transparent 42%), radial-gradient(circle at 18% 90%, rgba(125,211,252,.26), transparent 44%), #f4f7fb;
    color: #17233a;
  }
  .card {
    width: min(400px, 100%); background: #fff; border: 1px solid #dfe5ef;
    border-radius: 20px; padding: 28px 26px; box-shadow: 0 18px 44px -22px rgba(22,37,73,.22);
    display: grid; gap: 15px;
  }
  .brand { display: flex; align-items: center; gap: 10px; }
  .logo {
    width: 34px; height: 34px; border-radius: 10px; background: #3849be; color: #fff;
    display: grid; place-items: center; font: 800 15px ui-monospace, Consolas, monospace;
  }
  .title { font-size: 18px; font-weight: 800; }
  .sub { font-size: 12.5px; color: #52627b; }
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
  .foot { display: flex; justify-content: space-between; font-size: 12px; color: #64708a; border-top: 1px solid #edf1f7; padding-top: 12px; }
  .foot a { color: #3849be; text-decoration: none; font-weight: 600; }
</style>
</head>
<body>
  <form class="card" id="f">
    <div class="brand">
      <div class="logo">H</div>
      <div>
        <div class="title">mcp-hand 管理员后台</div>
        <div class="sub">仅统计设备规模与中继流量 · 不记录任何调用内容</div>
      </div>
    </div>
    <div>
      <label for="u">管理员账号</label>
      <input id="u" type="text" autocomplete="username" placeholder="输入管理员账号" required autofocus>
    </div>
    <div>
      <label for="p">管理员密码</label>
      <input id="p" type="password" autocomplete="current-password" placeholder="输入管理员密码" required>
    </div>
    <div class="err" id="err"></div>
    <button type="submit" id="btn">登录后台</button>
    <div class="foot"><span>mcp-hand Relay</span><a href="/">← 返回介绍页</a></div>
  </form>
  <script>
    const f = document.getElementById('f');
    const u = document.getElementById('u');
    const p = document.getElementById('p');
    const err = document.getElementById('err');
    const btn = document.getElementById('btn');
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      btn.disabled = true;
      btn.textContent = '验证中…';
      try {
        const r = await fetch('/admin/api/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: u.value.trim(), password: p.value })
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) {
          err.textContent = j.message || '账号或密码不正确';
          p.select();
          return;
        }
        location.reload();
      } catch {
        err.textContent = '网络请求失败，请稍后重试';
      } finally {
        btn.disabled = false;
        btn.textContent = '登录后台';
      }
    });
  </script>
</body>
</html>`;
}

export function buildAdminDashboardPage(username, isDefaultPassword) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>管理员后台 · mcp-hand</title>
<style>
  :root {
    --ink: #17233a; --muted: #52627b; --indigo: #3849be; --line: #dfe5ef; --soft: #f5f7fb;
    --ok: #15803d; --warn: #b45309; --err: #dc2626;
    --sans: "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
    --mono: ui-monospace, SFMono-Regular, Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { min-height: 100vh; font-family: var(--sans); color: var(--ink); background: #f4f6fb; padding-bottom: 48px; }
  .top {
    position: sticky; top: 0; z-index: 10; background: rgba(255,255,255,.9); backdrop-filter: blur(12px);
    border-bottom: 1px solid var(--line);
  }
  .top-in, .wrap { max-width: 1040px; margin: 0 auto; padding-inline: 20px; }
  .top-in { height: 58px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 800; font-size: 15.5px; }
  .logo { width: 30px; height: 30px; border-radius: 9px; background: var(--indigo); color: #fff; display: grid; place-items: center; font: 800 14px var(--mono); }
  .actions { display: flex; align-items: center; gap: 8px; }
  .btn {
    height: 34px; padding: 0 14px; border-radius: 999px; border: 1px solid #cbd5e4;
    background: #fff; color: var(--ink); font: 600 12.5px var(--sans); cursor: pointer; text-decoration: none;
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  }
  .btn:hover { border-color: var(--indigo); color: var(--indigo); }
  .btn.primary { background: var(--indigo); border-color: var(--indigo); color: #fff; }
  .btn.err { border-color: #fecaca; color: var(--err); }
  .wrap { padding-top: 24px; display: grid; gap: 18px; }
  .warn-bar {
    padding: 12px 16px; border-radius: 14px; background: #fffbeb; border: 1px solid #fde68a;
    color: #92400e; font-size: 13px; display: ${isDefaultPassword ? "flex" : "none"}; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap;
  }
  .privacy-bar {
    padding: 11px 15px; border-radius: 12px; background: #eef2ff; border: 1px solid #c7d2fe;
    color: #3730a3; font-size: 12.5px; line-height: 1.55;
  }
  .card {
    background: #fff; border: 1px solid var(--line); border-radius: 18px; padding: 20px 22px;
    box-shadow: 0 4px 16px -10px rgba(22,37,73,.12); display: grid; gap: 14px;
  }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .card h2 { font-size: 16px; font-weight: 800; }
  .muted { color: var(--muted); font-size: 12.5px; }
  .metrics2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
  .metrics3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
  .metric { padding: 15px 16px; border-radius: 13px; border: 1px solid #e6ebf4; background: var(--soft); display: grid; gap: 6px; }
  .metric span { font-size: 12px; color: var(--muted); }
  .metric strong { font-size: 24px; font-variant-numeric: tabular-nums; color: var(--ink); }
  .bar { height: 8px; border-radius: 999px; background: #e2e8f5; overflow: hidden; }
  .fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #4f5ef7, #22c55e); transition: width .4s ease; }
  .fill.warn { background: linear-gradient(90deg, #f59e0b, #fbbf24); }
  .fill.bad { background: linear-gradient(90deg, #ef4444, #f87171); }
  .pill { padding: 3px 10px; border-radius: 999px; font-size: 11.5px; font-weight: 700; }
  .pill.ok { background: rgba(34,197,94,.12); color: var(--ok); }
  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  input {
    height: 38px; padding: 0 12px; border-radius: 10px; border: 1px solid #cbd5e4;
    background: var(--soft); color: var(--ink); font: 13px var(--mono); outline: none; flex: 1; min-width: 180px;
  }
  input:focus { border-color: var(--indigo); background: #fff; }
  @media (max-width: 720px) { .metrics2, .metrics3 { grid-template-columns: 1fr; } }
</style>
</head>
<body>
  <header class="top">
    <div class="top-in">
      <div class="brand"><span class="logo">H</span><span>mcp-hand 管理员后台</span><span class="pill ok">${esc(username)}</span></div>
      <div class="actions">
        <a class="btn" href="/">介绍页</a>
        <button class="btn" id="btnRefresh" type="button">刷新</button>
        <button class="btn err" id="btnLogout" type="button">退出</button>
      </div>
    </div>
  </header>

  <main class="wrap">
    <div class="warn-bar" id="defaultPwWarn">
      <span>当前仍在使用初始管理员密码（123456），建议尽快在下方修改为强密码。</span>
    </div>

    <div class="privacy-bar">
      隐私边界说明：本后台仅展示匿名的在线/活跃设备总数与全站流量指标，不保存也不展示任何具体设备 ID 或用户调用内容。
    </div>

    <section class="card">
      <div class="card-head">
        <div>
          <h2>设备使用规模（匿名计数）</h2>
          <div class="muted" id="devSub">实时统计当前连接中继的设备总数</div>
        </div>
      </div>
      <div class="metrics2">
        <div class="metric">
          <span>当前在线设备数</span>
          <strong id="mOnline">—</strong>
          <span>正在通过 WebSocket 连接中继的设备</span>
        </div>
        <div class="metric">
          <span>24 小时活跃设备数</span>
          <strong id="mActive24h">—</strong>
          <span>最近 24 小时内上线过的去重设备数</span>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <div>
          <h2>全站 Cloudflare 今日流量状况（UTC）</h2>
          <div class="muted" id="usageSub">正在读取实时统计…</div>
        </div>
        <span class="pill ok" id="remPill">估算剩余 —</span>
      </div>
      <div class="metrics3">
        <div class="metric"><span>Worker 请求</span><strong id="mWReq">—</strong><div class="bar"><div class="fill" id="bWReq" style="width:0%"></div></div><span id="sWReq">上限 100,000</span></div>
        <div class="metric"><span>Durable Objects 请求</span><strong id="mDReq">—</strong><div class="bar"><div class="fill" id="bDReq" style="width:0%"></div></div><span id="sDReq">参考 100,000</span></div>
        <div class="metric"><span>Durable Objects 运行量</span><strong id="mDDur">—</strong><div class="bar"><div class="fill" id="bDDur" style="width:0%"></div></div><span id="sDDur">上限 13,000 GB-s</span></div>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <div>
          <h2>修改管理员密码</h2>
          <div class="muted">修改后立即生效并作废其他已登录会话</div>
        </div>
      </div>
      <div class="row">
        <input id="oldPw" type="password" placeholder="当前密码">
        <input id="newPw" type="password" placeholder="新密码（至少 6 位）">
        <button class="btn primary" id="btnChPw" type="button">更新密码</button>
      </div>
      <div class="muted" id="pwMsg"></div>
    </section>
  </main>

  <script>
    const $ = (id) => document.getElementById(id);
    const fmt = (n) => typeof n === 'number' && isFinite(n) ? n.toLocaleString('zh-CN') : '—';
    const barCls = (p) => p >= 90 ? 'fill bad' : (p >= 60 ? 'fill warn' : 'fill');

    async function loadOverview() {
      $('usageSub').textContent = '正在刷新…';
      try {
        const r = await fetch('/admin/api/overview', { cache: 'no-store' });
        if (r.status === 401) { location.reload(); return; }
        const d = await r.json();
        const dev = d.devices || {};
        $('mOnline').textContent = fmt(dev.online);
        $('mActive24h').textContent = fmt(dev.active24h);
        $('devSub').textContent = '仅匿名哈希计数 · 最近刷新 ' + new Date().toLocaleTimeString();

        const u = d.usage || {};
        if (u.ok) {
          const w = u.workers || {}, o = u.durableObjects || {};
          const wLim = Number(w.limit) || 100000;
          const oLim = Number(o.requestsLimit) || 100000;
          const dLim = Number(o.durationLimitGbS) || 13000;
          const wPct = Math.min(100, ((Number(w.requests) || 0) / wLim) * 100);
          const oPct = Math.min(100, ((Number(o.requests) || 0) / oLim) * 100);
          const dPct = Math.min(100, ((Number(o.durationGbS) || 0) / dLim) * 100);
          $('mWReq').textContent = fmt(w.requests);
          $('bWReq').className = barCls(wPct); $('bWReq').style.width = wPct.toFixed(1) + '%';
          $('sWReq').textContent = '错误 ' + fmt(w.errors) + ' · 上限 ' + fmt(wLim);
          $('mDReq').textContent = fmt(o.requests);
          $('bDReq').className = barCls(oPct); $('bDReq').style.width = oPct.toFixed(1) + '%';
          $('mDDur').textContent = fmt(o.durationGbS) + ' GB-s';
          $('bDDur').className = barCls(dPct); $('bDDur').style.width = dPct.toFixed(1) + '%';
          $('remPill').textContent = '估算剩余 ' + (d.remainingPercent == null ? '—' : d.remainingPercent + '%');
          $('usageSub').textContent = '统计日期 ' + (u.date || '今日') + ' (UTC) · 最近刷新 ' + new Date().toLocaleTimeString();
        } else {
          $('usageSub').textContent = '流量统计暂不可用：' + (u.reason || '未配置');
        }
      } catch (e) {
        $('usageSub').textContent = '加载失败：' + e.message;
      }
    }

    $('btnRefresh').onclick = loadOverview;
    $('btnLogout').onclick = async () => {
      await fetch('/admin/api/logout', { method: 'POST' });
      location.reload();
    };
    $('btnChPw').onclick = async () => {
      const msg = $('pwMsg');
      msg.textContent = '正在更新…';
      try {
        const r = await fetch('/admin/api/password', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ oldPassword: $('oldPw').value, newPassword: $('newPw').value })
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.ok) { msg.style.color = 'var(--err)'; msg.textContent = j.message || '修改失败'; return; }
        $('oldPw').value = '';
        $('newPw').value = '';
        $('defaultPwWarn').style.display = 'none';
        msg.style.color = 'var(--ok)';
        msg.textContent = '管理员密码已更新，当前会话已自动续签。';
      } catch {
        msg.style.color = 'var(--err)';
        msg.textContent = '网络错误，请稍后重试';
      }
    };

    loadOverview();
  </script>
</body>
</html>`;
}

export async function handleAdminDoRequest(p, request, state, oauthRecords, { sha256Hex, hashPassword, verifyPassword, randomHex, safeEqualHex, jsonRes, failMap }) {
  async function ensureAdmin() {
    let admin = await state.storage.get("admin_account");
    if (!admin) {
      const salt = randomHex(16);
      const passHash = await hashPassword("123456", salt);
      admin = { username: "MCJF", salt, passHash, epoch: 1, isDefaultPassword: true };
      await state.storage.put("admin_account", admin);
    }
    return admin;
  }

  // 匿名设备在/离线计数（只存单向截断哈希 + 状态 + 时间戳，绝不存明文 deviceId 或任何调用内容）
  if (p === "/admin/presence") {
    const body = await request.json().catch(() => ({}));
    const idHash = typeof body.idHash === "string" && /^[0-9a-f]{16,64}$/i.test(body.idHash) ? body.idHash.slice(0, 16) : "";
    if (!idHash) return jsonRes({ ok: false }, 400);
    const now = Date.now();
    const map = (await state.storage.get("anon_presence")) || {};
    map[idHash] = { online: body.online === true, ts: now };
    const cutoff = now - 86400000;
    for (const k of Object.keys(map)) {
      if (!map[k] || map[k].ts < cutoff) delete map[k];
    }
    await state.storage.put("anon_presence", map);
    return jsonRes({ ok: true });
  }

  if (p === "/admin/metrics") {
    const now = Date.now();
    const map = (await state.storage.get("anon_presence")) || {};
    const cutoff = now - 86400000;
    const onlineCutoff = now - 3600000; // 1 小时内无断开事件的在线连接
    let online = 0;
    let active24h = 0;
    for (const k of Object.keys(map)) {
      const v = map[k];
      if (!v || v.ts < cutoff) continue;
      active24h++;
      if (v.online && v.ts >= onlineCutoff) online++;
    }
    return jsonRes({ ok: true, online, active24h });
  }

  if (p === "/admin/login") {
    const body = await request.json().catch(() => ({}));
    const uname = String(body.username || "").trim();
    const password = String(body.password || "");
    const clientIp = String(body.clientIp || "unknown").slice(0, 64);
    const now = Date.now();
    const rec = failMap.get(clientIp);
    if (rec && rec.until > now) {
      const retryAfter = Math.ceil((rec.until - now) / 1000);
      return jsonRes({ ok: false, error: "too_many_attempts", message: `错误次数过多，请 ${retryAfter} 秒后再试。` }, 429);
    }
    const admin = await ensureAdmin();
    const vr = await verifyPassword(password, admin.salt, admin.passHash);
    const ok = uname.toUpperCase() === admin.username.toUpperCase() && vr.ok;
    if (!ok) {
      const nextCount = (rec && rec.until <= now ? 0 : (rec?.count || 0)) + 1;
      const lockMs = nextCount >= 5 ? 60000 : 0;
      failMap.set(clientIp, { count: nextCount, until: lockMs ? now + lockMs : 0 });
      return jsonRes({ ok: false, error: "invalid_credentials", message: lockMs ? "连续错误 5 次，已临时锁定 60 秒。" : "管理员账号或密码不正确。" }, 401);
    }
    if (vr.needsUpgrade) {
      admin.passHash = await hashPassword(password, admin.salt);
      await state.storage.put("admin_account", admin);
    }
    failMap.delete(clientIp);
    const token = randomHex(24);
    const tokenHash = await sha256Hex(token);
    const ttl = 86400;
    oauthRecords.put(`adm:${tokenHash}`, { epoch: admin.epoch }, ttl);
    return jsonRes({ ok: true, token, ttl, username: admin.username, isDefaultPassword: Boolean(admin.isDefaultPassword) });
  }

  if (p === "/admin/verify") {
    const body = await request.json().catch(() => ({}));
    const token = String(body.token || "");
    if (!token || token.length < 32) return jsonRes({ ok: false }, 401);
    const admin = await ensureAdmin();
    const tokenHash = await sha256Hex(token);
    const sess = oauthRecords.get(`adm:${tokenHash}`);
    const ok = Boolean(sess && sess.epoch === admin.epoch);
    return jsonRes({ ok, username: admin.username, isDefaultPassword: Boolean(admin.isDefaultPassword) }, ok ? 200 : 401);
  }

  if (p === "/admin/logout") {
    const body = await request.json().catch(() => ({}));
    const token = String(body.token || "");
    if (token && token.length >= 32) {
      const tokenHash = await sha256Hex(token);
      oauthRecords.take(`adm:${tokenHash}`);
    }
    return jsonRes({ ok: true });
  }

  if (p === "/admin/change-password") {
    const body = await request.json().catch(() => ({}));
    const token = String(body.token || "");
    const oldPassword = String(body.oldPassword || "");
    const newPassword = String(body.newPassword || "");
    if (newPassword.length < 6) return jsonRes({ ok: false, message: "新密码至少需要 6 位字符。" }, 400);
    const admin = await ensureAdmin();
    const tokenHash = token ? await sha256Hex(token) : "";
    const sess = tokenHash ? oauthRecords.get(`adm:${tokenHash}`) : null;
    if (!sess || sess.epoch !== admin.epoch) return jsonRes({ ok: false, message: "登录状态已失效，请重新登录。" }, 401);
    const oldVr = await verifyPassword(oldPassword, admin.salt, admin.passHash);
    if (!oldVr.ok) return jsonRes({ ok: false, message: "当前密码不正确。" }, 401);
    const nextSalt = randomHex(16);
    const nextHash = await hashPassword(newPassword, nextSalt);
    const nextAdmin = {
      ...admin,
      salt: nextSalt,
      passHash: nextHash,
      epoch: (Number(admin.epoch) || 1) + 1,
      isDefaultPassword: false
    };
    await state.storage.put("admin_account", nextAdmin);
    const nextToken = randomHex(24);
    const nextTokenHash = await sha256Hex(nextToken);
    const ttl = 86400;
    oauthRecords.put(`adm:${nextTokenHash}`, { epoch: nextAdmin.epoch }, ttl);
    return jsonRes({ ok: true, token: nextToken, ttl });
  }

  return null;
}
