/**
 * POST /api/subscribe
 * Stores newsletter signups in Azure Table Storage with honeypot + time-based bot protection.
 * Newsletter signup does NOT grant agent access; that goes through /api/access + the allowlist.
 * Sends SMS notification to owner on each signup.
 */
var crypto = require("crypto");
var { TableClient } = require("@azure/data-tables");
var { EmailClient } = require("@azure/communication-email");
var access = require("../shared/access");

var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
var RATE_LIMIT_MAX = 5;       // max submissions per IP per window
var RATE_LIMIT_WINDOW_MS = 3600000; // 1 hour

module.exports = async function (context, req) {
  var connStr = process.env.AZURE_STORAGE_CONNECTION_STRING;
  if (!connStr) {
    context.res = {
      status: 500,
      headers: { "Content-Type": "application/json" },
      body: { error: "Server configuration error." },
    };
    return;
  }

  if (!req.body || typeof req.body !== "object") {
    context.res = {
      status: 400,
      headers: { "Content-Type": "application/json" },
      body: { error: "Request body is required." },
    };
    return;
  }

  var email = (req.body.email || "").trim().toLowerCase();
  var formSource = typeof req.body.source === "string" ? req.body.source.substring(0, 40) : "";
  var attr = access.attribution(req.body);
  var source = access.describeSource(formSource, attr);

  // Honeypot, missing/too-fast/stale timestamp. Real forms always send ts and source;
  // a POST without them came straight at the API (the "Source: unknown" signups).
  var bot = access.botCheck(req.body);
  if (!bot && !formSource) bot = "no-source";
  if (bot) {
    context.log.warn("subscribe: bot check failed (" + bot + ")");
    context.res = {
      status: 200,
      headers: { "Content-Type": "application/json" },
      body: { success: true },
    };
    return;
  }

  // Email validation
  if (!email || !EMAIL_RE.test(email)) {
    context.res = {
      status: 400,
      headers: { "Content-Type": "application/json" },
      body: { error: "Please enter a valid email address." },
    };
    return;
  }

  // Hash the IP for abuse tracking (not raw IP)
  var clientIp = req.headers["x-forwarded-for"] || req.headers["x-client-ip"] || "unknown";
  var ipHash = crypto.createHash("sha256").update(clientIp.split(",")[0].trim()).digest("hex").substring(0, 16);

  try {
    var tableClient = TableClient.fromConnectionString(connStr, "subscribers");

    // Rate limiting: check recent submissions from this IP
    var rateKey = "rate-" + ipHash;
    try {
      var rateEntity = await tableClient.getEntity("ratelimit", rateKey);
      var windowStart = new Date(rateEntity.windowStart).getTime();
      var count = rateEntity.count || 0;
      if (Date.now() - windowStart < RATE_LIMIT_WINDOW_MS && count >= RATE_LIMIT_MAX) {
        context.log.warn("Rate limit exceeded for IP hash: " + ipHash);
        context.res = {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "3600" },
          body: { error: "Too many requests. Please try again later." },
        };
        return;
      }
      // Within window but under limit — increment
      if (Date.now() - windowStart < RATE_LIMIT_WINDOW_MS) {
        await tableClient.upsertEntity({
          partitionKey: "ratelimit",
          rowKey: rateKey,
          windowStart: rateEntity.windowStart,
          count: count + 1,
        });
      } else {
        // Window expired — reset
        await tableClient.upsertEntity({
          partitionKey: "ratelimit",
          rowKey: rateKey,
          windowStart: new Date().toISOString(),
          count: 1,
        });
      }
    } catch (rateErr) {
      // Entity doesn't exist — first request from this IP
      if (rateErr.statusCode === 404) {
        await tableClient.upsertEntity({
          partitionKey: "ratelimit",
          rowKey: rateKey,
          windowStart: new Date().toISOString(),
          count: 1,
        });
      }
      // Other errors — don't block the signup, just log
      else {
        context.log.warn("Rate limit check failed:", rateErr.message);
      }
    }

    var invited = await access.isAllowed(email);
    var rowKey = crypto.createHash("sha256").update(email).digest("hex");

    await tableClient.upsertEntity({
      partitionKey: "newsletter",
      rowKey: rowKey,
      email: email,
      source: source,
      formSource: formSource,
      referrer: attr.referrer,
      landing: attr.landing,
      utmSource: attr.utmSource,
      utmMedium: attr.utmMedium,
      utmCampaign: attr.utmCampaign,
      utmTerm: attr.utmTerm,
      utmContent: attr.utmContent,
      agentAccess: invited ? "invited" : "none",
      subscribedAt: new Date().toISOString(),
      ipHash: ipHash,
    });

    // Email notification to owner (non-blocking — don't fail the signup if email fails)
    var acsConn = process.env.ACS_CONNECTION_STRING;
    var notifyEmail = process.env.NOTIFY_EMAIL;
    var senderEmail = process.env.SENDER_EMAIL;
    if (acsConn && notifyEmail && senderEmail) {
      try {
        var emailClient = new EmailClient(acsConn);
        // Fire-and-forget: don't await pollUntilDone so signup response isn't delayed
        emailClient.beginSend({
          senderAddress: senderEmail,
          content: {
            subject: "Solace signup: " + email,
            plainText: "New signup on Solace!\n\nEmail: " + email + "\nSource: " + source + "\nAgent access: " + (invited ? "yes (on allowlist)" : "no (approve with: node tools/solace-admin.js approve " + email + ")") + "\nTime: " + new Date().toISOString(),
          },
          recipients: {
            to: [{ address: notifyEmail }],
          },
        }).catch(function (emailErr) {
          context.log.warn("Email notification failed:", emailErr.message);
        });
      } catch (emailErr) {
        context.log.warn("Email notification failed:", emailErr.message);
      }
    }

    context.res = {
      status: 200,
      headers: { "Content-Type": "application/json" },
      body: { success: true },
    };
  } catch (err) {
    context.log.error("Table Storage error:", err.message);
    context.res = {
      status: 500,
      headers: { "Content-Type": "application/json" },
      body: { error: "Something went wrong. Please try again." },
    };
  }
};
