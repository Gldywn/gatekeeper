import { version } from "../../../package.json";
import { type Change, key } from "../../service/src/marks";
import { dayKey } from "../../ui/src/html";
import type { Color } from "../src/appearance";
import type { ConnectionFailure } from "../src/controls";
import type { Entry } from "../src/history";
import type { Model } from "../src/models";
import { type Profile, savedName } from "../src/profile";
import type { Review } from "../src/review";
import { concernsCertificate, type Signer } from "../src/trust";
import { conversations } from "./conversations";
import {
  agents,
  catalog,
  feedbackDrafts,
  history,
  importList,
  MIN,
  profiles,
  proposals,
  result,
  reviews,
  SQL,
  scenario,
  schemaCatalog,
  signers,
  TABLES,
  tableMarks,
  tagBank,
  voidDuplicates,
} from "./fixtures";

// The window reaches its host only through the shell command and the desktop and controls
// events (src/main.ts). This stands in for the native host and its service with fixtures, so
// nothing here starts a service, opens a socket or reads the Keychain.

type Body = { action: string; [key: string]: unknown };
type Handler = (event: { payload: string }) => void;

let editorSession: unknown;
const savedMarks = new Map(
  (tableMarks as Change[]).map((mark) => [key(mark, mark.property), mark]),
);
let offered: { id: string; signer: Signer } | undefined;
const names = new Map<string, string>();
let proven: { id: string; signer: Signer } | undefined;
const installation = crypto.randomUUID().replaceAll("-", "");
let directory: Profile[] = profiles();
let tags = tagBank();
let roster = scenario.stage === "register" ? [] : agents(directory);
let pending = reviews(directory);
if (scenario.arrive) {
  // The host takes them four at a time and tells the window after each turn.
  const all = pending;
  pending = [];
  for (let n = 4; n < all.length + 4; n += 4)
    later(() => {
      // Keep what the conversation itself has asked meanwhile.
      pending = [...pending.filter((r) => !all.includes(r)), ...all.slice(0, n)];
    }, scenario.arrive + n);
}
let followUp: Review | undefined;
const automatic = new Set(scenario.auto && directory[0] ? [directory[0].profileId] : []);
const opening = scenario.health === "opening";
const rejected = scenario.health === "rejected";
let denied = scenario.stage === "denied";
const failedAttempt = crypto.randomUUID();
const connectionMode = (
  { profileId, destinationRevision, readOnly, activation }: Profile,
  i: number,
) => ({
  activation,
  profileId,
  destinationRevision,
  mode: i || readOnly || scenario.lock || rejected || opening ? "read" : scenario.mode,
  generation: "g",
  offer: 1,
  checking: scenario.health === "start" || opening,
  paused: scenario.health === "paused" || scenario.health === "agent",
  intent: crypto.randomUUID(),
  opening: opening ? crypto.randomUUID() : undefined,
  rejected,
  cause: scenario.cause,
  connected: !["off", "lost", "start", "opening", "paused"].includes(scenario.health ?? ""),
  failures: Number(scenario.health) || 0,
  age: rejected ? undefined : scenario.health === "due" ? 15 : 4,
  databaseReadOnly: rejected ? undefined : scenario.lock === "database",
  retry: scenario.health === "lost" ? 3 : undefined,
});
const modes = directory.map(connectionMode);
const models = catalog();
const kev = models.available.find((m) => m.location === "local")!;
if (scenario.judging) {
  const model = models.available.find((m) => m.id === models.selected?.model)!;
  for (const row of pending
    .filter((r) => r.verdict === "read" && !r.startedAt)
    .slice(0, scenario.judging)) {
    const source = { model: model.id, name: model.name };
    row.judging = { ...source, automatic: automatic.has(row.profileId) && !scenario.manual };
    later(() => {
      if (!row.judging || row.startedAt || !pending.includes(row)) return;
      const delegated = row.judging.automatic;
      row.judging = undefined;
      if (scenario.finding === "withdrawn") return;
      if (scenario.finding === "stopped") {
        pending = [];
        return;
      }
      if (scenario.finding === "cancelled")
        return settle({ reference: row.reference, action: "review", decision: "cancel" });
      row.decision = {
        ...source,
        concerns:
          scenario.finding === "clear" ? [] : scenario.finding === "error" ? null : ["identity"],
      };
      if (delegated && row.decision.concerns?.length === 0) {
        row.automatic = true;
        settle({ action: "review", reference: row.reference, decision: "approve" });
      }
    }, scenario.wait);
  }
}
const suggestions = proposals(directory);
// What the native host answers only after a login, a network call or a process that leaves.
const slow = new Set([
  "testModel",
  "removeModel",
  "cancelDownload",
  "checkUpdate",
  "serviceAction",
]);
let offer = false;
let cancelled: unknown;
const logsIn = new Set(["get", "count", "correct"]);
// The host allows another start after a while.
if (scenario.kev === "stalled") setTimeout(() => (kev.failed = false), 30_000);
let drafts = feedbackDrafts();
let openFailed = false;
let writing: { token: unknown; stop: () => void } | undefined;
const decided = new Map<string, Entry[]>(
  directory.map((p, i) => [p.profileId, i === 0 ? history(directory) : []]),
);
const destinations = new Map<
  string,
  Pick<Profile, "destinationRevision" | "settings"> & { history: Entry[] }
>();
function activate(profile: Profile, name: string, connected = true) {
  const id = profile.profileId;
  const key = (database: string) => JSON.stringify([id, database]);
  destinations.set(key(profile.database), {
    destinationRevision: profile.destinationRevision,
    settings: profile.settings,
    history: decided.get(id) ?? [],
  });
  const saved = destinations.get(key(name));
  const next = {
    ...profile,
    database: name,
    activation: crypto.randomUUID(),
    editId: crypto.randomUUID(),
    destinationRevision: saved?.destinationRevision ?? crypto.randomUUID(),
    settings: saved?.settings ?? { schemaAccess: false, recentlyResolved: 20, autoStopMinutes: 5 },
  };
  for (const agent of roster) {
    const allowed = agent.allowed.find((g) => g.profileId === id);
    agent.inactive ??= [];
    const inactive = agent.inactive;
    if (allowed) inactive.push({ ...allowed, database: profile.database });
    agent.allowed = agent.allowed.filter((g) => g.profileId !== id);
    const restored = inactive.find(
      (g) => g.profileId === id && g.destinationRevision === next.destinationRevision,
    );
    if (restored) {
      agent.allowed.push({
        profileId: id,
        generation: restored.generation,
        destinationRevision: restored.destinationRevision,
      });
      agent.inactive = inactive.filter((g) => g !== restored);
    }
  }
  directory = directory.map((p) => (p === profile ? next : p));
  for (const row of pending) if (row.profileId === id) chat.settle(row.id, false);
  pending = pending.filter((r) => r.profileId !== id);
  decided.set(id, saved?.history ?? []);
  automatic.delete(id);
  Object.assign(modes.find((m) => m.profileId === id)!, {
    connected,
    activation: next.activation,
    destinationRevision: next.destinationRevision,
    mode: "read",
    generation: crypto.randomUUID(),
    age: 0,
    failures: 0,
  });
}
const stopNotes = new Map<string, string>();
const listeners = new Map<string, Handler[]>();
export const chat = conversations(
  () => directory,
  () => pending,
  decided,
  later,
  () => {
    modes[0].connected = false;
    modes[0].paused = true;
  },
);
// What the native host says after a change nobody in the window asked for.
export function later(change: () => void, wait?: number, event = "changed") {
  setTimeout(() => {
    change();
    for (const handler of listeners.get(event) ?? []) handler({ payload: "" });
  }, wait);
}
const PAGE = 20;
let sound = scenario.sound !== "off";
let askFirst = scenario.first === "ask";
let lastConnection = directory[scenario.lastConnection - 1]?.profileId ?? null;
let tabOrder: unknown;
let usage: boolean | undefined = scenario.usage === "on" ? true : undefined;

function page(id: string, before?: { decidedAt: number; id: string }) {
  const all = decided.get(id) ?? [];
  const start = before ? all.findIndex((e) => e.id === before.id) + 1 : 0;
  return { page: all.slice(start, start + PAGE), more: start + PAGE < all.length };
}

const withoutAutoStop = new Set<string>();
function settle(body: Body) {
  const { reference, decision } = body;
  const reason = body.reason as string | undefined;
  const row = pending.find((r) => r.reference === reference);
  if (!row) throw Error("unknown review");
  if (decision === "takeOver") {
    if (row.startedAt || row.verdict !== "read") return false;
    if (row.judging) row.judging = { ...row.judging, automatic: false };
    return true;
  }
  const marks = [
    ...new Set(row.permissions?.hits.map((hit) => hit.property).filter((p) => p !== "always_ask")),
  ];
  const check =
    (body.flags as { checked?: boolean })?.checked || row.automatic ? row.decision : null;
  const record = (state: Entry["state"]) => {
    pending = pending.filter((r) => r !== row);
    const saved = state === "approved" ? (chat.result(row.id) ?? result(row.sql)) : null;
    const rows = saved && "rows" in saved ? saved : null;
    const shared = chat.settle(row.id, state === "approved");
    if (rows && row.sql === SQL.check) followUp = voidDuplicates(row);
    decided.get(row.profileId)?.unshift({
      id: row.id,
      createdAt: row.createdAt,
      decidedAt: Date.now(),
      sessionId: row.sessionId,
      harness: row.session?.harness ?? null,
      project: row.session?.project ?? null,
      sessionLabel: row.session?.sessionLabel ?? null,
      sql: row.sql,
      intent: row.intent ?? null,
      state,
      approval: row.startedAt
        ? {
            source: row.automatic ? "automatic" : "human",
            ...(withoutAutoStop.delete(row.reference) && { withoutAutoStop: true }),
          }
        : undefined,
      reason: reason ?? null,
      error: state === "failed" ? "Stop requested" : null,
      rowCount: rows?.rowCount ?? null,
      affectedRows: rows?.affectedRows ?? null,
      verdict: row.verdict,
      sensitivity:
        (marks.length || check) && state !== "cancelled"
          ? {
              marks,
              ...(check && {
                check: {
                  model: check.model,
                  name: check.name,
                  policy: models.policy,
                  concerns: check.concerns,
                  ...(check.reason === "size" && { reason: "size" as const }),
                },
              }),
            }
          : undefined,
      kept: !!rows || state === "failed",
      declinedBy: state === "rejected" ? "human" : undefined,
      reasonTyped: reason ? true : undefined,
      ...(shared === false && state !== "rejected" && { shared: false as const }),
      sentCount: rows?.rows.length ?? null,
      truncated: false,
    });
  };
  if (decision === "cancel") return record("cancelled");
  if (decision === "reject") return record("rejected");
  if (decision === "stop" && row.startedAt) {
    const elapsed = Date.now() - row.startedAt;
    const seconds = Math.round(elapsed / 1000);
    const duration = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    const limit = row.limitMs && elapsed >= row.limitMs;
    const who = limit
      ? `auto-stop at the ${row.limitMs! / MIN} min limit set on this connection`
      : `the operator after ${duration}`;
    const cause = limit ? "statement timeout" : "user request";
    stopNotes.set(
      row.id,
      `Stop requested by ${who}. The query then ended with: 57014  canceling statement due to ${cause}`,
    );
    return record("failed");
  }
  row.startedAt = Date.now();
  chat.dispatch(row.id);
  row.judging = undefined;
  row.limitMs =
    (directory.find((p) => p.profileId === row.profileId)?.settings.autoStopMinutes ?? 0) * MIN;
  if (row.limitMs && body.withoutAutoStop === true && !row.automatic) {
    row.limitMs = 0;
    withoutAutoStop.add(row.reference);
  }
  later(() => {
    const answer = chat.result(row.id);
    if (pending.includes(row)) record(answer && "note" in answer ? "failed" : "approved");
  }, scenario.delay);
}

function authority(body: Body, current?: Profile) {
  if (body.trusted && proven) {
    const { name } = proven.signer;
    return { caName: name || (body.fields as Profile).host, trusted: proven.signer };
  }
  if (body.ca) return { caName: (body.ca as { name: string }).name, trusted: null };
  if (body.forgetCa || !current) return { caName: null, trusted: null };
  return { caName: current.caName, trusted: current.trusted };
}

function shell(body: Body): unknown {
  const request = body.action === "ask" ? (body.input as Body) : body;
  if (
    request.action === "history" ||
    request.action === "rows" ||
    (body.action === "ask" && request.action === "list")
  ) {
    const p = directory.find((profile) => profile.profileId === (request.profileId ?? request.id));
    if (!p || p.activation !== request.activation) throw Error("Database changed");
  }
  if (
    ["test", "trust", "save"].includes(body.action) &&
    !body.confirmed &&
    typeof body.password === "string" &&
    body.password &&
    [...body.password].length < 8
  )
    return { weak: true };
  if (
    scenario.invalid &&
    (scenario.invalid !== "ca" || body.ca) &&
    ["test", "save", "useUrl"].includes(body.action)
  )
    return { invalid: scenario.invalid };
  switch (body.action) {
    case "version":
      return scenario.local
        ? { version: "0.1.0", commit: "0123456789abcdef0123456789abcdef01234567" }
        : { version, commit: null };
    case "systemVersion":
      return "15.6";
    case "feedback": {
      const { action, id, ...fields } = body.input as Body;
      if (action === "list") return { page: drafts, more: false };
      const row = drafts.find((d) => d.id === id);
      if (!row) throw Error("unknown draft");
      if (scenario.feedback === `${action}-error`) throw Error("draft unavailable");
      if (action === "get") return { ...row };
      if (action === "save") Object.assign(row, fields);
      if (action === "discard") drafts = drafts.filter((d) => d !== row);
      return {};
    }
    case "openIssue":
      if (scenario.feedback === "error" && !openFailed) {
        openFailed = true;
        throw Error("open failed");
      }
      drafts = drafts.filter((d) => d.id !== body.id);
      return true;
    case "ask":
      return structuredClone(chat.handle(body.input as Parameters<typeof chat.handle>[0]));
    case "tags":
      return tags;
    case "saveTag":
    case "deleteTag": {
      const id = (body.id as string | undefined) ?? crypto.randomUUID();
      const tag =
        body.action === "saveTag"
          ? {
              id,
              name: savedName(String(body.name)),
              color: body.color as Color,
            }
          : null;
      tags = tags.filter((t) => t.id !== id);
      if (tag) tags.push(tag);
      directory = directory.map((p) => (p.tag?.id === id ? { ...p, tag } : p));
      return { id, tags, profiles: directory, profileId: null };
    }
    case "profiles":
      return structuredClone(directory);
    case "databases":
    case "switchDatabase": {
      const current = directory.find(
        (p) => p.profileId === body.profileId && p.editId === body.editId,
      );
      if (!current || scenario.switchFailure === "list") return null;
      const databases = [
        current.defaultDatabase ?? current.database,
        "analytics",
        "warehouse",
        "archive",
        "billing_archive",
        "reporting",
        "sales",
        "finance_europe_monthly_statements_and_open_invoices",
        "projects",
        "metrics",
      ].slice(0, scenario.databases);
      if (body.action === "databases") return { databases };
      const database = String(body.database);
      if (!databases.includes(database) || scenario.switchFailure === "switch") return null;
      if (pending.some((r) => r.profileId === current.profileId && r.startedAt))
        return { busy: true };
      activate(current, database);
      return { ok: true };
    }
    case "orderConnections": {
      const ids = body.profileIds as string[];
      if (scenario.settings === "error" || ids.length !== directory.length)
        throw Error("Cannot save order");
      directory = directory.map((p) => {
        const railPosition = ids.indexOf(p.profileId);
        if (railPosition < 0) throw Error("Unknown profile");
        return { ...p, railPosition };
      });
      return null;
    }
    case "importOffer":
      return !!scenario.imports;
    case "importList":
      return importList(scenario.imports ?? "empty");
    case "withdraw":
      for (const agent of roster) {
        agent.allowed = agent.allowed.filter((g) => g.generation !== body.id);
        agent.inactive = agent.inactive?.filter((g) => g.generation !== body.id);
      }
      return shell({ action: "accesses" });
    case "revoke":
      roster = roster.filter((agent) => agent.id !== body.id);
      return shell({ action: "accesses" });
    case "accesses": {
      for (const row of pending) {
        if (row.startedAt && row.limitMs && Date.now() - row.startedAt >= row.limitMs)
          settle({ action: "review", reference: row.reference, decision: "stop" });
      }
      if (scenario.invoices) {
        const now = Date.now();
        for (const row of pending) {
          if (row.startedAt || row.expiresAt - now >= MIN) continue;
          row.expiresAt = now + 5 * MIN;
          // A new reference makes the open card use the renewed deadline too.
          row.reference += "+";
        }
      }
      const snapshot = {
        drafts: drafts.length,
        agents: chat.presence(roster),
        lost: [],
        routes:
          scenario.health === "failed"
            ? [
                {
                  id: directory[0].profileId,
                  revision: directory[0].destinationRevision,
                  attempt: failedAttempt,
                  phase: { state: "connection", number: 1, total: 1, cause: scenario.cause },
                  hasOutput: scenario.output,
                },
              ]
            : modes
                .filter((m) => m.opening)
                .map((m) => ({
                  id: m.profileId,
                  revision: m.destinationRevision,
                  attempt: m.opening,
                  phase: { state: "running", number: 2, total: 2 },
                  hasOutput: scenario.output,
                })),
        reviews: pending.map((row) => ({
          ...row,
          mode: modes.find((m) => m.profileId === row.profileId)?.mode,
        })),
        modes: modes.map((m) => {
          const profile = directory.find((p) => p.profileId === m.profileId)!;
          const needs = m.rejected
            ? "edit"
            : m.retry !== undefined
              ? "retry"
              : m.checking
                ? "opening"
                : m.paused || scenario.health === "failed"
                  ? "connect"
                  : null;
          return {
            ...m,
            window: {
              editId: profile.editId,
              activation: profile.activation,
              attempt: null,
              intent: m.intent,
              needs,
              cause: m.retry !== undefined ? m.cause : undefined,
            },
          };
        }),
        ready: modes.filter((m) => m.connected).map((m) => m.profileId),
        automatic: [...automatic],
      };
      // Let the window show the read's rows before the agent asks for the write.
      if (followUp) {
        pending.push(followUp);
        followUp = undefined;
      }
      return snapshot;
    }
    case "service":
      return {
        state: scenario.service,
        usage: !!usage,
        sound: { enabled: sound, blocked: scenario.soundBlocked },
        askFirst,
        lastConnection,
        tabOrder,
      };
    case "setLastConnection":
      if (!directory.some((p) => p.profileId === body.profileId)) throw Error("Unknown profile");
      lastConnection = String(body.profileId);
      return null;
    case "setTabOrder":
      if (scenario.first === "error") throw Error();
      tabOrder = body.order;
      return true;
    case "setFirstTab":
      if (scenario.first === "error") throw Error();
      askFirst = body.ask === true;
      return askFirst;
    case "setAlertSound":
      if (scenario.sound === "error") throw Error();
      sound = body.enabled === true;
      return sound;
    case "offerUsage":
      return !scenario.invoices && usage === undefined;
    case "usageShown":
      usage ??= false;
      return true;
    case "setUsage":
      if (scenario.usage === "error") throw Error();
      usage = body.enabled === true;
      return usage;
    case "usageCommand":
      return true;
    case "serviceAction": {
      const row = pending.find((r) => r.startedAt);
      const profile = directory.find((p) => p.profileId === row?.profileId);
      if (profile) return { running: profile.name, tag: profile.tag, readOnly: profile.readOnly };
      if (body.operation !== "permission")
        scenario.service = body.operation === "disable" ? "stopped" : "running";
      return { state: scenario.service };
    }
    case "history":
      if (Array.isArray(body.labelsFor)) {
        const ids = new Set(body.labelsFor);
        return (decided.get(String(body.id)) ?? [])
          .filter((entry) => ids.has(entry.id))
          .map(({ sessionId, sessionLabel }) => ({ sessionId, label: sessionLabel }));
      }
      return page(String(body.id), body.before as { decidedAt: number; id: string } | undefined);
    case "auditDays": {
      if (scenario.audit === "unavailable") throw Error("unavailable");
      const groups = new Map<string, Entry[]>();
      for (const entry of decided.get(String(body.profileId)) ?? []) {
        const key = dayKey(entry.decidedAt!);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(entry);
      }
      return [...groups.values()].map((group) => ({
        ts: group[0].decidedAt,
        queries: group.length,
        sessions: new Set(group.map((e) => e.sessionId)).size,
      }));
    }
    case "auditCount": {
      const ranges = body.ranges as [number, number][];
      const rows = (decided.get(String(body.profileId)) ?? []).filter((e) =>
        ranges.some(([a, b]) => e.decidedAt! >= a && e.decidedAt! < b),
      );
      return { queries: rows.length, sessions: new Set(rows.map((e) => e.sessionId)).size };
    }
    case "exportAudit":
      if (scenario.audit === "error") throw Error("save failed");
      if (scenario.audit === "writing")
        return new Promise((resolve) => {
          writing = { token: body.token, stop: () => resolve(false) };
        });
      return scenario.audit !== "cancel";
    case "cancelAudit":
      if (!writing || writing.token !== body.token) throw Error("unknown export");
      writing.stop();
      writing = undefined;
      return null;
    case "rows": {
      const entry = decided.get(String(body.id))?.find((e) => e.id === body.requestId);
      if (!entry?.kept) throw Error("no rows");
      if (stopNotes.has(entry.id)) return { note: stopNotes.get(entry.id) };
      const saved = chat.result(entry.id);
      if (saved) return saved;
      if (scenario.changes === "user" && entry.state === "failed")
        return { note: "The database user “nova” didn’t match “lino”." };
      if (entry.state === "failed")
        return {
          note: '23514  new row for relation "items" violates check constraint "minimum_price"\nFailing row contains (184, 9.00).',
        };
      return result(entry.sql);
    }
    case "autoMode":
      if (body.enabled) automatic.add(String(body.profileId));
      else automatic.delete(String(body.profileId));
      // A new activation covers later reads only.
      for (const r of pending)
        if (r.judging && r.profileId === body.profileId) r.judging.automatic = false;
      return !!body.enabled;
    case "dismissSchema":
    case "mode":
    case "connect":
    case "disconnect": {
      const m = modes.find((m) => m.profileId === body.profileId)!;
      if (body.action === "dismissSchema") {
        m.offer = 0;
        return;
      }
      if (body.action === "mode") m.mode = body.mode as typeof m.mode;
      else {
        m.connected = body.action === "connect";
        m.paused = !m.connected;
        if (!m.connected) m.intent = crypto.randomUUID();
        if (m.connected && denied) {
          m.connected = false;
          m.rejected = true;
          m.cause = "login";
        }
        const profile = directory.find((p) => p.profileId === m.profileId);
        if (
          !m.connected &&
          profile?.defaultDatabase &&
          profile.defaultDatabase !== profile.database
        ) {
          const name = profile.defaultDatabase;
          if (scenario.wait) later(() => activate(profile, name, false), scenario.wait);
          else activate(profile, name, false);
        }
        m.mode = "read";
        m.retry = undefined;
        m.checking = false;
      }
      m.generation += "+";
      for (const row of pending)
        if (row.profileId === m.profileId && !row.startedAt && row.verdict !== "read")
          row.reference += "+";
      return;
    }
    case "review":
      if (body.decision === "confirm") return "confirmation";
      if (body.decision === "dismiss") return;
      return settle(body) ?? true;
    case "settings": {
      const profile = directory.find((p) => p.editId === body.editId);
      const settings = body.settings as Profile["settings"];
      if (
        !profile ||
        scenario.settings === "error" ||
        (scenario.settings === "disable-error" && !settings.schemaAccess)
      )
        throw Error("stale edit");
      const mode = modes.find((m) => m.profileId === profile.profileId);
      if (settings.setupStep === 1 && settings.schemaAccess) settings.setupStep = 2;
      if (mode && settings.schemaAccess) mode.offer = 0;
      directory = directory.map((p) =>
        p === profile ? { ...p, settings, editId: crypto.randomUUID() } : p,
      );
      return { profiles: directory, profileId: profile.profileId };
    }
    case "setup":
      if (scenario.stage === "register" && !roster.length)
        later(() => (roster = agents(directory)), scenario.wait);
      return {
        relay: "/Applications/Gatekeeper.app/Contents/MacOS/gatekeeper-relay",
        reference: `${body.client}-${installation}-${crypto.randomUUID().replaceAll("-", "")}`,
      };
    case "models":
      return structuredClone({ ...models, automatic: [...automatic] });
    case "checkModel":
      kev.checking = true;
      setTimeout(() => (kev.checking = false), 3000);
      return structuredClone(models);
    case "saveModel": {
      const model = String(body.model);
      const saved = [...(models.selected ? [models.selected] : []), ...(models.saved ?? [])];
      const next = {
        model,
        revision: crypto.randomUUID(),
        inUse: !!body.activate,
        hasKey:
          body.key === undefined ? !!saved.find((m) => m.model === model)?.hasKey : !!body.key,
        thresholds: body.thresholds as Model["defaults"],
        needsUpdate: false,
      };
      if (next.inUse || (models.selected?.inUse && models.selected.model === model)) {
        automatic.clear();
        for (const row of pending) {
          row.judging = undefined;
          row.decision = null;
        }
      }
      models.saved = saved
        .filter((m) => m.model !== model && (!m.inUse || next.inUse))
        .map((m) => ({ ...m, inUse: false }));
      if (next.inUse) models.selected = next;
      else {
        if (models.selected?.model === model) models.selected = undefined;
        if (next.hasKey) models.saved.push(next);
      }
      return structuredClone(models);
    }
    case "openModelKeys":
      return true;
    case "testModel":
      return { token: "test" };
    case "modelStatus":
      if (scenario.view === "model" && scenario.cause)
        return { connected: false, reason: scenario.cause };
      return { connected: true };
    case "cancelDownload":
    case "removeModel":
      Object.assign(kev, { state: "download", received: undefined, failed: false });
      return structuredClone(models);
    case "permissions": {
      const input = body.input as {
        kind: string;
        profileId: string;
        agent: string;
        changes: Change[];
        targets?: Change[];
      };
      if (
        ["get", "count", "schema", "suggest", "save", "accept"].includes(input.kind) &&
        modes.find((m) => m.profileId === input.profileId)?.paused
      )
        throw Error("disconnected");
      if (input.kind === "get" && scenario.stage === "catalog-error")
        throw Error("catalog read failed");
      if (input.kind === "accept" || input.kind === "reject") {
        suggestions.splice(0, 1);
        return {};
      }
      if (input.kind === "schema") {
        if (
          scenario.play === "loading" ||
          (scenario.play?.startsWith("reload-") && document.querySelector(".map-world"))
        )
          return new Promise(() => {});
        return schemaCatalog();
      }
      if (input.kind === "suggest") return chat.suggestions(input.profileId, input.agent);
      if (input.kind === "correct" && scenario.stage === "refuse") throw Error("refused");
      if (input.kind === "save" || input.kind === "correct") {
        for (const c of input.changes) savedMarks.set(key(c, c.property), c);
      }
      if (input.kind === "save" || input.kind === "rules" || input.kind === "correct")
        return { revision: "r", marks: [...savedMarks.values()], hasMemory: false };
      if (input.kind === "get")
        return {
          revision: scenario.stage === "stale" ? "new" : null,
          marks: [...savedMarks.values()],
          hasMemory: scenario.stage === "memory",
          tables:
            scenario.stage === "dropped" && input.targets
              ? TABLES.map((t) => ({ ...t, columns: [] }))
              : TABLES,
        };
      if (input.kind === "count") return TABLES.length;
      if (input.kind === "pending") return suggestions;
      throw Error(`no fixture for permissions ${input.kind}`);
    }
    case "updateOffer": {
      const available = offer;
      offer = false;
      return available;
    }
    case "updateState":
      return { misplaced: false };
    case "cancelUpdate":
      cancelled = body.id;
      offer = false;
      return true;
    case "checkUpdate":
      if (body.id === cancelled) throw Error("cancelled");
      offer = scenario.update === "available";
      return scenario.update;
    case "export":
      return (body.format === "csv" || body.format === "json") && typeof body.data === "string";
    case "copy":
      if (scenario.feedback === "copy-error") throw Error("copy failed");
      return true;
    case "cancelOpening": {
      const mode = modes.find((m) => m.opening && m.opening === body.attempt);
      if (mode) {
        mode.opening = undefined;
        mode.checking = false;
      }
      return true;
    }
    case "editor":
      editorSession = body.session;
      if (body.session) {
        const payload = JSON.stringify({
          ...body,
          editId: body.editId ?? null,
          choices: Array.from({ length: scenario.commands }, () => false),
          valid: true,
          menu: -1,
        });
        for (const handler of listeners.get("controls") ?? []) handler({ payload });
      }
      return true;
    case "useUrl":
      return {
        name: "books",
        host: "db.example.com",
        port: 5432,
        database: "books",
        user: "analyst",
        tls: scenario.url ?? "verify-full",
        token: crypto.randomUUID(),
        ignored: scenario.ignored,
      };
    case "discard":
      return true;
    case "test": {
      const { host, tls, serverName } = body.fields as Profile;
      if (
        tls === "require" &&
        (serverName || body.ca || body.trusted || body.proposed || body.offer)
      )
        throw Error("Unexpected verification settings");
      const cause = (scenario.cause ?? undefined) as ConnectionFailure["cause"];
      const trust = tls === "verify-full" ? scenario.trust : null;
      offered = undefined;
      names.clear();
      if (trust?.startsWith("name") && !serverName) {
        const refused = { connected: false, cause: "verification", local: true };
        if (trust === "name-missing" && !body.ca)
          return {
            ...refused,
            cause: "untrusted",
            certificate: { missing: signers.root.name, mismatch: true },
          };
        if (trust === "name-wild")
          return { ...refused, certificate: { manual: ["*.example.com"], issuer: null } };
        if (trust === "name-ip")
          return { ...refused, certificate: { manual: ["192.0.2.18"], issuer: null } };
        const listed =
          trust === "names" || trust === "names-selected"
            ? ["instance-02", "cluster", "cluster-ro"].map(
                (part) => `books-production-europe.${part}-ab1234567890.central.example.com`,
              )
            : ["db.example.com"];
        const choices = listed.map((name) => {
          const offer = crypto.randomUUID();
          names.set(offer, name);
          return { name, offer };
        });
        const trustSigner = trust === "name-pair" || trust === "name-pair-failed";
        const signer = trustSigner ? signers.root : { ...signers.root, name: "Example Issuing CA" };
        return { ...refused, certificate: { names: choices, signer, trustSigner } };
      }
      const settled = body.ca || body.trusted || (trust === "change" && scenario.view !== "test");
      if (trust && !settled) {
        const refused = { connected: false, cause: "untrusted", local: false };
        if (trust === "missing") return { ...refused, certificate: { missing: signers.root.name } };
        const signer =
          trust === "self"
            ? signers.self
            : trust === "long"
              ? signers.long
              : trust === "change"
                ? signers.next
                : signers.root;
        offered = { id: crypto.randomUUID(), signer };
        return { ...refused, certificate: { offer: offered.id, signer } };
      }
      const verification = cause === "verification" || concernsCertificate(cause);
      return cause &&
        (!verification || tls === "verify-full") &&
        !(cause === "noTls" && tls === "disable")
        ? { connected: false, cause, local: host === "localhost" }
        : { connected: true, testId: crypto.randomUUID(), changeUser: scenario.changeUser };
    }
    case "trust": {
      const proposed = names.get(String(body.offer));
      if (proposed && proposed === body.proposed) {
        names.clear();
        const pair = scenario.trust?.startsWith("name-pair");
        if (scenario.trust?.endsWith("-failed"))
          return {
            connected: false,
            cause: "unproven",
            local: true,
            certificate: { manual: [], issuer: pair ? signers.root.name : null },
          };
        proven = pair ? { id: crypto.randomUUID(), signer: signers.root } : undefined;
        return { connected: true, serverName: proposed, trusted: proven };
      }
      if (!offered || offered.id !== body.offer) throw Error("stale offer");
      const { signer } = offered;
      offered = undefined;
      if (scenario.trust === "unproven")
        return { connected: false, cause: "unproven", local: false };
      proven = { id: crypto.randomUUID(), signer };
      return { connected: true, trusted: proven };
    }
    case "save": {
      const current = directory.find((profile) => profile.editId === body.editId);
      const profileId = current?.profileId ?? crypto.randomUUID();
      const fields = body.fields as Profile;
      const same =
        current &&
        !body.ca &&
        !body.trusted &&
        !body.forgetCa &&
        (["host", "serverName", "port", "database", "user", "tls"] as const).every(
          (key) =>
            ((key === "database" ? (current.defaultDatabase ?? current.database) : current[key]) ??
              "") === fields[key],
        );
      const profile: Profile = {
        ...fields,
        defaultDatabase: fields.database,
        database: same ? current.database : fields.database,
        activation: same ? current.activation : crypto.randomUUID(),
        name: savedName(fields.name),
        tag: tags.find((t) => t.id === body.tagId),
        profileId,
        railPosition: current?.railPosition,
        editId: profileId,
        destinationRevision: same ? current.destinationRevision : crypto.randomUUID(),
        settings: {
          schemaAccess: false,
          recentlyResolved: 20,
          autoStopMinutes: 5,
          ...(!directory.length && { setupStep: 1 as const }),
          ...(same && current.settings),
        },
        hasPassword: !!body.password || !!current?.hasPassword,
        ...authority(body, current),
        readOnly: !!body.readOnly,
      };
      directory = current
        ? directory.map((p) => (p === current ? profile : p))
        : [...directory, profile];
      if (!current) modes.push({ ...connectionMode(profile, directory.length), connected: false });
      else {
        const mode = modes.find((m) => m.profileId === profileId)!;
        if (!same) Object.assign(mode, connectionMode(profile, 0), { connected: false });
        else if (mode.rejected) {
          denied = mode.rejected = mode.connected = false;
          mode.paused = true;
        }
      }
      return { profiles: directory, profileId };
    }
    case "layout":
      // The host refuses a whole layout over one bad identifier, and AppKit keeps the last one.
      if (body.attempt !== undefined && !/^[\da-f-]{36}$/.test(String(body.attempt)))
        throw Error("invalid attempt");
      return true;
    case "repository":
    case "releaseNotes":
    case "quit":
      return true;
    default:
      throw Error(`no fixture for ${body.action}`);
  }
}

window.__TAURI__ = {
  core: {
    async invoke(command: string, args: object) {
      const body = args as Body;
      try {
        if (command !== "shell") throw Error(`no command ${command}`);
        const { kind } = (body.input ?? {}) as { kind?: string };
        if (scenario.ask === "resume" && body.action === "ask")
          await new Promise((resolve) => setTimeout(resolve, 40));
        if (body.action === "ask" && (body.input as Body).action === "send") {
          if (scenario.wait) await new Promise((resolve) => setTimeout(resolve, scenario.wait));
          if (scenario.stage === "unconfirmed") throw Error("No reply");
        }
        if (slow.has(body.action) || (body.action === "permissions" && logsIn.has(kind ?? "")))
          await new Promise((resolve) => setTimeout(resolve, scenario.wait));
        return shell(body);
      } catch (error) {
        // An unhandled action is a gap in the fixtures, not an app failure: say which one.
        console.warn(`[preview] ${body.action}: ${(error as Error).message}`);
        throw error;
      }
    },
  },
  event: {
    async listen(name: string, handler: Handler) {
      listeners.set(name, [...(listeners.get(name) ?? []), handler]);
      return () => {};
    },
  },
};

// The native footer submits through AppKit. A WebKit snapshot can exercise its reply only.
export function invalidCommandReply(action: "save" | "test") {
  const payload = JSON.stringify({
    action,
    session: editorSession,
    result: { invalid: scenario.invalid },
  });
  for (const handler of listeners.get("controls") ?? []) handler({ payload });
}

export function finishInspection() {
  pending[0].permissions = { unresolved: true, hits: [] };
}

export function withdraw(id: string) {
  const { reference } = pending.find((r) => r.id === id)!;
  later(() => settle({ action: "review", reference, decision: "cancel" }));
}

export function desktop(payload: string) {
  for (const handler of listeners.get("desktop") ?? []) handler({ payload });
}

if (scenario.open) {
  const payload = scenario.open;
  // Like a menu command, sent once the window has drawn its first screen.
  const send = () => {
    if (!document.querySelector("main")?.childElementCount) return setTimeout(send, 100);
    desktop(payload);
  };
  setTimeout(send, 100);
}
