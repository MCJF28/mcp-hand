const CODE_SECONDS = 300;
export const ACCESS_SECONDS = 3600;
const REFRESH_SECONDS = 30 * 24 * 60 * 60;
const RESOURCE_PATH = /^\/u\/([a-zA-Z0-9_-]{8,64})(?:\/link\/([0-9a-f]{64}))?\/mcp$/;
const LINK_ISSUER = /^\/oauth-link\/([a-zA-Z0-9_-]{8,64})\/([0-9a-f]{64})(\/.*)?$/;
const METADATA = ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"];
const RESOURCE_METADATA = "/.well-known/oauth-protected-resource";
const OPAQUE = /^[0-9a-f]{48}$/;
const PKCE_VERIFIER = /^[a-zA-Z0-9._~-]{43,128}$/;
const PKCE_CHALLENGE = /^[a-zA-Z0-9_-]{43}$/;

export async function sha256Hex(value) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value || "")));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function randomHex(bytes = 24) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function challengeFor(verifier) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(hash))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export class OAuthRecords {
  constructor(sql) {
    this.sql = sql;
    sql.exec("CREATE TABLE IF NOT EXISTS oauth_records (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER)");
    sql.exec("CREATE INDEX IF NOT EXISTS oauth_expiry ON oauth_records(expires)");
  }

  get(key) {
    const [row] = this.sql.exec(
      "SELECT value FROM oauth_records WHERE key = ? AND (expires IS NULL OR expires > ?)", key, Date.now()
    );
    return row ? JSON.parse(row.value) : null;
  }

  put(key, value, seconds) {
    this.sql.exec("DELETE FROM oauth_records WHERE expires <= ?", Date.now());
    this.sql.exec("INSERT OR REPLACE INTO oauth_records VALUES (?, ?, ?)",
      key, JSON.stringify(value), seconds ? Math.ceil(Date.now() + seconds * 1000) : null);
  }

  take(key) {
    const [row] = this.sql.exec("DELETE FROM oauth_records WHERE key = ? AND expires > ? RETURNING value", key, Date.now());
    return row ? JSON.parse(row.value) : null;
  }
}

export function mcpResourcePath(path) {
  const match = path.match(RESOURCE_PATH);
  return match ? { deviceId: match[1], link: match[2] || "" } : null;
}

export const resourceMetadataUrl = (url) => `${url.origin}${RESOURCE_METADATA}${url.pathname}`;

function issuerPath({ deviceId, link }) {
  return link ? `/oauth-link/${deviceId}/${link}` : "";
}

function oauthRoute(pathname) {
  const prefix = METADATA.find((path) => pathname === path || pathname.startsWith(path + "/"));
  const path = prefix ? pathname.slice(prefix.length) : pathname;
  const linked = path.match(LINK_ISSUER);
  if (linked) {
    const action = linked[3] || "";
    if (prefix && action) return null;
    return { action: prefix || METADATA.includes(action) ? "metadata" : action,
      issuer: linked[0].slice(0, linked[0].length - action.length), deviceId: linked[1], link: linked[2] };
  }
  if (prefix && (!path || path === "/mcp")) return { action: "metadata", issuer: "" };
  return ["/register", "/authorize", "/token"].includes(path) ? { action: path, issuer: "" } : null;
}

function callHub(env, name, route, payload) {
  const stub = env.HUB.get(env.HUB.idFromName(name));
  return stub.fetch(`https://hub${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
}

async function clientRecord(env, clientId, operation, key, value, seconds) {
  const response = await callHub(env, `oauth-client:${clientId}`, `/oauth/records/${operation}`, { key, value, seconds });
  if (!response.ok) throw new Error("OAuth storage unavailable");
  return response.json();
}

function parseResource(raw, origin) {
  try {
    const url = new URL(raw);
    if (url.origin !== origin || url.username || url.password || url.hash) return null;
    const resource = mcpResourcePath(url.pathname);
    return resource && { ...resource, directToken: url.searchParams.get("token") || "" };
  } catch { return null; }
}

function redirectAllowed(raw) {
  if (typeof raw !== "string" || raw.length > 2048 || raw.trim() !== raw || raw.includes("#")) return false;
  try {
    const uri = new URL(raw);
    const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(uri.hostname);
    return !uri.username && !uri.password &&
      (uri.protocol === "https:" || (loopback && uri.protocol === "http:"));
  } catch { return false; }
}

async function bindDevice(env, route, params, origin) {
  const raw = params.get("resource");
  const resource = raw === null ? null : parseResource(raw, origin);
  if ((raw !== null && !resource) || params.getAll("resource").length > 1 ||
      (route.deviceId && resource && resource.deviceId !== route.deviceId) ||
      (route.link && resource?.link && resource.link !== route.link)) return null;
  const deviceId = route.deviceId || resource?.deviceId;
  const link = route.link || resource?.link;
  const directToken = resource?.directToken;
  if (!deviceId || (!link && (!directToken || directToken.length > 256))) return null;
  const response = await callHub(env, `u:${deviceId}`, "/oauth/device/bind", link
    ? { linkHash: await sha256Hex(link) }
    : { directTokenHash: await sha256Hex(directToken) });
  if (!response.ok) return null;
  return { deviceId, ...(await response.json()) };
}

const recordKey = async (kind, token) => `${kind}:${await sha256Hex(token)}`;

export async function handleOAuth(request, url, env, json) {
  const origin = url.origin;
  if (request.method === "GET" && url.pathname.startsWith(RESOURCE_METADATA)) {
    const path = url.pathname.slice(RESOURCE_METADATA.length);
    const resource = mcpResourcePath(path);
    if (resource) {
      return json({
        resource: origin + path, authorization_servers: [origin + issuerPath(resource)],
        scopes_supported: ["mcp"], bearer_methods_supported: ["header"]
      });
    }
  }
  const route = oauthRoute(url.pathname);
  if (!route) return null;
  const issuer = origin + route.issuer;
  const action = route.action;
  if (request.method === "GET" && action === "metadata") {
    return json({
      issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
      registration_endpoint: `${issuer}/register`, response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["mcp"]
    });
  }
  if (!["/register", "/authorize", "/token"].includes(action)) return null;
  if (!env?.HUB) return json({ error: "temporarily_unavailable" }, 503);
  const issuerKey = await sha256Hex(issuer);

  if (action === "/register" && request.method === "POST") {
    const body = await request.json().catch(() => null);
    const redirects = body?.redirect_uris;
    if (!Array.isArray(redirects) || !redirects.length || redirects.length > 10 || !redirects.every(redirectAllowed)) {
      return json({ error: "invalid_redirect_uri" }, 400);
    }
    if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== "none") {
      return json({ error: "invalid_client_metadata" }, 400);
    }
    const clientId = randomHex();
    await clientRecord(env, clientId, "put", "client", { issuerKey, redirects });
    return json({
      client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000), redirect_uris: redirects,
      token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"], scope: "mcp"
    }, 201);
  }

  if (action === "/authorize" && request.method === "GET") {
    const params = url.searchParams;
    const clientId = params.get("client_id") || "";
    const redirect = params.get("redirect_uri") || "";
    const state = params.get("state") || "";
    const challenge = params.get("code_challenge") || "";
    if (!OPAQUE.test(clientId)) return json({ error: "invalid_client" }, 400);
    const client = await clientRecord(env, clientId, "get", "client");
    if (client?.issuerKey !== issuerKey || !client.redirects.includes(redirect)) return json({ error: "invalid_client" }, 400);
    if (params.get("response_type") !== "code" || params.get("code_challenge_method") !== "S256" ||
        !PKCE_CHALLENGE.test(challenge) || state.length > 8192 || (params.get("scope") && params.get("scope") !== "mcp")) {
      return json({ error: "invalid_request" }, 400);
    }
    // Copying the private device link delegates access without changing the connector setup UI.
    const binding = await bindDevice(env, route, params, origin);
    if (!binding) return json({ error: "access_denied" }, 403);
    const code = randomHex();
    await clientRecord(env, clientId, "put", await recordKey("code", code), {
      issuerKey, redirect, challenge, ...binding
    }, CODE_SECONDS);
    const callback = new URL(redirect);
    callback.searchParams.set("code", code);
    if (state) callback.searchParams.set("state", state);
    return new Response(null, {
      status: 302, headers: { location: callback.href, "cache-control": "no-store", "referrer-policy": "no-referrer" }
    });
  }

  if (action === "/token" && request.method === "POST") {
    const form = new URLSearchParams(await request.text());
    const grantType = form.get("grant_type");
    const isCode = grantType === "authorization_code";
    const clientId = form.get("client_id") || "";
    if (!isCode && grantType !== "refresh_token") return json({ error: "unsupported_grant_type" }, 400);
    if (!OPAQUE.test(clientId)) return json({ error: "invalid_client" }, 400);
    const credential = form.get(isCode ? "code" : "refresh_token") || "";
    if (!OPAQUE.test(credential)) return json({ error: "invalid_grant" }, 400);
    const key = await recordKey(isCode ? "code" : "refresh", credential);
    const grant = await clientRecord(env, clientId, "get", key);
    const raw = form.get("resource");
    const resource = raw === null ? null : parseResource(raw, origin);
    if (grant?.issuerKey !== issuerKey || form.getAll("resource").length > 1 ||
        (raw !== null && resource?.deviceId !== grant.deviceId) ||
        (route.link && resource?.link && resource.link !== route.link) ||
        (form.get("scope") && form.get("scope") !== "mcp")) {
      return json({ error: "invalid_grant" }, 400);
    }
    if (isCode) {
      const verifier = form.get("code_verifier") || "";
      if (form.get("redirect_uri") !== grant.redirect || !PKCE_VERIFIER.test(verifier) ||
          await challengeFor(verifier) !== grant.challenge || !await clientRecord(env, clientId, "take", key)) {
        return json({ error: "invalid_grant" }, 400);
      }
    }
    const accessToken = `oauth.${randomHex()}`;
    const issued = await callHub(env, `u:${grant.deviceId}`, "/oauth/device/issue", {
      origin, binding: grant.binding, accessHash: await sha256Hex(accessToken)
    });
    if (!issued.ok) return json({ error: "invalid_grant" }, 400);
    const refreshToken = isCode ? randomHex() : credential;
    await clientRecord(env, clientId, "put", await recordKey("refresh", refreshToken), {
      issuerKey, deviceId: grant.deviceId, binding: grant.binding
    }, REFRESH_SECONDS);
    return json({
      access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_SECONDS, scope: "mcp", refresh_token: refreshToken
    });
  }
  return new Response(null, {
    status: 405, headers: { "cache-control": "no-store", allow: action === "/authorize" ? "GET" : "POST" }
  });
}
