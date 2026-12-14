/**
 * POST /api/chat
 * Invite-only proxy to APIM -> Azure OpenAI. Returns the SSE payload to the widget.
 *
 * Gates, in order:
 *   1. SOLACE_AGENT_ENABLED != "false"                 (kill switch)
 *   2. valid session cookie for an allowlisted email    (401 invite_required)
 *   3. per-user request rate                            (429 rate_limited)
 *   4. per-user and global daily token budgets          (429 quota_exceeded)
 *   5. request shape: only messages/temperature pass through, max_tokens capped
 *
 * App settings (defaults in brackets):
 *   SOLACE_DAILY_TOKEN_LIMIT [50000]   per user per UTC day
 *   SOLACE_GLOBAL_DAILY_TOKEN_LIMIT [500000]  all users per UTC day
 *   SOLACE_MAX_OUTPUT_TOKENS [800]
 */
var a = require("../shared/access");

var MAX_MESSAGES = 22;          // system + 10 pairs (widget sends 20 history max) + current
var MAX_SYSTEM_CHARS = 24000;
var MAX_MESSAGE_CHARS = 4000;
var MAX_TOTAL_CHARS = 48000;
var USER_REQ_PER_10MIN = 30;

function intEnv(name, dflt) {
  var v = parseInt(process.env[name], 10);
  return isFinite(v) && v > 0 ? v : dflt;
}
function today() {
  return new Date().toISOString().slice(0, 10).replace(/-/g, "");
}
function estimateTokens(chars) {
  return Math.ceil(chars / 4);
}

/** Returns { body, inputChars } or { error } */
function sanitize(raw) {
  if (!raw || !Array.isArray(raw.messages) || !raw.messages.length) return { error: "messages is required." };
  if (raw.messages.length > MAX_MESSAGES) return { error: "Conversation is too long. Start a new chat." };
  var total = 0;
  var messages = [];
  for (var i = 0; i < raw.messages.length; i++) {
    var m = raw.messages[i] || {};
    if (["system", "user", "assistant"].indexOf(m.role) === -1 || typeof m.content !== "string") {
      return { error: "Invalid message." };
    }
    if (m.role === "system" && i !== 0) return { error: "Invalid message." };
    var cap = m.role === "system" ? MAX_SYSTEM_CHARS : MAX_MESSAGE_CHARS;
    if (m.content.length > cap) return { error: "Message is too long." };
    total += m.content.length;
    messages.push({ role: m.role, content: m.content });
  }
  if (total > MAX_TOTAL_CHARS) return { error: "Conversation is too long. Start a new chat." };
  var maxOut = intEnv("SOLACE_MAX_OUTPUT_TOKENS", 800);
  var temp = Number(raw.temperature);
  return {
    inputChars: total,
    maxOut: maxOut,
    body: {
      messages: messages,
      stream: true,
      max_tokens: Math.min(parseInt(raw.max_tokens, 10) || maxOut, maxOut),
      temperature: isFinite(temp) ? Math.max(0, Math.min(1, temp)) : 0.7,
    },
  };
}

/** Pulls completion text length and usage (if the backend sent it) out of the SSE text. */
function measureSse(sse) {
  var outChars = 0;
  var usage = null;
  sse.split("\n").forEach(function (line) {
    line = line.trim();
    if (line.indexOf("data: ") !== 0) return;
    var data = line.substring(6);
    if (data === "[DONE]") return;
    try {
      var j = JSON.parse(data);
      if (j.usage && j.usage.total_tokens) usage = j.usage;
      var d = j.choices && j.choices[0] && j.choices[0].delta;
      if (d && typeof d.content === "string") outChars += d.content.length;
    } catch (e) { /* ignore */ }
  });
  return { outChars: outChars, usage: usage };
}

async function readUsage(t, rowKey) {
  try {
    var e = await t.getEntity("usage-" + today(), rowKey);
    return e;
  } catch (err) {
    if (err.statusCode === 404) return null;
    throw err;
  }
}
async function addUsage(t, rowKey, tokens, extra) {
  var pk = "usage-" + today();
  // Optimistic concurrency with a few retries; drift under heavy contention is acceptable.
  for (var attempt = 0; attempt < 3; attempt++) {
    var cur = await readUsage(t, rowKey);
    var next = Object.assign({
      partitionKey: pk,
      rowKey: rowKey,
      tokens: ((cur && cur.tokens) || 0) + tokens,
      requests: ((cur && cur.requests) || 0) + 1,
      updatedAt: new Date().toISOString(),
    }, extra || {});
    try {
      if (cur) await t.updateEntity(next, "Replace", { etag: cur.etag });
      else await t.createEntity(next);
      return;
    } catch (e) {
      if (e.statusCode !== 412 && e.statusCode !== 409) throw e;
    }
  }
}

module.exports = async function (context, req) {
  if (String(process.env.SOLACE_AGENT_ENABLED || "").toLowerCase() === "false") {
    return a.json(context, 503, { error: "Solace is taking a short break. Please try again later.", code: "disabled" });
  }

  var gatewayUrl = process.env.APIM_GATEWAY_URL;
  var subscriptionKey = process.env.APIM_SUBSCRIPTION_KEY;
  if (!gatewayUrl || !subscriptionKey) return a.json(context, 500, { error: "Server configuration error." });

  var user = await a.getSessionUser(req);
  if (!user) {
    return a.json(context, 401, {
      error: "Solace is invite-only right now. Request access and we'll be in touch.",
      code: "invite_required",
    });
  }

  var clean = sanitize(req.body && typeof req.body === "object" ? req.body : null);
  if (clean.error) return a.json(context, 400, { error: clean.error });

  var userLimit = intEnv("SOLACE_DAILY_TOKEN_LIMIT", 50000);
  var globalLimit = intEnv("SOLACE_GLOBAL_DAILY_TOKEN_LIMIT", 500000);
  var t;
  try {
    t = await a.getTable(a.ACCESS_TABLE);
    if (await a.overLimit("chat-user-" + user.uid, USER_REQ_PER_10MIN, 10 * 60 * 1000)) {
      return a.json(context, 429, { error: "You're sending messages quickly. Give it a minute.", code: "rate_limited" }, { "Retry-After": "60" });
    }
    var projected = estimateTokens(clean.inputChars) + clean.body.max_tokens;
    var u = await readUsage(t, user.uid);
    var g = await readUsage(t, "_global");
    if ((u && u.tokens || 0) + projected > userLimit) {
      return a.json(context, 429, { error: "You've reached today's limit with Solace. It resets at midnight UTC.", code: "quota_exceeded" });
    }
    if ((g && g.tokens || 0) + projected > globalLimit) {
      context.log.warn("chat: global daily token budget reached");
      return a.json(context, 429, { error: "Solace has reached today's limit. Please try again tomorrow.", code: "quota_exceeded" });
    }
  } catch (err) {
    // Storage is our meter. If it is down, fail closed rather than run unmetered.
    context.log.error("chat: usage check failed: " + err.message);
    return a.json(context, 503, { error: "The AI service is temporarily unavailable. Please try again in a few minutes." });
  }

  var url = gatewayUrl + "/solace/deployments/gpt-4.1-mini/chat/completions?api-version=2024-06-01";
  try {
    var upstream = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Ocp-Apim-Subscription-Key": subscriptionKey,
        "X-Solace-User": user.uid, // hashed id; APIM token-limit counter key
      },
      body: JSON.stringify(clean.body),
    });

    if (!upstream.ok) {
      // APIM llm-token-limit: 429 = tokens/minute, 403 = quota
      var status = upstream.status === 429 || upstream.status === 400 ? upstream.status : 502;
      var msg = upstream.status === 429
        ? "The AI service is busy. Please wait a moment and try again."
        : "An error occurred processing your request.";
      return a.json(context, status, { error: msg });
    }

    var sse = await upstream.text();
    var m = measureSse(sse);
    var used = m.usage ? m.usage.total_tokens : estimateTokens(clean.inputChars + m.outChars);
    try {
      await addUsage(t, user.uid, used, { email: user.email });
      await addUsage(t, "_global", used);
    } catch (e) {
      context.log.warn("chat: usage write failed: " + e.message);
    }

    // SWA managed functions (v3) buffer the response; the widget's SSE parser handles it.
    context.res = {
      status: 200,
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
      body: sse,
      isRaw: true,
    };
  } catch (err) {
    context.log.error("APIM request failed: " + err.message);
    a.json(context, 502, { error: "Unable to reach the AI service. Please try again." });
  }
};

module.exports._sanitize = sanitize;
module.exports._measureSse = measureSse;
