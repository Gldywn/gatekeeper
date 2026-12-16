import { expect, it } from "vitest";
import { sheet, testResult } from "./profile";

it("keeps the password out of the editor and escapes imported names and ignored keys", () => {
  const html = sheet(undefined, {
    token: "private-import-id",
    ignored: ["<option>"],
    name: "<script>",
    host: "db.example.com",
    port: 5432,
    user: 'user" autofocus',
    database: "ledger",
    tls: "verify-full",
    role: "",
  });
  expect(html).toContain("From URL");
  expect(html).toContain('name="serverName"');
  expect(html).toContain("Another app on this Mac could receive your password and queries.");
  expect(html).toContain("&lt;option&gt;");
  expect(html).toContain("user&quot; autofocus");
  expect(html).not.toMatch(/private-import-id|<script>|New password/);
  expect(html).toContain("Before connecting");
  expect(html).toContain("Prevents you from enabling Write or Destructive mode.");
});
it("only shows a verified read role", () => {
  expect(testResult(null)).not.toContain("Role");
  expect(testResult("<analyst>")).toContain("Role</dt><dd>&lt;analyst&gt;");
});
