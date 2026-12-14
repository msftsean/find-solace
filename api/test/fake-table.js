// Minimal in-memory stand-in for @azure/data-tables TableClient.
function err(code) { var e = new Error("status " + code); e.statusCode = code; return e; }
function makeStore() {
  var tables = {};
  return function factory(name) {
    var rows = tables[name] || (tables[name] = new Map());
    var etag = 0;
    var k = function (pk, rk) { return pk + "\u0000" + rk; };
    return {
      rows: rows,
      createTable: async function () { throw err(409); },
      getEntity: async function (pk, rk) {
        var r = rows.get(k(pk, rk));
        if (!r) throw err(404);
        return Object.assign({}, r);
      },
      upsertEntity: async function (e, mode) {
        var key = k(e.partitionKey, e.rowKey);
        var cur = rows.get(key);
        rows.set(key, Object.assign(mode === "Replace" || !cur ? {} : cur, e, { etag: String(++etag), timestamp: new Date().toISOString() }));
      },
      createEntity: async function (e) {
        var key = k(e.partitionKey, e.rowKey);
        if (rows.has(key)) throw err(409);
        rows.set(key, Object.assign({}, e, { etag: String(++etag) }));
      },
      updateEntity: async function (e, mode, opts) {
        var key = k(e.partitionKey, e.rowKey);
        var cur = rows.get(key);
        if (!cur) throw err(404);
        if (opts && opts.etag && opts.etag !== cur.etag) throw err(412);
        rows.set(key, Object.assign(mode === "Replace" ? {} : cur, e, { etag: String(++etag) }));
      },
      deleteEntity: async function (pk, rk) { rows.delete(k(pk, rk)); },
      listEntities: function (opts) {
        var m = /PartitionKey eq '([^']+)'/.exec((opts && opts.queryOptions && opts.queryOptions.filter) || "");
        var list = Array.from(rows.values()).filter(function (r) { return !m || r.partitionKey === m[1]; });
        return (async function* () { for (var r of list) yield Object.assign({}, r); })();
      },
    };
  };
}
module.exports = { makeStore };
