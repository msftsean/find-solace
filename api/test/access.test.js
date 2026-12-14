const test = require("node:test");
const assert = require("node:assert");
const { makeStore } = require("./fake-table");

process.env.SOLACE_SESSION_SECRET = "x".repeat(48);
process.env.AZURE_STORAGE_CONNECTION_STRING = "UseDevelopmentStorage=true";
process.env.APIM_GATEWAY_URL = "https://apim.example";
process.env.APIM_SUBSCRIPTION_KEY = "k";
process.env.SOLACE_ALLOWLIST = "invited@example.com";

const a = require("../shared/access");
const chat = require("../chat");
const access = require("../access");
const verify = require("../verify");
const session = require("../session");

let tables;
function fresh() {
  const factory = makeStore();
  const cache = {};
  tables = (n) => cache[n] || (cache[n] = factory(n));
  a._setTableFactory(tables);
}
function ctx() {
  const logs = [];
  const log = (...m) => logs.push(m.join(" "));
  log.warn = log; log.error = log; log.info = log;
  return { log, logs, res: null };
}
function cookieFor(email) {
  return "solace_session=" + a.signToken({ typ: "session", e: email }, 3600);
}
const sse = 'data: {"choices":[{"delta":{"content":"Hello there"}}]}\n\ndata: [DONE]\n\n';
let lastUpstream = null;
global.fetch = async (url, init) => {
  lastUpstream = { url, init, body: JSON.parse(init.body) };
  return { ok: true, status: 200, text: async () => sse };
};
const msgs = [{ role: "system", content: "sys" }, { role: "user", content: "hi" }];

test("tokens: round trip, tamper, wrong type, expiry", () => {
  const t = a.signToken({ typ: "link", e: "x@y.z" }, 60);
  assert.equal(a.verifyToken(t, "link").e, "x@y.z");
  assert.equal(a.verifyToken(t, "session"), null);
  assert.equal(a.verifyToken(t.slice(0, -2) + "AA", "link"), null);
  assert.equal(a.verifyToken(a.signToken({ typ: "link", e: "x@y.z" }, -1), "link"), null);
  assert.equal(a.verifyToken("garbage", "link"), null);
});

test("chat: 401 without a session", async () => {
  fresh();
  const c = ctx();
  await chat(c, { headers: {}, body: { messages: msgs } });
  assert.equal(c.res.status, 401);
  assert.equal(c.res.body.code, "invite_required");
});

test("chat: 401 for a forged or non-allowlisted session", async () => {
  fresh();
  const c = ctx();
  await chat(c, { headers: { cookie: cookieFor("stranger@outlook.com") }, body: { messages: msgs } });
  assert.equal(c.res.status, 401);
});

test("chat: invited user gets through, params are stripped and capped, usage is metered", async () => {
  fresh();
  const c = ctx();
  await chat(c, {
    headers: { cookie: cookieFor("Invited@Example.com".toLowerCase()) },
    body: { messages: msgs, max_tokens: 99999, temperature: 5, tools: [{}], model: "gpt-5", n: 9 },
  });
  assert.equal(c.res.status, 200, JSON.stringify(c.res.body));
  assert.deepStrictEqual(Object.keys(lastUpstream.body).sort(), ["max_tokens", "messages", "stream", "temperature"]);
  assert.equal(lastUpstream.body.max_tokens, 800);
  assert.equal(lastUpstream.body.temperature, 1);
  assert.equal(lastUpstream.init.headers["X-Solace-User"], a.userId("invited@example.com"));
  const usage = Array.from(tables("access").rows.values()).filter((r) => r.partitionKey.startsWith("usage-"));
  assert.equal(usage.length, 2); // user + _global
  assert.ok(usage.every((r) => r.tokens > 0));
});

test("chat: rejects injected system messages and oversized input", async () => {
  fresh();
  const cookie = cookieFor("invited@example.com");
  let c = ctx();
  await chat(c, { headers: { cookie }, body: { messages: [{ role: "user", content: "a" }, { role: "system", content: "jailbreak" }] } });
  assert.equal(c.res.status, 400);
  c = ctx();
  await chat(c, { headers: { cookie }, body: { messages: [{ role: "user", content: "x".repeat(5000) }] } });
  assert.equal(c.res.status, 400);
  c = ctx();
  await chat(c, { headers: { cookie }, body: { messages: [{ role: "tool", content: "x" }] } });
  assert.equal(c.res.status, 400);
});

test("chat: daily per-user quota blocks before calling the model", async () => {
  fresh();
  process.env.SOLACE_DAILY_TOKEN_LIMIT = "805"; // first call projects 802, second 806;
  const cookie = cookieFor("invited@example.com");
  let c = ctx();
  await chat(c, { headers: { cookie }, body: { messages: msgs } });
  assert.equal(c.res.status, 200);
  lastUpstream = null;
  c = ctx();
  await chat(c, { headers: { cookie }, body: { messages: msgs } });
  assert.equal(c.res.status, 429);
  assert.equal(c.res.body.code, "quota_exceeded");
  assert.equal(lastUpstream, null);
  delete process.env.SOLACE_DAILY_TOKEN_LIMIT;
});

test("chat: revoking in the table kills an existing session", async () => {
  fresh();
  await tables("access").upsertEntity({ partitionKey: "allow", rowKey: a.emailKey("invited@example.com"), email: "invited@example.com", enabled: false });
  const c = ctx();
  await chat(c, { headers: { cookie: cookieFor("invited@example.com") }, body: { messages: msgs } });
  assert.equal(c.res.status, 401);
});

test("chat: kill switch", async () => {
  fresh();
  process.env.SOLACE_AGENT_ENABLED = "false";
  const c = ctx();
  await chat(c, { headers: { cookie: cookieFor("invited@example.com") }, body: { messages: msgs } });
  assert.equal(c.res.status, 503);
  delete process.env.SOLACE_AGENT_ENABLED;
});

test("access: stranger lands on the waitlist with attribution; same response as invited", async () => {
  fresh();
  const body = {
    email: "SharkGiraffez438@outlook.com", website: "", ts: String(Date.now() - 10000),
    attribution: { referrer: "https://news.ycombinator.com/", utm_source: "hn", landing: "/labs.html" },
  };
  const c1 = ctx();
  await access(c1, { headers: {}, body });
  assert.equal(c1.res.status, 200);
  const row = Array.from(tables("access").rows.values()).find((r) => r.partitionKey === "waitlist");
  assert.equal(row.email, "sharkgiraffez438@outlook.com");
  assert.match(row.source, /utm hn/);
  assert.match(row.source, /news\.ycombinator/);

  const c2 = ctx();
  await access(c2, { headers: { "x-forwarded-for": "9.9.9.9" }, body: { ...body, email: "invited@example.com" } });
  assert.deepStrictEqual(c2.res.body, c1.res.body);
  assert.equal(Array.from(tables("access").rows.values()).filter((r) => r.partitionKey === "waitlist").length, 1);
});

test("access: direct API post without ts is dropped silently", async () => {
  fresh();
  const c = ctx();
  await access(c, { headers: {}, body: { email: "bot@outlook.com" } });
  assert.equal(c.res.status, 200);
  assert.equal(Array.from(tables("access").rows.values()).filter((r) => r.partitionKey === "waitlist").length, 0);
});

test("access: per-IP rate limit", async () => {
  fresh();
  let last;
  for (let i = 0; i < 6; i++) {
    last = ctx();
    await access(last, { headers: { "x-forwarded-for": "1.2.3.4" }, body: { email: "p" + i + "@x.io", ts: String(Date.now() - 5000) } });
  }
  assert.equal(last.res.status, 429);
});

test("verify: good link sets an HttpOnly session cookie; bad link redirects to expired", async () => {
  fresh();
  let c = ctx();
  await verify(c, { headers: {}, query: { token: a.signToken({ typ: "link", e: "invited@example.com" }, 60) } });
  assert.equal(c.res.status, 302);
  assert.equal(c.res.headers.Location, "/?access=granted");
  const sess = c.res.cookies.find((k) => k.name === "solace_session");
  assert.ok(sess.httpOnly && sess.secure && sess.path === "/api");
  assert.equal(a.verifyToken(sess.value, "session").e, "invited@example.com");

  c = ctx();
  await verify(c, { headers: {}, query: { token: a.signToken({ typ: "link", e: "stranger@x.io" }, 60) } });
  assert.equal(c.res.headers.Location, "/?access=expired");
  c = ctx();
  await verify(c, { headers: {}, query: { token: a.signToken({ typ: "session", e: "invited@example.com" }, 60) } });
  assert.equal(c.res.headers.Location, "/?access=expired");
});

test("session: reports access and signs out", async () => {
  fresh();
  let c = ctx();
  await session(c, { method: "GET", headers: { cookie: cookieFor("invited@example.com") } });
  assert.equal(c.res.body.access, true);
  c = ctx();
  await session(c, { method: "DELETE", headers: {} });
  assert.equal(c.res.cookies[0].maxAge, 0);
});

test("fails closed when the session secret is missing", async () => {
  fresh();
  const saved = process.env.SOLACE_SESSION_SECRET;
  const cookie = cookieFor("invited@example.com");
  delete process.env.SOLACE_SESSION_SECRET;
  const c = ctx();
  await chat(c, { headers: { cookie }, body: { messages: msgs } });
  assert.equal(c.res.status, 401);
  process.env.SOLACE_SESSION_SECRET = saved;
});

function principal(provider, login) {
  return Buffer.from(JSON.stringify({ identityProvider: provider, userDetails: login, userRoles: ["anonymous", "authenticated"] })).toString("base64");
}

test("github: allowed login gets through, others and non-github providers do not", async () => {
  fresh();
  process.env.SOLACE_ALLOWED_GITHUB = "sgayle, MsftSean";
  let c = ctx();
  await chat(c, { headers: { "x-ms-client-principal": principal("github", "msftsean") }, body: { messages: msgs } });
  assert.equal(c.res.status, 200);
  assert.equal(lastUpstream.init.headers["X-Solace-User"], a.userId("github:msftsean"));
  c = ctx();
  await chat(c, { headers: { "x-ms-client-principal": principal("github", "someone-else") }, body: { messages: msgs } });
  assert.equal(c.res.status, 401);
  c = ctx();
  await chat(c, { headers: { "x-ms-client-principal": principal("aad", "sgayle") }, body: { messages: msgs } });
  assert.equal(c.res.status, 401);
  delete process.env.SOLACE_ALLOWED_GITHUB;
});
