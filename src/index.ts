import { Container, getContainer } from "@cloudflare/containers";

// ─── Setup + Proxy Helper ───────────────────────────────────────────────────

/**
 * Shared logic for DO classes: intercept POST /setup to store repo_url + branch,
 * then on all other requests build envVars (including INIT_SCRIPT if configured)
 * and start the container before proxying.
 */
async function handleSetupOrProxy(
  container: Container<Env>,
  request: Request,
  env: Env,
): Promise<Response> {
  const url = new URL(request.url);

  // POST /setup — store repo_url + branch in DO storage
  if (url.pathname === "/setup" && request.method === "POST") {
    const { repo_url, branch } = (await request.json()) as {
      repo_url: string;
      branch: string;
    };
    await container.ctx.storage.put("repo_url", repo_url);
    await container.ctx.storage.put("branch", branch);
    return Response.json({ ok: true });
  }

  // Build envVars dynamically (base keys + optional INIT_SCRIPT)
  const envVars: Record<string, string> = {
    ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY ?? "",
    GITHUB_TOKEN: env.GITHUB_TOKEN ?? "",
  };

  const repoUrl = await container.ctx.storage.get<string>("repo_url");
  const branch = await container.ctx.storage.get<string>("branch");
  if (repoUrl && branch) {
    envVars.INIT_SCRIPT = `cd /workspace && [ -d .git ] || (git clone "${repoUrl}" . && git checkout -b "${branch}")`;
  }

  await container.startAndWaitForPorts({ startOptions: { envVars } });
  return container.fetch(request);
}

// ─── Durable Objects ────────────────────────────────────────────────────────

export class OpenCodeSession extends Container<Env> {
  defaultPort = 4096;
  sleepAfter = "10m";

  override async fetch(request: Request): Promise<Response> {
    return handleSetupOrProxy(this, request, this.env);
  }

  override onStart(): void {
    console.log("OpenCode container started");
  }
  override onStop(): void {
    console.log("OpenCode container stopped");
  }
  override onError(error: unknown): void {
    console.error("OpenCode container error:", error);
  }
}

export class ClaudeCodeSession extends Container<Env> {
  defaultPort = 4096;
  sleepAfter = "10m";

  override async fetch(request: Request): Promise<Response> {
    return handleSetupOrProxy(this, request, this.env);
  }

  override onStart(): void {
    console.log("Claude Code container started");
  }
  override onStop(): void {
    console.log("Claude Code container stopped");
  }
  override onError(error: unknown): void {
    console.error("Claude Code container error:", error);
  }
}

// ─── Session Registry (KV) ─────────────────────────────────────────────────

interface SessionInfo {
  id: string;
  agent: string;
  createdAt: string;
  lastAccessedAt: string;
}

function sessionKey(agent: string, id: string): string {
  return `session:${agent}:${id}`;
}

async function upsertSession(
  kv: KVNamespace,
  agent: string,
  id: string,
): Promise<void> {
  const key = sessionKey(agent, id);
  const existing = await kv.get<SessionInfo>(key, "json");
  const now = new Date().toISOString();
  const info: SessionInfo = {
    id,
    agent,
    createdAt: existing?.createdAt ?? now,
    lastAccessedAt: now,
  };
  await kv.put(key, JSON.stringify(info), { expirationTtl: 2592000 });
}

async function listSessions(kv: KVNamespace): Promise<SessionInfo[]> {
  const list = await kv.list({ prefix: "session:" });
  const sessions: SessionInfo[] = [];
  for (const key of list.keys) {
    const val = await kv.get<SessionInfo>(key.name, "json");
    if (val) sessions.push(val);
  }
  return sessions;
}

async function deleteSession(
  kv: KVNamespace,
  agent: string,
  id: string,
): Promise<void> {
  await kv.delete(sessionKey(agent, id));
}

// ─── CF Access JWT Verification ─────────────────────────────────────────────

let jwksCache: { keys: JsonWebKey[]; fetchedAt: number } | null = null;

async function getAccessJWKS(
  teamDomain: string,
): Promise<JsonWebKey[]> {
  if (jwksCache && Date.now() - jwksCache.fetchedAt < 600_000) {
    return jwksCache.keys;
  }
  const url = `https://${teamDomain}/cdn-cgi/access/certs`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to fetch JWKS: ${resp.status}`);
  const data = (await resp.json()) as { keys: JsonWebKey[] };
  jwksCache = { keys: data.keys, fetchedAt: Date.now() };
  return data.keys;
}

interface AccessJWTPayload {
  email: string;
  aud: string[];
  exp: number;
  iss: string;
  [key: string]: unknown;
}

async function verifyAccessJWT(
  token: string,
  env: Env,
): Promise<AccessJWTPayload> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Invalid JWT format");

  const header = JSON.parse(atob(parts[0])) as { kid: string; alg: string };
  const payload = JSON.parse(atob(parts[1])) as AccessJWTPayload;

  // Check expiration
  if (payload.exp && payload.exp < Date.now() / 1000) {
    throw new Error("Token expired");
  }

  // Check audience
  const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audList.includes(env.CF_ACCESS_AUD)) {
    throw new Error("Invalid audience");
  }

  // Verify signature
  const keys = await getAccessJWKS(env.CF_ACCESS_TEAM_DOMAIN);
  const jwk = keys.find((k) => (k as unknown as Record<string, unknown>)["kid"] === header.kid);
  if (!jwk) throw new Error("Signing key not found");

  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );

  const sigBuf = Uint8Array.from(
    atob(parts[2].replace(/-/g, "+").replace(/_/g, "/")),
    (c) => c.charCodeAt(0),
  );
  const dataBuf = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);

  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, sigBuf, dataBuf);
  if (!valid) throw new Error("Invalid signature");

  return payload;
}

// ─── Cookie Helper ──────────────────────────────────────────────────────────

function parseCookie(
  header: string | null,
  name: string,
): string | null {
  if (!header) return null;
  const match = header.split(";").map((s) => s.trim()).find((s) => s.startsWith(`${name}=`));
  return match ? match.slice(name.length + 1) : null;
}

// ─── Proxy Helper ───────────────────────────────────────────────────────────

function proxyToContainer(
  request: Request,
  container: { fetch(request: Request): Promise<Response> },
  prefixSegments: number,
): Promise<Response> {
  const url = new URL(request.url);
  const pathParts = url.pathname.split("/").filter(Boolean);
  url.pathname = "/" + pathParts.slice(prefixSegments).join("/");
  return container.fetch(new Request(url, request));
}

// ─── UI HTML ────────────────────────────────────────────────────────────────

function buildUIHTML(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent Remote — Sessions</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, monospace;
    background: #0d1117; color: #c9d1d9;
    padding: 2rem; max-width: 960px; margin: 0 auto;
  }
  a { color: #58a6ff; text-decoration: none; }
  a:hover { text-decoration: underline; }
  h1 { font-size: 1.4rem; margin-bottom: 0.25rem; }
  .subheader { color: #8b949e; font-size: 0.85rem; margin-bottom: 1.5rem; }
  .toolbar { display: flex; gap: 0.75rem; margin-bottom: 1rem; align-items: center; }
  button {
    background: #21262d; color: #c9d1d9; border: 1px solid #30363d;
    padding: 0.4rem 0.9rem; border-radius: 6px; cursor: pointer; font-size: 0.85rem;
  }
  button:hover { background: #30363d; }
  button.danger { color: #f85149; }
  button.danger:hover { background: #3d1f1f; }
  table { width: 100%; border-collapse: collapse; }
  th, td {
    text-align: left; padding: 0.6rem 0.75rem;
    border-bottom: 1px solid #21262d; font-size: 0.85rem;
  }
  th { color: #8b949e; font-weight: 600; }
  .badge {
    display: inline-block; padding: 0.15rem 0.5rem; border-radius: 12px;
    font-size: 0.75rem; font-weight: 600;
  }
  .badge.running { background: #0d4429; color: #3fb950; }
  .badge.healthy { background: #0d4429; color: #3fb950; }
  .badge.stopped { background: #3d1f1f; color: #f85149; }
  .badge.starting { background: #3b2e00; color: #d29922; }
  .badge.unknown { background: #21262d; color: #8b949e; }
  .empty { color: #8b949e; text-align: center; padding: 2rem; }
  .spinner { display: inline-block; width: 14px; height: 14px; border: 2px solid #30363d;
    border-top-color: #58a6ff; border-radius: 50%; animation: spin 0.8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .error { color: #f85149; margin-bottom: 1rem; }
</style>
</head>
<body>
<h1>Agent Remote</h1>
<div class="subheader" style="display:flex;align-items:center;gap:0.75rem;">
  <span id="user-info">Loading...</span>
  <a href="/api/logout" id="logout-link" style="display:none;color:#8b949e;font-size:0.85rem;">Log out</a>
</div>
<div class="toolbar">
  <button onclick="loadSessions()">Refresh</button>
  <button onclick="showNewSession()">New Session</button>
</div>
<div id="new-session-form" style="display:none;margin-bottom:1rem;">
  <div style="display:flex;gap:0.5rem;align-items:center;">
    <select id="ns-agent" style="background:#161b22;color:#c9d1d9;border:1px solid #30363d;padding:0.4rem 0.5rem;border-radius:6px;font-size:0.85rem;">
      <option value="claude">claude</option>
      <option value="opencode">opencode</option>
    </select>
    <input id="ns-id" type="text" placeholder="Project ID" style="background:#161b22;color:#c9d1d9;border:1px solid #30363d;padding:0.4rem 0.5rem;border-radius:6px;font-size:0.85rem;width:10rem;font-family:monospace;">
    <button onclick="startSession()">Start</button>
    <button onclick="hideNewSession()">Cancel</button>
  </div>
</div>
<div id="error"></div>
<table>
  <thead>
    <tr><th>Agent</th><th>Project ID</th><th>Status</th><th>Last Accessed</th><th>Created</th><th></th></tr>
  </thead>
  <tbody id="sessions"><tr><td colspan="6" class="empty"><span class="spinner"></span></td></tr></tbody>
</table>
<script>
async function apiFetch(path, opts) {
  const resp = await fetch(path, opts);
  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(body || resp.statusText);
  }
  return resp.json();
}

function fmtTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return d.toLocaleString();
}

function badgeClass(status) {
  if (!status) return "unknown";
  const s = status.toLowerCase();
  if (s.includes("running") || s.includes("healthy")) return "running";
  if (s.includes("stop") || s.includes("off")) return "stopped";
  if (s.includes("start")) return "starting";
  return "unknown";
}

async function loadSessions() {
  const tbody = document.getElementById("sessions");
  const errEl = document.getElementById("error");
  errEl.textContent = "";
  tbody.innerHTML = '<tr><td colspan="6" class="empty"><span class="spinner"></span></td></tr>';
  try {
    const data = await apiFetch("/api/sessions");
    if (data.email) {
      document.getElementById("user-info").textContent = "Signed in as " + data.email;
      document.getElementById("logout-link").style.display = "inline";
    }
    const sessions = data.sessions || [];
    if (sessions.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="empty">No active sessions</td></tr>';
      return;
    }
    tbody.innerHTML = sessions.map(s => \`<tr>
      <td>\${s.agent}</td>
      <td><a href="/ui/session/\${s.agent}/\${s.id}"><code>\${s.id}</code></a></td>
      <td><span class="badge \${badgeClass(s.status)}">\${s.status || "unknown"}</span></td>
      <td>\${fmtTime(s.lastAccessedAt)}</td>
      <td>\${fmtTime(s.createdAt)}</td>
      <td><button class="danger" onclick="removeSession('\${s.agent}', '\${s.id}')">Remove</button></td>
    </tr>\`).join("");
  } catch (e) {
    errEl.textContent = "Error: " + e.message;
    tbody.innerHTML = '<tr><td colspan="6" class="empty">Failed to load sessions</td></tr>';
  }
}

async function removeSession(agent, id) {
  if (!confirm("Remove session " + agent + "/" + id + " from registry?")) return;
  try {
    await apiFetch("/api/sessions/" + agent + "/" + id, { method: "DELETE" });
    loadSessions();
  } catch (e) {
    document.getElementById("error").textContent = "Error: " + e.message;
  }
}

function showNewSession() {
  document.getElementById("ns-id").value = crypto.randomUUID().slice(0, 8);
  document.getElementById("new-session-form").style.display = "";
}

function hideNewSession() {
  document.getElementById("new-session-form").style.display = "none";
}

function startSession() {
  const agent = document.getElementById("ns-agent").value;
  const id = document.getElementById("ns-id").value.trim();
  if (!id) return;
  window.location.href = "/ui/session/" + agent + "/" + encodeURIComponent(id);
}

loadSessions();
</script>
</body>
</html>`;
}

// ─── Session Detail HTML ─────────────────────────────────────────────────────

function buildSessionHTML(agent: string, id: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${agent}/${id} — Agent Remote</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, monospace;
    background: #0d1117; color: #c9d1d9;
    display: flex; flex-direction: column; height: 100vh;
  }
  a { color: #58a6ff; text-decoration: none; }
  a:hover { text-decoration: underline; }

  /* Header */
  .header {
    display: flex; align-items: center; gap: 1rem;
    padding: 0.75rem 1.5rem; border-bottom: 1px solid #21262d;
    flex-shrink: 0;
  }
  .header h1 { font-size: 1.1rem; }
  .header code { color: #8b949e; font-size: 0.85rem; }
  .badge {
    display: inline-block; padding: 0.15rem 0.5rem; border-radius: 12px;
    font-size: 0.75rem; font-weight: 600;
  }
  .badge.stable { background: #0d4429; color: #3fb950; }
  .badge.running { background: #3b2e00; color: #d29922; }
  .badge.offline { background: #3d1f1f; color: #f85149; }
  .spacer { flex: 1; }

  /* Messages */
  .messages {
    flex: 1; overflow-y: auto; padding: 1rem 1.5rem;
    display: flex; flex-direction: column; gap: 0.75rem;
  }
  .msg { max-width: 85%; padding: 0.6rem 0.9rem; border-radius: 8px; font-size: 0.85rem; white-space: pre-wrap; word-break: break-word; }
  .msg.user { align-self: flex-end; background: #1f3a5f; color: #c9d1d9; }
  .msg.assistant { align-self: flex-start; background: #161b22; border: 1px solid #21262d; color: #c9d1d9; font-family: "SF Mono", "Fira Code", "Cascadia Code", Menlo, Consolas, monospace; }
  .msg .role { font-size: 0.7rem; color: #8b949e; margin-bottom: 0.25rem; font-weight: 600; text-transform: uppercase; }
  .msg .time { font-size: 0.65rem; color: #484f58; margin-top: 0.3rem; }

  /* Input */
  .input-area {
    padding: 0.75rem 1.5rem; border-top: 1px solid #21262d;
    display: flex; gap: 0.5rem; align-items: flex-end; flex-shrink: 0;
  }
  .input-area textarea {
    flex: 1; background: #161b22; color: #c9d1d9; border: 1px solid #30363d;
    border-radius: 6px; padding: 0.5rem 0.75rem; font-family: inherit;
    font-size: 0.85rem; resize: none; min-height: 38px; max-height: 200px;
    line-height: 1.4;
  }
  .input-area textarea:focus { outline: none; border-color: #58a6ff; }
  .input-area button {
    background: #238636; color: #fff; border: 1px solid #2ea043;
    padding: 0.5rem 1rem; border-radius: 6px; cursor: pointer;
    font-size: 0.85rem; font-weight: 600; white-space: nowrap;
  }
  .input-area button:hover { background: #2ea043; }
  .input-area button:disabled { opacity: 0.5; cursor: not-allowed; }
  .input-area button.interrupt {
    background: #da3633; border-color: #f85149;
  }
  .input-area button.interrupt:hover { background: #f85149; }

  .empty { color: #484f58; text-align: center; padding: 3rem; }
  .error { color: #f85149; padding: 0.5rem 1.5rem; font-size: 0.85rem; }
  .connecting { color: #d29922; font-size: 0.75rem; }
</style>
</head>
<body>
<div class="header">
  <a href="/ui">&larr; Sessions</a>
  <h1>${agent}</h1>
  <code>${id}</code>
  <span class="badge offline" id="status">connecting...</span>
  <span class="spacer"></span>
  <a href="/api/logout" style="color:#8b949e;font-size:0.85rem;">Log out</a>
</div>
<div class="messages" id="messages">
  <div class="empty">Connecting to agent...</div>
</div>
<div id="error-bar"></div>
<div class="input-area">
  <textarea id="input" rows="1" placeholder="Send a message..." onkeydown="handleKey(event)" oninput="autoResize(this)"></textarea>
  <button id="send-btn" onclick="sendMessage()">Send</button>
  <button id="interrupt-btn" class="interrupt" onclick="sendInterrupt()" style="display:none">Stop</button>
</div>

<script>
const AGENT = "${agent}";
const ID = "${id}";
const BASE = "/" + AGENT + "/" + ID;

let messages = {};
let agentStatus = "offline";
let eventSource = null;
let autoScroll = true;

// ── Messages rendering ──
function renderMessages() {
  const el = document.getElementById("messages");
  const ids = Object.keys(messages).map(Number).sort((a, b) => a - b);
  if (ids.length === 0) {
    el.innerHTML = '<div class="empty">No messages yet</div>';
    return;
  }
  el.innerHTML = ids.map(id => {
    const m = messages[id];
    const cls = m.role === "user" ? "user" : "assistant";
    const label = m.role === "user" ? "You" : "Agent";
    const time = m.time ? new Date(m.time).toLocaleTimeString() : "";
    const content = escapeHtml(m.message || m.content || "");
    return '<div class="msg ' + cls + '">'
      + '<div class="role">' + label + '</div>'
      + content
      + (time ? '<div class="time">' + time + '</div>' : '')
      + '</div>';
  }).join("");
  if (autoScroll) el.scrollTop = el.scrollHeight;
}

function escapeHtml(s) {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}

// ── Status ──
function updateStatus(status) {
  agentStatus = status;
  const el = document.getElementById("status");
  el.textContent = status;
  el.className = "badge " + (status === "stable" ? "stable" : status === "running" ? "running" : "offline");

  const sendBtn = document.getElementById("send-btn");
  const interruptBtn = document.getElementById("interrupt-btn");
  if (status === "running") {
    sendBtn.style.display = "none";
    interruptBtn.style.display = "";
  } else {
    sendBtn.style.display = "";
    interruptBtn.style.display = "none";
  }
}

// ── Load existing state from REST API ──
function loadExistingState() {
  fetch(BASE + "/messages")
    .then(function(r) { return r.json(); })
    .then(function(data) {
      (data.messages || []).forEach(function(m) { messages[m.id] = m; });
      renderMessages();
    })
    .catch(function() { /* will get messages via SSE instead */ });
  fetch(BASE + "/status")
    .then(function(r) { return r.json(); })
    .then(function(data) { updateStatus(data.status || "unknown"); })
    .catch(function() { /* will get status via SSE instead */ });
}

// ── SSE connection ──
function connect() {
  if (eventSource) eventSource.close();
  messages = {};
  updateStatus("connecting...");

  // Load existing history + status, then overlay live SSE events
  loadExistingState();

  eventSource = new EventSource(BASE + "/events");

  eventSource.addEventListener("message_update", function(e) {
    const data = JSON.parse(e.data);
    messages[data.id] = data;
    renderMessages();
  });

  eventSource.addEventListener("status_change", function(e) {
    const data = JSON.parse(e.data);
    updateStatus(data.status || "unknown");
  });

  eventSource.onerror = function() {
    updateStatus("offline");
    // Auto-reconnect is built into EventSource
  };

  eventSource.onopen = function() {
    document.getElementById("error-bar").textContent = "";
  };
}

// Close SSE on page unload to avoid console errors
window.addEventListener("beforeunload", function() {
  if (eventSource) eventSource.close();
});

// ── Auto-scroll tracking ──
document.getElementById("messages").addEventListener("scroll", function() {
  const el = this;
  autoScroll = (el.scrollHeight - el.scrollTop - el.clientHeight) < 50;
});

// ── Send message ──
async function sendMessage() {
  const input = document.getElementById("input");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  autoResize(input);
  try {
    const resp = await fetch(BASE + "/message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: text, type: "user" }),
    });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(body || resp.statusText);
    }
  } catch (e) {
    document.getElementById("error-bar").innerHTML = '<div class="error">Send failed: ' + escapeHtml(e.message) + '</div>';
  }
}

async function sendInterrupt() {
  try {
    await fetch(BASE + "/message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "\\x1b", type: "raw" }),
    });
  } catch (e) {
    // ignore
  }
}

function handleKey(e) {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    if (agentStatus !== "running") sendMessage();
  }
}

function autoResize(el) {
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 200) + "px";
}

// ── Init ──
connect();
</script>
</body>
</html>`;
}

// ─── Authentication ─────────────────────────────────────────────────────────

type AuthResult =
  | { ok: true; email: string }
  | { ok: false; response: Response };

async function authenticate(
  request: Request,
  env: Env,
): Promise<AuthResult> {
  // Try CF Access JWT: header (edge-protected paths) or cookie (browser fetches)
  const cfJwt =
    request.headers.get("Cf-Access-Jwt-Assertion") ??
    parseCookie(request.headers.get("Cookie"), "CF_Authorization");
  if (cfJwt && env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD) {
    try {
      const payload = await verifyAccessJWT(cfJwt, env);
      return { ok: true, email: payload.email ?? "unknown" };
    } catch (e) {
      return {
        ok: false,
        response: Response.json(
          { error: "Invalid CF Access token", detail: String(e) },
          { status: 403 },
        ),
      };
    }
  }

  // Fallback: Bearer token (for local dev / curl)
  const authHeader = request.headers.get("Authorization");
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (token && token === env.AUTH_TOKEN) {
    return { ok: true, email: "local" };
  }

  return {
    ok: false,
    response: Response.json({ error: "Unauthorized" }, { status: 401 }),
  };
}

// ─── Worker Fetch Handler ───────────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const pathParts = url.pathname.split("/").filter(Boolean);

    // GET /ui/* — serve UI pages (CF Access protects this at the edge)
    if (pathParts[0] === "ui" && request.method === "GET") {
      let html: string;
      // /ui/session/:agent/:id — session detail page
      if (pathParts[1] === "session" && pathParts[2] && pathParts[3]) {
        html = buildSessionHTML(pathParts[2], pathParts[3]);
      } else {
        html = buildUIHTML();
      }
      return new Response(html, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // All routes below require authentication (CF Access or Bearer token)
    const auth = await authenticate(request, env);
    if (!auth.ok) return auth.response;

    // /api/* routes
    if (pathParts[0] === "api") {
      return handleAPI(request, env, pathParts, auth.email);
    }

    // GET / — health check
    if (pathParts.length === 0) {
      return Response.json({
        status: "ok",
        service: "agent-remote",
        agents: {
          opencode: "/opencode/<id>/*",
          claude: "/claude/<id>/*",
        },
      });
    }

    const route = pathParts[0];
    const projectId = pathParts[1];

    // /opencode/<id>/* — proxy to OpenCode container
    if (route === "opencode" && projectId) {
      ctx.waitUntil(upsertSession(env.SESSION_REGISTRY, "opencode", projectId));
      const container = getContainer(env.OPENCODE_SESSION, projectId);
      return proxyToContainer(request, container, 2);
    }

    // /claude/<id>/* — proxy to Claude Code container
    if (route === "claude" && projectId) {
      ctx.waitUntil(upsertSession(env.SESSION_REGISTRY, "claude", projectId));
      const container = getContainer(env.CLAUDE_CODE_SESSION, projectId);
      return proxyToContainer(request, container, 2);
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },
};

// ─── API Route Handler ──────────────────────────────────────────────────────

async function handleAPI(
  request: Request,
  env: Env,
  pathParts: string[],
  email: string,
): Promise<Response> {
  // GET /api/logout — redirect to CF Access logout or back to /ui
  if (pathParts[1] === "logout" && request.method === "GET") {
    if (env.CF_ACCESS_TEAM_DOMAIN) {
      return Response.redirect(
        `https://${env.CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/logout`,
        302,
      );
    }
    return Response.redirect("/ui", 302);
  }

  // GET /api/sessions
  if (pathParts[1] === "sessions" && !pathParts[2] && request.method === "GET") {
    const sessions = await listSessions(env.SESSION_REGISTRY);

    // Fetch live status from each DO
    const withStatus = await Promise.all(
      sessions.map(async (s) => {
        let status = "unknown";
        try {
          const ns = s.agent === "claude" ? env.CLAUDE_CODE_SESSION : env.OPENCODE_SESSION;
          const stub = getContainer(ns, s.id);
          const state = await stub.getState();
          status = state?.status ?? "unknown";
        } catch {
          status = "error";
        }
        return { ...s, status };
      }),
    );

    return Response.json({
      email,
      logoutUrl: env.CF_ACCESS_TEAM_DOMAIN
        ? `https://${env.CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/logout`
        : null,
      sessions: withStatus,
    });
  }

  // DELETE /api/sessions/:agent/:id
  if (
    pathParts[1] === "sessions" &&
    pathParts[2] &&
    pathParts[3] &&
    request.method === "DELETE"
  ) {
    const agent = pathParts[2];
    const id = pathParts[3];
    await deleteSession(env.SESSION_REGISTRY, agent, id);
    return Response.json({ ok: true });
  }

  return Response.json({ error: "Not found" }, { status: 404 });
}
