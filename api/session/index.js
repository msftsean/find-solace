/**
 * GET    /api/session -> { access: true|false }
 * DELETE /api/session -> sign out (clears cookies)
 */
var a = require("../shared/access");

module.exports = async function (context, req) {
  if ((req.method || "").toUpperCase() === "DELETE") {
    return a.json(context, 200, { access: false }, null, a.sessionCookies("", 0));
  }
  var user = await a.getSessionUser(req);
  a.json(context, 200, { access: !!user });
};
