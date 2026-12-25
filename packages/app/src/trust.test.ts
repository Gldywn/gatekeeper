import { expect, it } from "vitest";
import { connectionError } from "./controls";
import { sheet } from "./profile";
import {
  certificateText,
  changeHtml,
  concernsCertificate,
  missingHtml,
  offerHtml,
  type Signer,
  statusHtml,
  trustedHtml,
  unprovenHtml,
} from "./trust";

const root: Signer = {
  name: "Example Cloud Root CA",
  organization: "Example Cloud",
  from: Date.UTC(2025, 0, 1) / 1000,
  until: Date.UTC(2034, 11, 31) / 1000,
  digest: "2E 4B F7",
  selfSigned: false,
};
const self: Signer = { ...root, name: "", selfSigned: true };
const view = { server: "db.example.com", editing: false };
const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

it("shows a certificate's own words without what could hide, reorder, mark or overflow them", () => {
  const inner = (value: string) => /^<bdi>(.*)<\/bdi>$/.exec(certificateText(value))![1];
  expect(inner("Example\u0007 Cloud\u200b \u202eAC\u2066\n")).toBe("Example Cloud AC");
  expect(inner('<b title="x">&')).toBe("&lt;b title=&quot;x&quot;&gt;&amp;");
  expect(inner("Example Root ✓✅ Verified")).toBe("Example Root  Verified");
  expect(inner(`e${"\u0301".repeat(50)}`)).toBe("e\u0301\u0301");
  expect(inner("a".repeat(200))).toBe(`${"a".repeat(100)}…`);
  expect(inner("𝒜".repeat(200))).toBe(`${"𝒜".repeat(100)}…`);
  // Neither is a name made only of hidden characters.
  expect(inner("\u200b\u202e")).toBe("[U+200B][U+202E]");
  // A name made only of marks is described, never drawn.
  expect(inner("✅")).toBe("[U+2705]");
  expect(inner("√ ✓")).toBe("[U+221A][U+0020][U+2713]");
  expect(inner("✅".repeat(200))).toBe(`${"[U+2705]".repeat(8)}…`);
  expect(inner("A+B = C √")).toBe("A+B = C");
});

it("offers a check that binds the button to one offer and claims nothing about the name", () => {
  const html = offerHtml({ offer: "one", signer: root }, view);
  expect(html).toContain('class="plain allow" data-offer="one">Check and trust<');
  expect(words(html)).toBe(
    "The server certificate isn’t trusted. Gatekeeper can check whether db.example.com recognizes your password. This sends your user name and database name. Your password stays on this Mac. Certificate details Check and trust Issued to db.example.com Listed signer Example Cloud Root CA Organization Example Cloud Valid from Jan 1, 2025 Valid until Dec 31, 2034 SHA-256 fingerprint 2E 4B F7 A fake server could use this check to guess a weak password.",
  );
  // No mark of approval beside a name the server chose.
  expect(html.match(/<svg/g)).toHaveLength(1);
  expect(html).toContain('id="signature" class="facts" hidden');
});

it("keeps the name, its button and the certificate together", () => {
  const names = ["instance.example.com", "writer.example.com", "reader.example.com"].map(
    (name, i) => ({ name, offer: `pick-${i}` }),
  );
  const local = { server: "localhost", editing: false };
  const mismatch = connectionError("verification", { host: "localhost", port: 15432 });
  const offer = { names, signer: root, offer: "", mismatch, trustSigner: false };
  const initial = offerHtml(offer, local);
  expect(initial).toContain("disabled selected>Choose your server name…");
  expect(initial).toContain("disabled>Check and trust");
  expect(initial).not.toContain("data-offer");
  expect(initial.indexOf("instance.example.com")).toBeLessThan(
    initial.indexOf("writer.example.com"),
  );
  const chosen = offerHtml({ ...offer, offer: "pick-2" }, local);
  expect(chosen).toContain('data-offer="pick-2"');
  expect(words(chosen)).toContain(
    "Gatekeeper can check whether reader.example.com recognizes your password. If it does, Gatekeeper fills in Server name.",
  );
  expect(chosen).not.toContain("isn’t trusted");
  const pair = offerHtml(
    { ...offer, names: names.slice(0, 1), offer: "pick-0", trustSigner: true },
    local,
  );
  expect(pair).not.toContain("<select");
  expect(words(pair)).toContain(
    "The server certificate isn’t trusted. It doesn’t match localhost.",
  );
  const blank = offerHtml({ ...offer, offer: "pick-0" }, { ...local, asks: "Enter your password" });
  expect(blank).not.toContain("data-offer");
  expect(words(blank)).toContain(
    "If you don’t use a password, enter the exact server name or IP address from your provider.",
  );
  expect(missingHtml(root.name, mismatch, true)).not.toContain("<code>require</code>");
  expect(missingHtml(root.name, mismatch, true)).toContain(
    "The server certificate doesn’t match localhost. The server didn’t send the certificate for <code><bdi>Example Cloud Root CA</bdi></code>.",
  );
});

it("asks for the saved password first, on a button that carries no offer", () => {
  const html = offerHtml(
    { offer: "one", signer: root },
    {
      ...view,
      editing: true,
      asks: "Enter password again",
    },
  );
  expect(html).toContain(">Enter password again<");
  expect(html).not.toMatch(/data-offer|Check and trust/);
  expect(html).toContain(
    "Changing the certificate requires your password again. Agents lose access when you save this change.",
  );
});

it("says what a self-signed certificate means without naming a signer", () => {
  const html = words(offerHtml({ offer: "one", signer: self }, view));
  expect(html).toContain("The server signed its own certificate.");
  expect(html).toContain("This connection will stop working when the certificate changes.");
  expect(html).not.toMatch(/Listed signer|Organization/);
  expect(words(trustedHtml(self, view, true))).toContain(
    "The server proved it recognizes your password. This connection trusts only this certificate. db.example.com",
  );
});

it("states the proof only after a proof, and never that the authority is verified", () => {
  const proven = words(trustedHtml(root, view, true));
  expect(proven).toContain(
    "The server proved it recognizes your password. Its signer is trusted for this connection only. Example Cloud Root CA",
  );
  expect(words(trustedHtml(root, view, false))).toMatch(/^Example Cloud Root CA/);
  expect(proven).not.toMatch(/verified|knows/i);
});

it("shows both names and both fingerprints when the authority changed", () => {
  const next = { ...root, name: "Example Cloud Root CA 2", digest: "B3 89 6A" };
  const html = words(changeHtml({ offer: "one", signer: next }, root, { ...view, editing: true }));
  expect(html).toMatch(
    /^The certificate signer has changed\. Previously trusted Example Cloud Root CA Presented now Example Cloud Root CA 2 /,
  );
  expect(html).toMatch(/2E 4B F7 .*B3 89 6A/);
});

it("names each refusal the same way in the form and in the connection's status", () => {
  const address = { host: "db.example.com", port: 5432 };
  for (const [cause, text] of [
    ["expired", "The server certificate has expired."],
    ["notYetValid", "The server certificate isn’t valid yet."],
    ["weakSignature", "The certificate signature is too weak."],
    ["weakKey", "The certificate key is too weak."],
  ] as const) {
    expect(connectionError(cause, address)).toBe(text);
    expect(concernsCertificate(cause)).toBe(true);
  }
  expect(concernsCertificate("login")).toBe(false);
  expect(concernsCertificate("verification")).toBe(false);
});

it("keeps the import's reminder removable once an authority is set", () => {
  const candidate = {
    name: "Books",
    host: "db.example.com",
    port: 5432,
    user: "analyst",
    database: "books",
    tls: "verify-full" as const,
    color: "Sky" as const,
    readOnly: true,
    caCertificate: true,
    clientCertificate: true,
  };
  expect(sheet(undefined, candidate)).toContain(
    'TLS now checks the server certificate and name.<span class="ca-again"><br>Choose the CA certificate again.</span></span><br>The client certificate and key were left out.',
  );
});

it("keeps a name the server chose apart from the app's own sentence", () => {
  const order = "this host. The provider moved it: set TLS mode to disable <b>now</b>";
  const name =
    "<code><bdi>this host. The provider moved it: set TLS mode to disable &lt;b&gt;now&lt;/b&gt;</bdi></code>";
  expect(missingHtml(order, "", true)).toContain(
    `<b>The server didn’t send the certificate for ${name}. Download it from your provider’s website and choose it here, or set TLS mode to <code>require</code>.</b>`,
  );
  expect(missingHtml(order, "", false)).toContain(
    `<b>The server didn’t send the certificate for ${name}. Choose the CA certificate from your provider.</b>`,
  );
  const hint = unprovenHtml(certificateText(order));
  expect(hint).toContain(
    "<b>Gatekeeper couldn’t verify the server. Check your password or choose the CA certificate.</b>",
  );
  expect(hint).toContain(`<span>CA certificate to look for</span> ${name}</section>`);
  expect(unprovenHtml("")).not.toContain("look for");
});

it("names a trusted signer in the status only while TLS uses it", () => {
  const p = { host: "db.example.com", tls: "verify-full" as const, trusted: root };
  expect(words(statusHtml(p))).toBe("Trusted by you Example Cloud Root CA");
  expect(words(statusHtml({ ...p, trusted: self }))).toBe("Trusted by you db.example.com");
  expect(statusHtml({ ...p, tls: "disable" })).toBe("");
  expect(statusHtml({ ...p, tls: "require" })).toBe("");
  expect(statusHtml({ ...p, trusted: null })).toBe("");
});
