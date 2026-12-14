#!/usr/bin/env node
/**
 * Solace access admin. Run from api/ after `npm ci`:
 *
 *   export AZURE_STORAGE_CONNECTION_STRING=...   # same value as the SWA app setting
 *   node tools/solace-admin.js <command> [args]
 *
 * Commands
 *   list                          allowlist rows in the "access" table (app-setting entries not shown)
 *   allow <email...>              add to allowlist
 *   revoke <email...>             disable (takes effect within 60s; also kills existing sessions)
 *   approve <email> [--invite]    allow + mark waitlist row approved; --invite emails a sign-in link
 *                                 (--invite needs ACS_CONNECTION_STRING, SENDER_EMAIL, SOLACE_SESSION_SECRET, SITE_URL)
 *   waitlist                      access requests from the agent gate
 *   subscribers [--not-allowed]   newsletter signups (table "subscribers"), with agent access flag
 *   remove-subscriber <email> --yes   delete a newsletter row
 *   usage [YYYYMMDD]              token usage per user for a UTC day (default today)
 *   prune                         delete rate-limit rows older than 2 days and usage older than 35 days
 */
var a = require("../shared/access");
var { TableClient } = require("@azure/data-tables");

var conn = process.env.AZURE_STORAGE_CONNECTION_STRING;
if (!conn) { console.error("Set AZURE_STORAGE_CONNECTION_STRING first."); process.exit(1); }

var args = process.argv.slice(2);
var cmd = args.shift();
var flags = new Set(args.filter(function (x) { return x.indexOf("--") === 0; }));
var positional = args.filter(function (x) { return x.indexOf("--") !== 0; }).map(a.normalizeEmail);

async function all(t, filter) {
  var out = [];
  for await (var e of t.listEntities({ queryOptions: { filter: filter } })) out.push(e);
  return out;
}
function table(rows, cols) {
  if (!rows.length) return console.log("(none)");
  console.table(rows.map(function (r) {
    var o = {}; cols.forEach(function (c) { o[c] = r[c] === undefined ? "" : r[c]; }); return o;
  }));
}

(async function main() {
  var acc = await a.getTable(a.ACCESS_TABLE);
  switch (cmd) {
    case "list": {
      var rows = await all(acc, "PartitionKey eq 'allow'");
      table(rows, ["email", "enabled", "addedAt", "lastSignInAt"]);
      if (process.env.SOLACE_ALLOWLIST) console.log("Plus app-setting SOLACE_ALLOWLIST (local env): " + process.env.SOLACE_ALLOWLIST);
      break;
    }
    case "allow":
    case "revoke": {
      if (!positional.length) throw new Error("Give at least one email.");
      for (var e of positional) {
        if (!a.isValidEmail(e)) throw new Error("Not an email: " + e);
        await acc.upsertEntity({
          partitionKey: "allow", rowKey: a.emailKey(e), email: e,
          enabled: cmd === "allow",
          [cmd === "allow" ? "addedAt" : "revokedAt"]: new Date().toISOString(),
        }, "Merge");
        console.log((cmd === "allow" ? "allowed " : "revoked ") + e);
      }
      break;
    }
    case "approve": {
      var email = positional[0];
      if (!email || !a.isValidEmail(email)) throw new Error("Usage: approve <email> [--invite]");
      await acc.upsertEntity({ partitionKey: "allow", rowKey: a.emailKey(email), email: email, enabled: true, addedAt: new Date().toISOString() }, "Merge");
      try { await acc.updateEntity({ partitionKey: "waitlist", rowKey: a.emailKey(email), status: "approved", approvedAt: new Date().toISOString() }, "Merge"); } catch (e) { /* not on waitlist */ }
      console.log("approved " + email);
      if (flags.has("--invite")) {
        var { sendEmail } = require("../shared/notify");
        var site = (process.env.SITE_URL || "https://www.findsolace.io").replace(/\/+$/, "");
        var link = site + "/api/verify?token=" + encodeURIComponent(a.signToken({ typ: "link", e: email }, 7 * 24 * 3600));
        var ok = await sendEmail({ log: { warn: console.warn } }, email, "You're invited to Solace",
          "You're in. This link signs you in to Solace and works for 7 days:\n\n" + link);
        console.log(ok ? "invite sent" : "invite NOT sent (check ACS settings)");
      } else {
        console.log("They can now request a sign-in link from the chat on the site.");
      }
      break;
    }
    case "waitlist": {
      var w = await all(acc, "PartitionKey eq 'waitlist'");
      w.sort(function (x, y) { return String(y.requestedAt).localeCompare(String(x.requestedAt)); });
      table(w, ["email", "status", "requestedAt", "requests", "source"]);
      break;
    }
    case "subscribers": {
      var allow = await a.loadAllowlist();
      var subs = TableClient.fromConnectionString(conn, "subscribers");
      var s = await all(subs, "PartitionKey eq 'newsletter'");
      s.forEach(function (r) { r.agent = allow.has(r.email) ? "yes" : "no"; });
      if (flags.has("--not-allowed")) s = s.filter(function (r) { return r.agent === "no"; });
      s.sort(function (x, y) { return String(y.subscribedAt).localeCompare(String(x.subscribedAt)); });
      table(s, ["email", "subscribedAt", "source", "agent"]);
      break;
    }
    case "remove-subscriber": {
      var target = positional[0];
      if (!target) throw new Error("Usage: remove-subscriber <email> --yes");
      if (!flags.has("--yes")) throw new Error("Refusing without --yes.");
      var subs2 = TableClient.fromConnectionString(conn, "subscribers");
      await subs2.deleteEntity("newsletter", a.emailKey(target));
      console.log("removed " + target);
      break;
    }
    case "usage": {
      var day = positional[0] || new Date().toISOString().slice(0, 10).replace(/-/g, "");
      var u = await all(acc, "PartitionKey eq 'usage-" + day + "'");
      u.sort(function (x, y) { return (y.tokens || 0) - (x.tokens || 0); });
      table(u, ["rowKey", "email", "tokens", "requests", "updatedAt"]);
      break;
    }
    case "prune": {
      var n = 0;
      var cutoffBucket = Date.now() - 2 * 24 * 3600 * 1000;
      for (var r of await all(acc, "PartitionKey eq 'ratelimit'")) {
        if (new Date(r.timestamp).getTime() < cutoffBucket) { await acc.deleteEntity(r.partitionKey, r.rowKey); n++; }
      }
      var cutoffDay = new Date(Date.now() - 35 * 24 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, "");
      for (var r2 of await all(acc, "PartitionKey ge 'usage-' and PartitionKey lt 'usage-" + cutoffDay + "'")) {
        await acc.deleteEntity(r2.partitionKey, r2.rowKey); n++;
      }
      console.log("pruned " + n + " rows");
      break;
    }
    default:
      console.log(require("fs").readFileSync(__filename, "utf8").split("*/")[0]);
  }
})().catch(function (e) { console.error(e.message); process.exit(1); });
