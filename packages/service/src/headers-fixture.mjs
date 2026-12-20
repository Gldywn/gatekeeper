import { readFileSync } from "node:fs";

// Test stand-in for headersHelper and http_headers_helper. Only the fixture
// launcher can supply a proof. A registration ID cannot retrieve one.
const secret = readFileSync(0, "utf8");
if (process.argv.length !== 2 || !/^[\w-]{43}$/.test(secret)) process.exit(1);
process.stdout.write(JSON.stringify({ Authorization: `Bearer ${secret}` }));
