import { connectionLabel } from "../../shared/src/connection";
import logo from "../../ui/src/assets/gatekeeper-logo.svg?url";
import { escapeHtml, escapeName } from "../../ui/src/html";
import {
  alertTriangleIcon,
  checkIcon,
  chevronDown,
  copyIcon,
  keyIcon,
  trashIcon,
  xCircleIcon,
} from "../../ui/src/icons";
import { mention } from "../../ui/src/render/connection";
import { switchInput } from "../../ui/src/render/controls";
import { type Back, heading } from "./appearance";
import {
  type ConnectionFailure,
  commandRows,
  connectionError,
  fieldErrors,
  type InvalidField,
  layout,
  opening,
  type Reply,
  type RetryMode,
  type Route,
  retryModes,
  startEditor,
  type TestResult,
} from "./controls";
import { labeled } from "./rail";
import { revealTogether } from "./readiness";
import type { Settings } from "./settings";
import { showConfirmation } from "./sheet";
import { profileLabel, type Tag, tagPicker, tagSelector } from "./tags";
import { authority, certificateText, concernsCertificate, type Signer } from "./trust";

type Fields = {
  name: string;
  host: string;
  serverName?: string;
  port: number;
  database: string;
  user: string;
  tls: "verify-full" | "require" | "disable";
};
export type WindowAccess = {
  editId: string;
  activation: string;
  attempt: string | null;
  intent: string | null;
  needs: "connect" | "opening" | "closing" | "retry" | "edit" | null;
  cause?: ConnectionFailure["cause"] | null;
};
export type Profile = Fields & {
  window?: WindowAccess;
  activation?: string;
  defaultDatabase?: string;
  tag?: Tag | null;
  settings: Settings;
  profileId: string;
  railPosition?: number;
  destinationRevision: string;
  editId: string;
  readOnly: boolean;
  hasPassword: boolean;
  caName: string | null;
  // Set when the person trusted this authority instead of choosing a file.
  trusted?: Signer | null;
};
export type Directory = { profiles: Profile[]; profileId: string | null };
export type SaveResult = Directory | { running: true };
type ParsedUrl = Fields & {
  token: string | null;
  ignored: string[];
};
export type Candidate = Omit<Fields, "port"> & {
  port: number | null;
  readOnly: boolean;
  caCertificate: boolean;
  clientCertificate: boolean;
};
type Imported = ParsedUrl | Candidate;

function sourceOf(imported?: Imported) {
  return imported && "token" in imported ? { url: imported } : { candidate: imported };
}

const lock =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 018 0v3"/></svg>';

function input(key: string, label: string, placeholder: string, value = "") {
  return `<label class="field"><span>${label}</span>
    <input class="confirm-input" name="${key}" value="${escapeHtml(value)}" placeholder="${placeholder}"
      ${key === "password" ? 'type="password" autocomplete="new-password" aria-describedby="password-note"' : ""}
      ${key === "port" ? 'inputmode="numeric" maxlength="5"' : ""}
      ${key === "name" ? 'maxlength="200"' : ""}></label>`;
}

function credentials(source: "saved" | "url" | "replace" | "empty" | "import") {
  const replacing = source === "replace";
  const field =
    source === "saved" || source === "url"
      ? `<div class="field"><span>Password</span><div class="saved">${keyIcon}${source === "saved" ? "Saved" : "From URL"}
      <button type="button" class="plain replace">Replace</button>
      ${source === "saved" ? '<button type="button" class="plain danger forget">Delete</button>' : ""}</div></div>`
      : replacing
        ? input("password", "New password", "Enter password")
        : source === "import"
          ? input("password", `${keyIcon}Enter your password`, "")
          : input("password", "Password", "Optional");
  return (
    field +
    `<span class="set-note" id="password-note">${replacing ? "The saved password changes when you save." : "Passwords are saved in macOS Keychain."}</span>`
  );
}

export function sheet(profile?: Profile, imported?: Imported, back?: string) {
  const fields = profile ?? imported;
  const { candidate, url } = sourceOf(imported);
  const original = profile ?? candidate;
  const notes = [];
  if (url?.ignored.length)
    notes.push(
      `These URL options were left out. Check the fields before saving.<br><code>${escapeName(url.ignored.join(", "))}</code>`,
    );
  if (candidate) {
    if (candidate.caCertificate)
      notes.push('<span class="ca-again">Choose the CA certificate again.</span>');
    if (candidate.clientCertificate) notes.push("The client certificate and key were left out.");
  }
  // Selected by name, so that a saved connection never shows another mode than its own.
  const mode = fields?.tls ?? "verify-full";
  const modes = (["verify-full", "require", "disable"] as const).map(
    (name) => `<option value="${name}"${name === mode ? " selected" : ""}>${name}</option>`,
  );
  return `<section class="sheet profile flow" aria-labelledby="heading">
    ${heading(profile ? "Edit connection" : "Add connection", { back, actions: `<div class="ct-tools">${tagSelector}</div>`, context: "PostgreSQL" })}
    <div class="formbody" spellcheck="false">
      ${profile || candidate ? "" : `<div class="field"><span>Connection URL</span><div class="paste">${copyIcon}<input type="password" name="url" aria-label="Connection URL" autocomplete="off" placeholder="postgres://••••••••••••••••"><button type="button" class="plain import">Use URL</button></div></div><div class="rule">Or enter details</div>`}
      ${notes.length ? `<div class="warning">${alertTriangleIcon}<span>${notes.join("<br>")}</span></div>` : ""}
      <div class="formrow port">${input("name", "Name", "Connection name", fields?.name)}${input("host", "Host", "db.example.com", fields?.host)}${input("port", "Port", "", fields ? String(fields.port ?? "") : "5432")}</div>
      <section class="before"><div class="toolrow"><div><b>Before connecting</b><div class="set-desc">Run setup commands automatically.</div></div><button type="button" class="plain" data-control="add"><span aria-hidden="true">＋</span>Add command</button></div><div class="commands"></div></section>
      <div class="formrow">${input("database", "Default database", "Database name", fields?.database)}${input("user", "User", "User name", fields?.user)}</div>
      <div class="credentials">${credentials(profile?.hasPassword ? "saved" : url?.token ? "url" : candidate ? "import" : "empty")}</div>
      <div class="formrow transport">
        <div class="field"><span>TLS mode</span><div class="choice">${lock}<select aria-label="TLS mode">${modes.join("")}</select>${chevronDown}</div></div>
        <div class="field"><span>CA certificate</span><div class="choice">
          <span class="ca"></span>
          <input type="file" hidden><button type="button" class="plain choose"></button>
        </div></div>
      </div>
      <span class="set-note" id="tls-note">TLS encrypts the connection but doesn’t verify the server’s identity.</span>
      ${input("serverName", "Server name", "Same as Host", fields?.serverName)}
      <div class="warning tls-off">${alertTriangleIcon}<span>TLS is off. Queries and results travel without encryption. Another app on this Mac could receive your password and queries.</span></div>
      <div class="toolrow"><div><b>Read-only connection</b><div class="set-desc">Prevents you from enabling Write or Destructive mode.</div></div>${switchInput("readOnly", "Read-only connection", original ? original.readOnly !== false : false)}</div>
      <div class="result" role="status"></div>
    </div>
    <div class="change-user" role="status"></div>
    <footer><button type="button" class="plain test">Test connection</button>
      ${profile ? `<button type="button" class="plain danger remove" aria-label="Remove">${trashIcon}</button>` : ""}
      <button type="button" class="plain cancel">Cancel</button><button type="button" class="btn approve write" disabled>Save</button></footer>
  </section>`;
}

export function connected(user?: string) {
  const detail = user
    ? `<span>Changes will run as <code><bdi>${escapeHtml(user)}</bdi></code>.</span>`
    : "";
  return `<section class="testresult"><div>${checkIcon}Connected</div>${detail}</section>`;
}

export type Message = string | { html: string };
export const runningHeading = (name: string, tag?: Tag | null, readOnly?: boolean): Message =>
  readOnly === undefined && !tag
    ? `A query is running on ${name}`
    : { html: `A query is running on${mention({ name, tag, readOnly })}` };
const messageHtml = (text: Message) => (typeof text === "string" ? escapeName(text) : text.html);

let nextQuestion = 0;
export function confirmChange(
  heading: Message,
  body: Message | DocumentFragment,
  action: string,
  cancel = "Cancel",
  gesture?: string,
) {
  const dialog = document.createElement("dialog");
  dialog.className = "confirm-change";
  // Quit can ask a second question while a confirmation is already on screen.
  const question = `question-${++nextQuestion}`;
  dialog.setAttribute("aria-labelledby", question);
  dialog.innerHTML = `<img alt="" src="${logo}"><h2 id="${question}">${messageHtml(heading)}</h2>
    ${body && !(body instanceof DocumentFragment) ? `<p>${messageHtml(body)}</p>` : ""}<form method="dialog">${cancel ? `<button autofocus>${cancel}</button>` : ""}<button value="yes" class="${!cancel || action === "Restart" || action === "Save cutoffs" || action === "Turn off" || action === "Install and restart" || action === "Try again" || action.startsWith("Use ") ? "" : cancel === "Cancel" || action === "Quit" ? "danger" : "risk"}">${action}</button></form>`;
  if (body instanceof DocumentFragment) dialog.querySelector("form")!.before(body);
  if (gesture) dialog.querySelector<HTMLButtonElement>("[value=yes]")!.dataset.gesture = gesture;
  document.body.append(dialog);
  return new Promise<boolean>((resolve) => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === "yes");
    };
    showConfirmation(dialog);
  });
}

export function savedName(name: string) {
  return name.trim().replace(/^./u, (first) => first.toUpperCase());
}

// Changing a saved identifier, even by one space, can revoke access.
export function identifier(value: string, saved?: string) {
  if (value === saved) return value;
  let start = 0;
  let end = value.length;
  while (value[start] === " " || value[start] === "\t") start++;
  while (end > start && (value[end - 1] === " " || value[end - 1] === "\t")) end--;
  return value.slice(start, end);
}

export async function readCertificate(file: File) {
  if (file.size > 262144) return null;
  try {
    return { name: file.name, pem: await file.text() };
  } catch {
    return null;
  }
}

export function nameInUse(
  name: string,
  profiles: Profile[],
  profile?: Profile,
  tag = profile?.tag,
  readOnly = profile?.readOnly,
) {
  const literal = savedName(name);
  const label = connectionLabel(literal, tag?.name, readOnly);
  return profiles.some((p) => {
    if (p.profileId === profile?.profileId) return false;
    const other = profileLabel(p);
    return other === label || (p.name !== literal && (p.name === label || other === literal));
  });
}

const destination = ({ host, port, serverName }: Pick<Fields, "host" | "port" | "serverName">) =>
  JSON.stringify([host, port, serverName ?? ""]);

function failure(message: string) {
  const alert = document.createElement("div");
  alert.className = "warning failure";
  alert.setAttribute("role", "alert");
  alert.innerHTML = `${xCircleIcon}<b></b>`;
  alert.querySelector("b")!.textContent = message;
  return alert;
}

export function editProfile(
  main: HTMLElement,
  profile: Profile | undefined,
  close: (state?: Directory) => void,
  profiles: Profile[],
  imported?: Imported,
  back?: Back,
  // Opened from a failed connection, whose next step is another test.
  retest = false,
  previous?: { tag: Tag | null; readOnly: boolean },
) {
  if (profile) profile = { ...profile, database: profile.defaultDatabase ?? profile.database };
  main.innerHTML = sheet(profile, imported, back?.label);
  const form = main.querySelector<HTMLElement>(".profile")!;
  const find = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
    form.querySelector<T>(selector)!;
  const field = (name: string) => find<HTMLInputElement>(`[name="${name}"]`);
  const identifierValue = (key: "user" | "database") =>
    identifier(field(key).value, profile?.[key]);
  const { candidate, url } = sourceOf(imported);
  const token = url?.token;
  const name = field("name");
  const protection = find<HTMLInputElement>(".switch");
  if (previous) protection.checked = previous.readOnly;
  const selectedTag = tagPicker(
    find(".ct-trigger"),
    previous?.tag ?? profile?.tag ?? null,
    profiles,
    (saved) => {
      if (saved) {
        const rows = labeled(saved.profiles);
        // A tag reply can include a database change that the underlying panel hasn't seen.
        for (const row of profiles) {
          const updated = rows.find((p) => p.profileId === row.profileId);
          if (updated) Object.assign(row, { tag: updated.tag, label: updated.label });
        }
        main.dispatchEvent(new Event("tagschanged", { bubbles: true }));
      }
      update(true);
    },
  );
  const conflict = failure("This connection label is already in use.");
  conflict.id = "name-conflict";
  const result = find<HTMLElement>(".result");
  const identity = find<HTMLElement>(".change-user");
  const password = find<HTMLElement>(".credentials");
  const file = find<HTMLInputElement>('[type="file"]');
  const save = find(".btn");
  const test = find(".test");
  const mode = find<HTMLSelectElement>("select");
  const { invoke } = window.__TAURI__.core;
  let native = false,
    complete = false;
  let testing: string | undefined;
  let testId: string | undefined;
  let failedAttempt: string | undefined;
  let forgotten: Promise<unknown> | undefined;
  let focusMode = false;
  const trust = authority({
    form,
    profile,
    savedAddress: profile && destination(profile),
    server: () => field("serverName").value.trim() || field("host").value.trim(),
    address: () =>
      destination({
        host: field("host").value.trim(),
        port: Number(field("port").value),
        serverName: field("serverName").value.trim(),
      }),
    login: () => ({
      draft: JSON.stringify([
        ...["host", "port", "serverName", "database", "user"].map((key) => field(key).value),
        mode.value,
      ]),
      password: password.querySelector(".saved") ? undefined : field("password").value || undefined,
    }),
    ask() {
      if (password.querySelector(".saved")) replace();
      else field("password").focus({ preventScroll: true });
    },
    check: (offer) => submit("trust", false, offer),
    native: () => native,
  });
  const body = find<HTMLElement>(".formbody");
  const commands = find<HTMLElement>(".commands");
  function running() {
    if (profile)
      void confirmChange(runningHeading(profile.name, profile.tag, profile.readOnly), "", "OK", "");
  }
  const reset = () => {
    testing = undefined;
    form.querySelector(".opening")?.remove();
    body.inert = false;
    update();
  };
  // The host keeps what a failed test printed only as long as its Show output is there.
  function forget() {
    if (failedAttempt && !forgotten)
      forgotten = invoke("shell", { action: "cancelOpening", attempt: failedAttempt })
        .then(() => {
          failedAttempt = undefined;
        })
        .finally(() => {
          forgotten = undefined;
        });
    return forgotten;
  }
  async function stop() {
    if (!testing) return;
    const attempt = testing;
    testing = undefined;
    await invoke("shell", { action: "cancelOpening", attempt }).catch(() => {});
    if (form.isConnected) reset();
  }

  function update(keepTest = false) {
    if (focusMode && !form.inert && !body.inert) {
      focusMode = false;
      mode.focus({ preventScroll: true });
    }
    if (!keepTest) {
      testId = undefined;
      identity.replaceChildren();
    }
    if (mode.value === "require") mode.setAttribute("aria-describedby", "tls-note");
    else mode.removeAttribute("aria-describedby");
    result.replaceChildren();
    const printed = form.querySelector(".before .opening");
    if (printed) {
      printed.remove();
      // The next read asks again if the host refused.
      forget()?.catch(() => {});
    }
    const source = profile?.hasPassword ? profile : token ? url : undefined;
    if (
      source &&
      password.querySelector(".saved") &&
      (field("host").value.trim() !== source.host ||
        (mode.value === "verify-full" &&
          field("serverName").value.trim() !== (source.serverName ?? "")) ||
        Number(field("port").value) !== source.port ||
        identifierValue("user") !== source.user ||
        (profile && mode.value !== source.tls) ||
        trust.changed())
    ) {
      password.innerHTML = credentials(profile ? "replace" : "empty");
    }
    const port = field("port").value;
    const valid =
      ["host", "user", "database"].every((key) => field(key).value.trim()) &&
      /^\d+$/.test(port) &&
      Number(port) > 0 &&
      Number(port) <= 65535 &&
      (!profile?.hasPassword || !field("password") || !!field("password").value);
    form.querySelector(".failure:not(#name-conflict, .issue)")?.remove();
    const invalid = form.querySelector<HTMLElement>('[aria-describedby~="field-error"]');
    if (invalid) {
      invalid.removeAttribute("aria-invalid");
      if (invalid === field("password")) invalid.setAttribute("aria-describedby", "password-note");
      else invalid.removeAttribute("aria-describedby");
    }
    password.classList.remove("failed");
    const duplicate = nameInUse(name.value, profiles, profile, selectedTag(), protection.checked);
    if (duplicate && !conflict.isConnected) {
      find(".formrow.port").after(conflict);
      name.setAttribute("aria-invalid", "true");
      name.setAttribute("aria-describedby", conflict.id);
    } else if (!duplicate && conflict.isConnected) {
      conflict.remove();
      name.removeAttribute("aria-invalid");
      name.removeAttribute("aria-describedby");
    }
    test.disabled = !valid || !complete || !!testing;
    save.disabled = test.disabled || !name.value.trim() || duplicate;
    gesture();
    trust.edited(!test.disabled);
    // Even without commands, hiding the import note moves AppKit's Add command button.
    void layout();
  }
  function gesture() {
    const readOnly = find<HTMLInputElement>(".switch").checked;
    if (testId || (profile && profile.readOnly !== false && !readOnly)) {
      save.dataset.gesture = JSON.stringify({
        action: "save",
        editId: profile?.editId ?? null,
        readOnly,
        testId,
      });
    } else delete save.dataset.gesture;
  }

  function replace() {
    password.innerHTML = credentials(profile?.hasPassword ? "replace" : "empty");
    update();
    field("password").focus();
  }
  function retryButton(alert: HTMLElement, index: keyof typeof retryModes) {
    const tls = retryModes[index];
    if (tls === "require" && (profile || mode.value !== "verify-full")) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "plain retry";
    button.textContent = tls === "require" ? "Use require instead" : "Turn off TLS and retry";
    button.dataset.index = String(index);
    if (native) button.dataset.control = "test";
    else
      button.onclick = () => {
        if (!button.isConnected || form.inert) return;
        switchMode(tls);
        submit("test");
      };
    alert.append(button);
  }
  function nameError(alert: HTMLElement) {
    retryButton(alert, 2);
    const control = field("serverName");
    alert.id = "field-error";
    control.closest(".field")!.after(alert);
    control.setAttribute("aria-describedby", alert.id);
    control.focus({ preventScroll: true });
    alert.scrollIntoView({ block: "nearest" });
  }
  function failed(reply: ConnectionFailure | InvalidField, route?: Route) {
    update();
    if ("invalid" in reply) {
      const key = reply.invalid;
      const control = key === "ca" ? find(".choose") : field(key);
      const row = control.closest(".formrow") ?? control.closest(".field")!;
      const alert = failure(fieldErrors[key]);
      alert.id = "field-error";
      row.after(alert);
      control.setAttribute("aria-invalid", "true");
      control.setAttribute(
        "aria-describedby",
        key === "password" ? "password-note field-error" : alert.id,
      );
      control.focus({ preventScroll: true });
      row.scrollIntoView({ block: "nearest" });
      alert.scrollIntoView({ block: "nearest" });
      return;
    }
    const { cause, local } = reply;
    trust.withdraw();
    if (route?.hasOutput) opening(find(".before"), route);
    const mismatch = connectionError("verification", {
      host: field("host").value.trim(),
      port: Number(field("port").value),
    });
    if (reply.certificate && "manual" in reply.certificate) {
      const { manual, issuer } = reply.certificate;
      const reason =
        cause === "unproven"
          ? "Gatekeeper couldn’t verify the server. Check your password or enter the exact server name or IP address from your provider."
          : `${mismatch} ${fieldErrors.serverName} Check it with your provider first.`;
      const alert = failure(
        reason + (issuer ? " Choose the CA certificate from your provider." : ""),
      );
      const names = manual.map((name) => `<code><bdi>${escapeHtml(name)}</bdi></code>`).join(" ");
      alert
        .querySelector("b")!
        .insertAdjacentHTML(
          "beforeend",
          (names ? `<span class="listed">Names on the certificate ${names}</span>` : "") +
            (issuer
              ? `<span class="listed">CA certificate to look for <code>${certificateText(issuer)}</code></span>`
              : ""),
        );
      return nameError(alert);
    }
    if (reply.certificate || concernsCertificate(cause)) {
      trust.failed(reply, mismatch);
      const issue = form.querySelector<HTMLElement>("#ca-error");
      if (issue && !form.querySelector(".allow")) {
        retryButton(issue, 2);
        trust.reveal(issue);
      }
      return;
    }
    const alert = failure(
      connectionError(cause, {
        host: field("host").value.trim(),
        port: Number(field("port").value),
        serverName: field("serverName").value.trim(),
      }),
    );
    if (cause === "login") {
      password.classList.add("failed");
      password.append(alert);
      alert.insertAdjacentHTML(
        "beforeend",
        '<button type="button" class="plain replace">Enter password again</button>',
      );
      find(".failure .replace").onclick = replace;
    } else if (cause === "noTls") {
      find("#tls-note").after(alert);
      if (local && !(profile?.hasPassword && password.querySelector(".saved")))
        retryButton(alert, 1);
    } else if (cause === "verification") {
      return nameError(alert);
    } else if (cause === "unreachable" || cause === "busy") find(".formrow.port").after(alert);
    else if (cause === "database") field("database").closest(".formrow")!.after(alert);
    else result.append(alert);
    alert.scrollIntoView({ block: "nearest" });
  }
  function run(prepare: () => Promise<() => void>, saving = false) {
    void revealTogether(form, prepare).catch(() => {
      testId = undefined;
      identity.replaceChildren();
      gesture();
      trust.withdraw();
      result.innerHTML = `<div role="alert" class="warning failure">${xCircleIcon}<b>${saving ? "Changes couldn’t be saved. Try again." : "Try again"}</b></div>`;
      result.scrollIntoView({ block: "nearest" });
    });
  }
  if (!profile && !candidate) {
    find(".import").onclick = () =>
      run(async () => {
        const url = field("url").value;
        const parsed = (await invoke("shell", { action: "useUrl", url })) as
          | ParsedUrl
          | InvalidField;
        if ("invalid" in parsed) return () => failed(parsed);
        if (field("name").value.trim()) parsed.name = field("name").value;
        return () => {
          editProfile(main, undefined, close, profiles, parsed, back, false, {
            tag: selectedTag(),
            readOnly: protection.checked,
          });
          main.querySelector<HTMLInputElement>('[name="url"]')!.value = url;
        };
      });
  }
  function cancel(leave: () => void) {
    void stop();
    if (token) void invoke("shell", { action: "discard", token });
    leave();
  }
  find(".close").onclick = find(".cancel").onclick = () => cancel(close);
  if (back) find(".back").onclick = () => cancel(back.go);
  if (profile?.hasPassword || token) find(".replace").onclick = replace;
  if (profile) {
    const change = (action: "forget" | "remove") =>
      run(async () => {
        const state = (await invoke("shell", { action, editId: profile.editId })) as SaveResult;
        if ("running" in state) return running;
        return () => {
          if (action === "remove") return close(state);
          const saved = state.profiles.find((row) => row.profileId === profile.profileId)!;
          const panel = profiles.find((row) => row.profileId === profile.profileId);
          const credentials = { editId: saved.editId, hasPassword: saved.hasPassword };
          // Cancel still leaves the password deleted. Never rebind an old Settings panel.
          if (
            panel &&
            panel.activation === saved.activation &&
            panel.destinationRevision === saved.destinationRevision
          )
            Object.assign(panel, credentials);
          Object.assign(profile, credentials, { activation: saved.activation });
          session.editId = saved.editId;
          void startEditor(session);
          trust.withdraw();
          replace();
        };
      }, true);
    if (profile.hasPassword)
      find(".forget").onclick = async () => {
        if (
          await confirmChange(
            "Delete the saved password?",
            { html: `This removes the password for${mention(profile, " ")}from Keychain.` },
            "Delete",
          )
        )
          change("forget");
      };
    find(".remove").onclick = async () => {
      if (
        await confirmChange(
          { html: `Remove${mention(profile, "?")}` },
          "This removes the connection and its saved password from this Mac.",
          "Remove",
        )
      )
        change("remove");
    };
  }
  find(".choose").onclick = () => file.click();
  file.onchange = () => {
    const chosen = file.files?.[0];
    if (!chosen) return;
    trust.chosen(chosen.name);
    update();
    if (mode.value !== "verify-full") mode.focus();
    else if (!profile) test.focus({ preventScroll: true });
  };
  function switchMode(tls: RetryMode) {
    mode.value = tls;
    update();
    // Both editors make the form inert during a test. Focus it once it is available again.
    focusMode = tls === "require";
  }
  async function read(retry?: RetryMode, proving = false) {
    await forget();
    if (retry) switchMode(retry);
    const chosen = mode.value === "require" ? undefined : file.files?.[0];
    const ca = chosen ? await readCertificate(chosen) : undefined;
    if (ca === null) return { invalid: "ca" } as const;
    return {
      editId: profile?.editId,
      testId,
      token,
      fields: {
        name: field("name").value.trim(),
        host: field("host").value.trim(),
        serverName: mode.value === "verify-full" ? field("serverName").value.trim() : "",
        port: Number(field("port").value),
        database: identifierValue("database"),
        user: identifierValue("user"),
        tls: mode.value,
      },
      tagId: selectedTag()?.id,
      readOnly: find<HTMLInputElement>(".switch").checked,
      password: field("password")?.value,
      ca,
      proposed: proving ? trust.proposed() : undefined,
      ...trust.draft(mode.value === "verify-full"),
    };
  }
  function submit(action: "test" | "save" | "trust", confirmed = false, offer?: string) {
    if (native) return;
    run(async () => {
      const draft = await read(undefined, action === "trust");
      if (draft.invalid) return () => failed(draft);
      const request = { ...draft, action, confirmed, offer };
      const reply = (await invoke("shell", request)) as
        | { weak: true }
        | TestResult
        | SaveResult
        | InvalidField;
      if ("invalid" in reply) return () => failed(reply);
      if ("running" in reply) return running;
      if ("weak" in reply)
        return async () => {
          if (
            await confirmChange(
              "Use a weak password?",
              `Someone who guesses it could connect as ${request.fields.user} and access the same data.`,
              "Use anyway",
              "Go back",
              offer
                ? JSON.stringify({ action, offer })
                : action === "save"
                  ? save.dataset.gesture
                  : undefined,
            )
          )
            submit(action, true, offer);
        };
      if ("profiles" in reply) return () => close(reply);
      if (!reply.connected) return () => failed(reply);
      return () => {
        update();
        celebrate(reply);
      };
    }, action === "save");
  }
  function celebrate({ trusted, serverName, changeUser, testId: id }: TestResult) {
    trust.connected(trusted, serverName);
    // Keep a different user beside Save even while the person scrolls back to edit Name.
    (changeUser ? identity : result).innerHTML = connected(changeUser);
    testId = id;
    gesture();
    if (changeUser) {
      requestAnimationFrame(() => {
        if (testId === id) body.scrollTop = body.scrollHeight;
      });
    } else trust.reveal(result);
  }
  async function finish(action: string, reply: Reply) {
    if (!form.isConnected) return;
    if ("invalid" in reply) return failed(reply);
    if ("running" in reply) {
      reset();
      return running();
    }
    if ("error" in reply) {
      reset();
      run(async () => {
        throw Error();
      }, action === "save");
      return;
    }
    if ("profiles" in reply) return close(reply);
    if ("connected" in reply) {
      reset();
      if (!reply.connected) return failed(reply);
      celebrate(reply);
      return;
    }
    if (reply.phase.cause) {
      failedAttempt = reply.attempt;
      reset();
      failed({ ...reply.phase, certificate: reply.certificate }, reply);
      return;
    }
    testing = reply.attempt;
    body.inert = true;
    // The host dropped the previous offer when this test began.
    trust.withdraw();
    update();
    const status = opening(form, reply, {
      host: field("host").value.trim(),
      port: Number(field("port").value),
      serverName: field("serverName").value,
    });
    const cancel = status?.querySelector<HTMLButtonElement>(".stop-setup");
    if (cancel) cancel.onclick = () => void stop();
    if (!["running", "waiting", "checking", "connecting"].includes(reply.phase.state)) return;
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (testing !== reply.attempt || !form.isConnected) return;
    const next = await invoke("shell", { action: "testProgress", attempt: testing }).catch(() => ({
      error: true,
    }));
    if (testing === reply.attempt) void finish(action, next as Reply);
  }
  const session = {
    form,
    session: crypto.randomUUID(),
    editId: profile?.editId,
    read,
    finish,
    rows: (value: Parameters<typeof commandRows>[0]) => {
      native = !!value.choices.length || hadSetup;
      complete = value.valid;
      // Other commands can lead to another server.
      if (previousCount !== undefined) trust.withdraw();
      if (native) {
        test.dataset.control = "test";
        save.dataset.control = "save";
      } else {
        delete test.dataset.control;
        delete save.dataset.control;
      }
      const html = commandRows(value);
      if (commands.dataset.rows !== html) {
        const added = value.choices.length > commands.childElementCount;
        commands.dataset.rows = html;
        commands.innerHTML = html;
        if (added && previousCount !== undefined)
          commands.lastElementChild?.scrollIntoView({ block: "nearest" });
      }
      const first = previousCount === undefined;
      hadSetup ||= previousCount === undefined && value.choices.length > 0;
      previousCount = value.choices.length;
      update();
      // Test connection is only enabled from here on.
      if (first && retest && !native) test.focus({ preventScroll: true });
    },
  };
  let hadSetup = false,
    previousCount: number | undefined;
  void startEditor(session);
  save.onclick = () => submit("save");
  test.onclick = () => submit("test");
  form.oninput = ({ target }) => {
    // A cancelled weak password prompt can end the retry without a result.
    focusMode = false;
    update(target === name || target === find(".switch"));
  };
  update();
  if (candidate) {
    const missing = ["name", "host", "port", "database", "user"]
      .map(field)
      .find((input) => !input.value);
    const next = candidate.caCertificate ? find(".choose") : field("password");
    (conflict.isConnected ? name : (missing ?? next)).focus();
  } else
    (retest && !native && !test.disabled
      ? test
      : field(profile || imported ? "name" : "url")
    ).focus();
  return (rows: Profile[]) => {
    if (!profile || !form.isConnected || form.inert) return;
    const saved = rows.find((p) => p.profileId === profile.profileId);
    if (
      !saved ||
      saved.defaultDatabase !== profile.defaultDatabase ||
      saved.activation === profile.activation ||
      saved.editId === session.editId
    )
      return;
    // The form edits the saved default. Keep its fields and native command rows.
    profile.activation = saved.activation;
    profile.editId = saved.editId;
    session.editId = saved.editId;
    gesture();
    void startEditor(session);
  };
}
