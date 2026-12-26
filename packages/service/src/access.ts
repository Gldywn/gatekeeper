import { createHash, randomBytes, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

function digest(secret: string) {
  return createHash("sha256").update(secret).digest();
}

// One service owns the registry, in the store's `registrations` table. The manager gets the
// secret only at issuance.
export class AccessRegistry {
  private readonly changes = new Set<(id: string) => void>();

  constructor(
    private readonly db: Database.Database,
    private readonly revokeTransaction: (remove: () => void) => void = (remove) => remove(),
  ) {}

  register() {
    const registrationId = randomUUID();
    const secret = randomBytes(32).toString("base64url");
    this.db
      .prepare("INSERT INTO registrations (id, channel, digest) VALUES (?, 'relay', ?)")
      .run(registrationId, digest(secret));
    return { registrationId, secret };
  }

  registerAsk() {
    const registrationId = randomUUID();
    // The existing unique, non-null column can hold the public ID. Its 36 bytes
    // cannot equal a relay digest, and no credential is issued.
    this.db
      .prepare("INSERT INTO registrations (id, channel, digest) VALUES (?, 'ask', ?)")
      .run(registrationId, Buffer.from(registrationId));
    return { registrationId };
  }

  list() {
    return this.db
      .prepare("SELECT id AS registrationId, channel FROM registrations ORDER BY rowid")
      .all();
  }

  renew(registrationId: string) {
    const secret = randomBytes(32).toString("base64url");
    if (
      !this.db
        .prepare("UPDATE registrations SET digest = ? WHERE id = ? AND channel = 'relay'")
        .run(digest(secret), registrationId).changes
    )
      return;
    for (const change of this.changes) change(registrationId);
    return secret;
  }

  revoke(registrationId: string) {
    this.revokeTransaction(() =>
      this.db.prepare("DELETE FROM registrations WHERE id = ?").run(registrationId),
    );
    for (const change of this.changes) change(registrationId);
  }

  authenticate(secret: string | undefined) {
    if (!secret || !/^[\w-]{43}$/.test(secret)) return;
    return this.db
      .prepare("SELECT id FROM registrations WHERE channel = 'relay' AND digest = ?")
      .pluck()
      .get(digest(secret)) as string | undefined;
  }

  onChange(change: (id: string) => void) {
    this.changes.add(change);
    return () => this.changes.delete(change);
  }
}
