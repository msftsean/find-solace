/**
 * GET /api/verify?token=...
 * Swaps a magic-link token for a 30-day HttpOnly session cookie, then redirects home.
 */
var a = require("../shared/access");

function redirect(context, location, cookies) {
  context.res = {
    status: 302,
    headers: { Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
    body: "",
  };
  if (cookies) context.res.cookies = cookies;
}

module.exports = async function (context, req) {
  var payload = null;
  try { payload = a.verifyToken((req.query && req.query.token) || "", "link"); }
  catch (e) { context.log.error("verify: " + e.message); }

  if (!payload || !payload.e || !(await a.isAllowed(payload.e))) {
    return redirect(context, "/?access=expired");
  }
  var session = a.signToken({ typ: "session", e: payload.e }, a.SESSION_TTL_SEC);
  try {
    var t = await a.getTable(a.ACCESS_TABLE);
    await t.upsertEntity({
      partitionKey: "allow",
      rowKey: a.emailKey(payload.e),
      email: payload.e,
      lastSignInAt: new Date().toISOString(),
    }, "Merge");
  } catch (e) { /* non-fatal */ }
  redirect(context, "/?access=granted", a.sessionCookies(session, a.SESSION_TTL_SEC));
};
