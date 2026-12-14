/**
 * POST /api/access  { email, website, ts, attribution }
 * Request access to the Solace agent.
 *   allowlisted  -> email a 30-minute sign-in link
 *   otherwise    -> add to the waitlist and notify the owner
 * Always returns the same response so the allowlist can't be probed.
 */
var a = require("../shared/access");
var { sendEmail, notifyOwner } = require("../shared/notify");

var GENERIC = {
  success: true,
  message: "Thanks. If you have an invite, a sign-in link is on its way to your inbox. If not, you're on the waitlist and we'll be in touch.",
};

module.exports = async function (context, req) {
  var body = req.body && typeof req.body === "object" ? req.body : null;
  if (!body) return a.json(context, 400, { error: "Request body is required." });

  var bot = a.botCheck(body);
  if (bot) {
    context.log.warn("access: bot check failed (" + bot + ")");
    return a.json(context, 200, GENERIC);
  }

  var email = a.normalizeEmail(body.email);
  if (!a.isValidEmail(email)) return a.json(context, 400, { error: "Please enter a valid email address." });

  var ipHash = a.clientIpHash(req);
  try {
    if (await a.overLimit("access-ip-" + ipHash, 5, 3600 * 1000) ||
        await a.overLimit("access-email-" + a.userId(email), 3, 3600 * 1000)) {
      return a.json(context, 429, { error: "Too many requests. Please try again later." }, { "Retry-After": "3600" });
    }

    var attr = a.attribution(body);
    var allowed = await a.isAllowed(email);
    var t = await a.getTable(a.ACCESS_TABLE);

    if (allowed) {
      var token = a.signToken({ typ: "link", e: email }, a.LINK_TTL_SEC);
      var site = (process.env.SITE_URL || "https://www.findsolace.io").replace(/\/+$/, "");
      var link = site + "/api/verify?token=" + encodeURIComponent(token);
      await sendEmail(
        context,
        email,
        "Your Solace sign-in link",
        "Here's your link to Solace. It works once and expires in 30 minutes.\n\n" + link +
          "\n\nIf you didn't ask for this, you can ignore this email.",
        '<p>Here\'s your link to Solace. It expires in 30 minutes.</p><p><a href="' + link +
          '">Open Solace</a></p><p style="color:#8B7E6E">If you didn\'t ask for this, you can ignore this email.</p>'
      );
    } else {
      var key = a.emailKey(email);
      var existing = null;
      try { existing = await t.getEntity("waitlist", key); } catch (e) { /* new */ }
      await t.upsertEntity({
        partitionKey: "waitlist",
        rowKey: key,
        email: email,
        status: existing ? existing.status : "requested",
        requestedAt: existing ? existing.requestedAt : new Date().toISOString(),
        lastRequestAt: new Date().toISOString(),
        requests: ((existing && existing.requests) || 0) + 1,
        source: a.describeSource("agent-gate", attr),
        referrer: attr.referrer,
        utmSource: attr.utmSource,
        utmMedium: attr.utmMedium,
        utmCampaign: attr.utmCampaign,
        landing: attr.landing,
        ipHash: ipHash,
      }, "Merge");
      if (!existing) {
        notifyOwner(context, "Solace access request: " + email,
          "Someone asked for access to the Solace agent.\n\nEmail: " + email +
          "\nSource: " + a.describeSource("agent-gate", attr) +
          "\nTime: " + new Date().toISOString() +
          "\n\nApprove: cd api && node tools/solace-admin.js approve " + email);
      }
    }
    return a.json(context, 200, GENERIC);
  } catch (err) {
    context.log.error("access: " + err.message);
    return a.json(context, 500, { error: "Something went wrong. Please try again." });
  }
};
