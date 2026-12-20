import { createHash, randomBytes, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";

type Channel = "https" | "relay";

function digest(secret: string) {
  return createHash("sha256").update(secret).digest();
}

// One service owns the registry. The manager gets the secret only at issuance.
export class AccessRegistry {
  private readonly changes = new Set<(id: string, revoked: boolean) => void>();

  constructor(
    private readonly db: Database.Database,
    private readonly revokeTransaction: (remove: () => void) => void = (remove) => remove(),
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS registrations (
      id TEXT PRIMARY KEY, channel TEXT NOT NULL, digest BLOB NOT NULL UNIQUE
    )`);
  }

  register(channel: Channel) {
    const registrationId = randomUUID();
    const secret = randomBytes(32).toString("base64url");
    this.db
      .prepare("INSERT INTO registrations (id, channel, digest) VALUES (?, ?, ?)")
      .run(registrationId, channel, digest(secret));
    return { registrationId, secret };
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
        .prepare("UPDATE registrations SET digest = ? WHERE id = ?")
        .run(digest(secret), registrationId).changes
    )
      return;
    for (const change of this.changes) change(registrationId, false);
    return secret;
  }

  revoke(registrationId: string) {
    this.revokeTransaction(() =>
      this.db.prepare("DELETE FROM registrations WHERE id = ?").run(registrationId),
    );
    for (const change of this.changes) change(registrationId, true);
  }

  authenticate(channel: Channel, secret: string | undefined) {
    if (!secret || !/^[\w-]{43}$/.test(secret)) return;
    return this.db
      .prepare("SELECT id FROM registrations WHERE channel = ? AND digest = ?")
      .pluck()
      .get(channel, digest(secret)) as string | undefined;
  }

  onChange(change: (id: string, revoked: boolean) => void) {
    this.changes.add(change);
    return () => this.changes.delete(change);
  }
}
