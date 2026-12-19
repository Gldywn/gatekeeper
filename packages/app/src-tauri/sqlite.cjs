const { dirname, resolve } = require("node:path");

// Replace bindings' filesystem search with the one addon shipped beside the service.
module.exports = () => {
  const addon = { exports: {} };
  process.dlopen(addon, resolve(dirname(process.execPath), "../Frameworks/better_sqlite3.node"));
  return addon.exports;
};
