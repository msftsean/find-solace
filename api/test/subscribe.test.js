const test = require("node:test");
const assert = require("node:assert");
const { makeStore } = require("./fake-table");
const dt = require("@azure/data-tables");

process.env.AZURE_STORAGE_CONNECTION_STRING = "UseDevelopmentStorage=true";
process.env.SOLACE_ALLOWLIST = "invited@example.com";
const factory = makeStore();
const cache = {};
const tables = (n) => cache[n] || (cache[n] = factory(n));
dt.TableClient.fromConnectionString = (_c, name) => tables(name);
require("../shared/access")._setTableFactory(tables);
const subscribe = require("../subscribe");

function ctx() { const l = () => {}; l.warn = l; l.error = l; return { log: l, res: null }; }
const subs = () => Array.from(tables("subscribers").rows.values()).filter((r) => r.partitionKey === "newsletter");

test("subscribe: direct API post (no source/ts) is dropped", async () => {
  const c = ctx();
  await subscribe(c, { headers: {}, body: { email: "sharkgiraffez438@outlook.com" } });
  assert.equal(c.res.status, 200);
  assert.equal(subs().length, 0);
});

test("subscribe: form post stores referrer/UTM and agent access flag", async () => {
  const c = ctx();
  await subscribe(c, { headers: {}, body: {
    email: "Reader@Example.com", source: "footer", website: "", ts: String(Date.now() - 8000),
    attribution: { referrer: "https://www.linkedin.com/", utm_source: "linkedin", utm_campaign: "launch", landing: "/" },
  } });
  assert.equal(c.res.status, 200);
  const r = subs()[0];
  assert.equal(r.email, "reader@example.com");
  assert.equal(r.utmSource, "linkedin");
  assert.equal(r.agentAccess, "none");
  assert.match(r.source, /^footer \(utm linkedin\/launch, ref https:\/\/www\.linkedin\.com\/\)$/);
});
