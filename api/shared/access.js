/**
 * Shared helpers for invite-only access to the Solace agent.
 *
 * Model: email allowlist + magic link. An allowlisted email gets a short-lived
 * signed link; /api/verify swaps it for an HttpOnly session cookie that
 * /api/chat requires. Removing an email from the allowlist revokes access on
 * the next request (the allowlist is checked on every chat call).
 *
 * App settings:
 *   SOLACE_SESSION_SECRET   required, >= 32 random bytes (hex/base64). Fails closed if missing.
 *   SOLACE_ALLOWLIST        optional, comma/semicolon/newline separated emails
 *   SOLACE_ALLOWED_GITHUB   optional, GitHub logins allowed via SWA's built-in GitHub sign-in
 *   SITE_URL                e.g. https://www.findsolace.io (used in magic links)
 *   AZURE_STORAGE_CONNECTION_STRING  existing; table "access" holds allow/waitlist/usage rows
 */
var crypto = require("crypto");
var { TableClient } = require("@azure/data-tables");

var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
var ACCESS_TABLE = "access";
var SESSION_COOKIE = "solace_session";
var HINT_COOKIE = "solace_access";
var LINK_TTL_SEC = 30 * 60;
var SESSION_TTL_SEC = 30 * 24 * 3600;
var ALLOWLIST_CACHE_MS = 60 * 1000;

// ---------- tables ----------
var tableFactory = function (name) {
  var connStr = process.env.AZURE_STORAGE_CONNECTION_STRING;
  if (!connStr) throw new Error("AZURE_STORAGE_CONNECTION_STRING not set");
  return TableClient.fromConnectionString(connStr, name);
};
var tableCache = {};
var tableReady = {};
async function getTable(name) {
  if (!tableCache[name]) tableCache[name] = tableFactory(name);
  if (!tableReady[name]) {
    tableReady[name] = tableCache[name].createTable().catch(function (e) {
      if (e && e.statusCode !== 409) { tableReady[name] = null; throw e; }
    });
  }
  await tableReady[name];
  return tableCache[name];
}
// test hook
function _setTableFactory(fn) { tableFactory = fn; tableCache = {}; tableReady = {}; allowCache = null; }

// ---------- email / allowlist ----------
function normalizeEmail(e) {
  return String(e || "").trim().toLowerCase();
}
function isValidEmail(e) {
  return e.length <= 254 && EMAIL_RE.test(e);
}
function emailKey(email) {
  return crypto.createHash("sha256").update(normalizeEmail(email)).digest("hex");
}
function userId(email) {
  return emailKey(email).substring(0, 24);
}

var allowCache = null; // { at, set }
async function loadAllowlist() {
  if (allowCache && Date.now() - allowCache.at < ALLOWLIST_CACHE_MS) return allowCache.set;
  var set = new Set();
  String(process.env.SOLACE_ALLOWLIST || "")
    .split(/[,;\s]+/)
    .map(normalizeEmail)
    .filter(Boolean)
    .forEach(function (e) { set.add(e); });
  try {
    var t = await getTable(ACCESS_TABLE);
    var iter = t.listEntities({ queryOptions: { filter: "PartitionKey eq 'allow'" } });
    for await (var row of iter) {
      var e = normalizeEmail(row.email);
      if (!e) continue;
      if (row.enabled === false) set.delete(e); // table can revoke an app-setting entry
      else set.add(e);
    }
  } catch (err) {
    // Table unavailable: fall back to app setting only (still fails closed for unknown emails)
  }
  allowCache = { at: Date.now(), set: set };
  return set;
}
async function isAllowed(email) {
  var e = normalizeEmail(email);
  if (!e) return false;
  return (await loadAllowlist()).has(e);
}

// ---------- signed tokens ----------
function b64url(buf) {
  return Buffer.from(buf).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function fromB64url(s) {
  return Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");
}
function secret() {
  var s = process.env.SOLACE_SESSION_SECRET || "";
  if (s.length < 32) throw new Error("SOLACE_SESSION_SECRET missing or too short");
  return s;
}
function hmac(data) {
  return crypto.createHmac("sha256", secret()).update(data).digest();
}
function signToken(payload, ttlSec) {
  var body = b64url(JSON.stringify(Object.assign({}, payload, { exp: Math.floor(Date.now() / 1000) + ttlSec })));
  return body + "." + b64url(hmac(body));
}
function verifyToken(token, typ) {
  if (!token || typeof token !== "string") return null;
  var parts = token.split(".");
  if (parts.length !== 2) return null;
  var expected = hmac(parts[0]);
  var got = fromB64url(parts[1]);
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return null;
  var payload;
  try { payload = JSON.parse(fromB64url(parts[0]).toString("utf8")); } catch (e) { return null; }
  if (!payload || payload.typ !== typ) return null;
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}

// ---------- cookies ----------
function parseCookies(req) {
  var out = {};
  var raw = (req.headers && (req.headers.cookie || req.headers.Cookie)) || "";
  raw.split(";").forEach(function (p) {
    var i = p.indexOf("=");
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
/** Functions v3 cookie objects (context.res.cookies). maxAge 0 clears. */
function sessionCookies(token, maxAge) {
  return [
    { name: SESSION_COOKIE, value: token, path: "/api", maxAge: maxAge, httpOnly: true, secure: true, sameSite: "Lax" },
    // readable hint so the page can show "signed in" without a round trip; grants nothing
    { name: HINT_COOKIE, value: maxAge > 0 ? "1" : "", path: "/", maxAge: maxAge, httpOnly: false, secure: true, sameSite: "Lax" },
  ];
}

/**
 * SWA built-in auth principal. SWA sets x-ms-client-principal for managed functions
 * and drops any value a client sends, so it can be trusted here.
 */
function swaPrincipal(req) {
  var raw = req.headers && req.headers["x-ms-client-principal"];
  if (!raw) return null;
  try { return JSON.parse(Buffer.from(raw, "base64").toString("utf8")); } catch (e) { return null; }
}
function allowedGithubLogins() {
  return new Set(String(process.env.SOLACE_ALLOWED_GITHUB || "")
    .split(/[,;\s]+/).map(function (x) { return x.trim().toLowerCase(); }).filter(Boolean));
}

/**
 * Returns { email, uid } for a valid, still-allowlisted user, else null.
 * Two ways in: the magic-link session cookie, or SWA GitHub sign-in for a login in SOLACE_ALLOWED_GITHUB.
 */
async function getSessionUser(req) {
  var payload = null;
  try { payload = verifyToken(parseCookies(req)[SESSION_COOKIE], "session"); }
  catch (e) { payload = null; } // missing secret: cookie path fails closed
  if (payload && payload.e && (await isAllowed(payload.e))) {
    return { email: payload.e, uid: userId(payload.e) };
  }
  var p = swaPrincipal(req);
  if (p && p.identityProvider === "github" && p.userDetails) {
    var login = String(p.userDetails).toLowerCase();
    if (allowedGithubLogins().has(login)) {
      var id = "github:" + login;
      return { email: id, uid: userId(id) };
    }
  }
  return null;
}

// ---------- request helpers ----------
function clientIpHash(req) {
  var h = req.headers || {};
  var ip = (h["x-forwarded-for"] || h["x-client-ip"] || "unknown").split(",")[0].trim();
  // strip port SWA sometimes appends (1.2.3.4:5678)
  if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) ip = ip.split(":")[0];
  return crypto.createHash("sha256").update(ip).digest("hex").substring(0, 16);
}

/** Bot checks shared by public forms. Returns null if OK, or a reason string. */
function botCheck(body) {
  if (body.website) return "honeypot";
  var ts = parseInt(body.ts, 10) || 0;
  if (!ts) return "missing-ts"; // real forms always send ts; direct API posts don't
  var age = Date.now() - ts;
  if (age < 3000) return "too-fast";
  if (age > 24 * 3600 * 1000) return "stale-ts";
  return null;
}

/** Fixed-window counter in the "access" table. Returns true when over the limit. */
async function overLimit(key, max, windowMs) {
  var t = await getTable(ACCESS_TABLE);
  var bucket = Math.floor(Date.now() / windowMs);
  var rowKey = key + "-" + bucket;
  var count = 0;
  try {
    var ent = await t.getEntity("ratelimit", rowKey);
    count = ent.count || 0;
  } catch (e) {
    if (e.statusCode !== 404) return false; // storage hiccup: don't block
  }
  if (count >= max) return true;
  await t.upsertEntity({ partitionKey: "ratelimit", rowKey: rowKey, count: count + 1 }, "Replace");
  return false;
}

/** Referrer + UTM tags sent by /access.js. Sanitized and size-capped. */
function attribution(body) {
  var a = (body && typeof body.attribution === "object" && body.attribution) || {};
  function clean(v, n) { return String(v || "").replace(/[\r\n\t]/g, " ").trim().substring(0, n || 200); }
  return {
    referrer: clean(a.referrer, 300),
    landing: clean(a.landing, 200),
    utmSource: clean(a.utm_source, 100),
    utmMedium: clean(a.utm_medium, 100),
    utmCampaign: clean(a.utm_campaign, 100),
    utmTerm: clean(a.utm_term, 100),
    utmContent: clean(a.utm_content, 100),
    firstSeen: clean(a.first_seen, 40),
  };
}
function describeSource(formSource, attr) {
  var parts = [];
  if (attr.utmSource) parts.push("utm " + [attr.utmSource, attr.utmMedium, attr.utmCampaign].filter(Boolean).join("/"));
  if (attr.referrer) parts.push("ref " + attr.referrer);
  if (!parts.length) parts.push(attr.landing ? "direct to " + attr.landing : "direct");
  return (formSource || "api-direct") + " (" + parts.join(", ") + ")";
}

function json(context, status, body, extraHeaders, cookies) {
  context.res = {
    status: status,
    headers: Object.assign({ "Content-Type": "application/json", "Cache-Control": "no-store" }, extraHeaders || {}),
    body: body,
  };
  if (cookies) context.res.cookies = cookies;
}

module.exports = {
  ACCESS_TABLE, SESSION_COOKIE, HINT_COOKIE, LINK_TTL_SEC, SESSION_TTL_SEC,
  getTable, _setTableFactory,
  normalizeEmail, isValidEmail, emailKey, userId, loadAllowlist, isAllowed,
  signToken, verifyToken, parseCookies, sessionCookies, getSessionUser, swaPrincipal,
  clientIpHash, botCheck, overLimit, attribution, describeSource, json,
};
