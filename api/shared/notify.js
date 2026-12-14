/** Fire-and-forget email via Azure Communication Services. Never throws. */
var { EmailClient } = require("@azure/communication-email");

var client = null;
function getClient() {
  var conn = process.env.ACS_CONNECTION_STRING;
  if (!conn || !process.env.SENDER_EMAIL) return null;
  if (!client) client = new EmailClient(conn);
  return client;
}

/** Sends and resolves once ACS accepted (or failed). Does not wait for delivery. */
async function sendEmail(context, to, subject, plainText, html) {
  var c = getClient();
  if (!c) { context.log.warn("ACS not configured; skipped email: " + subject); return false; }
  try {
    var content = { subject: subject, plainText: plainText };
    if (html) content.html = html;
    await c.beginSend({
      senderAddress: process.env.SENDER_EMAIL,
      content: content,
      recipients: { to: [{ address: to }] },
    });
    return true;
  } catch (e) {
    context.log.warn("Email send failed: " + e.message);
    return false;
  }
}

function notifyOwner(context, subject, text) {
  var to = process.env.NOTIFY_EMAIL;
  if (!to) return Promise.resolve(false);
  return sendEmail(context, to, subject, text);
}

module.exports = { sendEmail, notifyOwner };
