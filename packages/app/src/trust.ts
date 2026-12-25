import { escapeHtml, escapeName } from "../../ui/src/html";
import { chevronDown, xCircleIcon } from "../../ui/src/icons";
import type { ConnectionFailure } from "./controls";
import type { Profile } from "./profile";

// What a certificate says of itself. Only the fingerprint can be checked against its provider.
export type Signer = {
  name: string;
  organization: string | null;
  from: number;
  until: number;
  digest: string;
  selfSigned: boolean;
};
type ServerName = { name: string; offer: string | null };
type Names = { names: ServerName[]; signer: Signer; trustSigner: boolean };
export type Presented =
  | { offer: string; signer: Signer }
  | Names
  | { missing: string; mismatch?: boolean }
  | { manual: string[]; issuer?: string | null };
export type Trusted = { id: string; signer: Signer };

const IMPACT =
  "Changing the certificate requires your password again. Agents lose access when you save this change.";
const refusals = {
  expired: "The server certificate has expired.",
  notYetValid: "The server certificate isn’t valid yet.",
  weakSignature: "The certificate signature is too weak.",
  weakKey: "The certificate key is too weak.",
  unproven:
    "Gatekeeper couldn’t verify the server. Check your password or choose the CA certificate.",
};
export const refusal = (cause: ConnectionFailure["cause"]) =>
  cause && cause in refusals ? refusals[cause as keyof typeof refusals] : undefined;

export const concernsCertificate = (cause: ConnectionFailure["cause"]) =>
  cause === "untrusted" || !!refusal(cause);

// The server wrote this text. Drop what draws nothing, reorders its neighbours or could pass for a
// mark of ours, thin out stacked accents, cut it, and keep its direction to itself.
export function certificateText(value: string) {
  const text = value
    .replace(/[\p{C}\p{Zl}\p{Zp}]|[^\P{S}\p{ASCII}]/gu, "")
    .replace(/(\p{M}{2})\p{M}+/gu, "$1");
  const cut = (all: string[], limit: number) =>
    all.length > limit ? `${all.slice(0, limit).join("").trimEnd()}…` : all.join("");
  // With nothing left to read, say what was there instead of drawing it.
  const codes = () =>
    Array.from(
      value,
      (c) => `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`,
    );
  const letters = Array.from(text.trim());
  return `<bdi>${letters.length ? escapeName(cut(letters, 100)) : cut(codes(), 8)}</bdi>`;
}
// Inside a sentence of ours, a name must not read as our own words.
const quoted = (name: string) => `<code>${name}</code>`;

// A self-signed certificate has no signer to name, so the server's own address stands for it.
export const signerName = (signer: Signer, server: string) =>
  signer.selfSigned ? escapeHtml(server) : certificateText(signer.name);

function certificate(signer: Signer, server: string) {
  const day = (seconds: number) =>
    new Date(seconds * 1000).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
  const row = (label: string, value: string) => `<dt>${label}</dt><dd>${value}</dd>`;
  return `<dl>${row("Issued to", `<code>${escapeHtml(server)}</code>`)}${
    signer.selfSigned
      ? ""
      : row("Listed signer", certificateText(signer.name)) +
        (signer.organization ? row("Organization", certificateText(signer.organization)) : "")
  }${row("Valid from", day(signer.from))}${row("Valid until", day(signer.until))}
    <dt class="fingerprint">SHA-256 fingerprint</dt><dd class="digest">${escapeHtml(signer.digest)}</dd></dl>`;
}

const details = `<button type="button" class="plain more-facts" aria-expanded="false" aria-controls="signature">Certificate details${chevronDown}</button>`;
const facts = (html: string) => `<div id="signature" class="facts" hidden>${html}</div>`;
const WEAK = "<p>A fake server could use this check to guess a weak password.</p>";
const issue = (text: string) =>
  `<div id="ca-error" role="alert" class="warning failure issue">${xCircleIcon}<b>${text}</b></div>`;

export function missingHtml(signer: string, mismatch: string, defaultRoots: boolean) {
  const hint =
    defaultRoots && !mismatch
      ? "Download it from your provider’s website and choose it here, or set TLS mode to <code>require</code>."
      : "Choose the CA certificate from your provider.";
  return issue(
    `${mismatch ? `${escapeHtml(mismatch)} ` : ""}The server didn’t send the certificate for ${quoted(certificateText(signer))}. ${hint}`,
  );
}
// `signer` is ready to show: a name from the certificate, or the server's own address.
export const unprovenHtml = (signer: string) =>
  issue(refusals.unproven) +
  (signer
    ? `<section class="trust"><span>CA certificate to look for</span> ${quoted(signer)}</section>`
    : "");
// Only verify-full uses the saved signer.
export const statusHtml = (p: Pick<Profile, "tls" | "trusted" | "serverName" | "host">) =>
  p.trusted && p.tls === "verify-full"
    ? `<div class="personal"><small>Trusted by you</small><span>${signerName(p.trusted, p.serverName || p.host)}</span></div>`
    : "";

type Offer = {
  offer: string;
  signer: Signer;
  names?: ServerName[];
  trustSigner?: boolean;
  mismatch?: string;
};
const selected = (offer: Offer) => offer.names?.find((n) => n.offer === offer.offer)?.name;
const proved = "The server proved it recognizes your password.";
const nameImpact =
  "Changing the server name requires your password again. Agents lose access when you save this change.";
// The server and login of the draft. The password is absent while the saved one is in use.
type Login = { draft: string; password?: string };
type View = {
  server: string;
  // A saved connection asks for its password again and withdraws the agents' access.
  editing: boolean;
  // What the button says while there is no password to check with.
  asks?: string;
};
const impact = (editing: boolean, name = false) =>
  editing ? `<p class="impact">${name ? nameImpact : IMPACT}</p>` : "";

function question({ offer, signer, names }: Offer, { server, editing, asks }: View, extra: string) {
  const press = asks
    ? `<button type="button" class="plain allow">${asks}</button>`
    : `<button type="button" class="plain allow" ${offer ? `data-offer="${escapeHtml(offer)}"` : "disabled"}>Check and trust</button>`;
  const who = server ? quoted(escapeHtml(server)) : "the server";
  return `<p>Gatekeeper can check whether ${who} recognizes your password.${names ? " If it does, Gatekeeper fills in Server name." : ""}</p>
    <p>This sends your user name and database name. Your password stays on this Mac.</p>
    ${signer.selfSigned ? "<p>This connection will stop working when the certificate changes.</p>" : ""}${impact(editing, !!names)}
    ${names && asks === "Enter your password" ? "<p>If you don’t use a password, enter the exact server name or IP address from your provider.</p>" : ""}
    <div class="trust-actions">${details}${press}</div>${facts(extra)}`;
}

export function offerHtml(offer: Offer, view: View) {
  const { names, mismatch, trustSigner } = offer;
  const title =
    names && !trustSigner
      ? escapeHtml(mismatch!)
      : offer.signer.selfSigned
        ? "The server signed its own certificate."
        : "The server certificate isn’t trusted.";
  const picker =
    names && names.length > 1
      ? `<div class="choice names"><select aria-label="Server name"><option value="" disabled${offer.offer ? "" : " selected"}>Choose your server name…</option>${names.map((n) => `<option value="${escapeHtml(n.offer ?? "")}"${n.offer ? (n.offer === offer.offer ? " selected" : "") : " disabled"}>${escapeHtml(n.name)}</option>`).join("")}</select>${chevronDown}</div>`
      : "";
  const server = names ? (selected(offer) ?? "") : view.server;
  const listed = server || names!.map((n) => n.name).join(", ");
  return `<section class="trust offer bunch" aria-labelledby="trust-title"><h3 id="trust-title">${title}</h3>
    ${trustSigner ? `<p>It doesn’t match ${escapeHtml(view.server)}.</p>` : ""}${picker}
    ${question(offer, { ...view, server }, certificate(offer.signer, listed) + WEAK)}</section>`;
}

export function changeHtml(offer: Offer, previous: Signer, view: View) {
  const { server } = view;
  return `${issue("The certificate signer has changed.")}<section class="trust changing">
    <dl class="compare"><dt>Previously trusted</dt><dd>${signerName(previous, server)}</dd><dt>Presented now</dt><dd>${signerName(offer.signer, server)}</dd></dl>
    ${question(
      offer,
      view,
      `<h4>Previously trusted</h4>${certificate(previous, server)}<h4>Presented now</h4>${certificate(offer.signer, server)}${WEAK}`,
    )}</section>`;
}

export function trustedHtml(signer: Signer, { server, editing }: View, proven: boolean) {
  const proof = proven
    ? `<p class="proved">${proved} ${
        signer.selfSigned
          ? "This connection trusts only this certificate."
          : "Its signer is trusted for this connection only."
      }</p>`
    : "";
  return `<section class="trust">${proof}<div class="trust-summary"><span><strong>${signerName(signer, server)}</strong></span>
    ${details}<button type="button" class="plain danger forget-trust">Forget</button></div>${facts(certificate(signer, server))}${impact(editing)}</section>`;
}

type Choice =
  | { kind: "saved" | "none" }
  | { kind: "file"; name: string }
  | { kind: "trusted"; trusted: Trusted; address: string };
type Shown =
  | { kind: "offer"; offer: Offer; login: Login }
  | { kind: "text"; html: string; impact: boolean };
type Form = {
  form: HTMLElement;
  profile?: { caName: string | null; trusted?: Signer | null };
  savedAddress?: string;
  login: () => Login;
  server: () => string;
  // Host, port and server name. A person trusts a signer for one of them.
  address: () => string;
  ask: () => void;
  check: (offer: string) => void;
  native: () => boolean;
};

// The CA certificate row of the form: which authority the draft names, and what a test found.
export function authority({
  form,
  profile,
  savedAddress,
  login,
  server,
  address,
  ask,
  check,
  native,
}: Form) {
  const find = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
    form.querySelector<T>(selector)!;
  const body = find<HTMLElement>(".formbody");
  const choose = find(".choose");
  const file = find<HTMLInputElement>('[type="file"]');
  const saved = { kind: profile?.caName ? "saved" : "none" } as Choice;
  let choice: Choice = saved;
  let shown: Shown | undefined;
  let proven = false;
  let drawn: Signer | undefined;
  let asked: string | undefined;
  let enabled = true;
  let looked = "";
  const asks = () =>
    form.querySelector(".credentials .saved")
      ? "Enter password again"
      : enabled && !login().password
        ? "Enter your password"
        : undefined;
  // A signer proven for another address counts no more, and the saved choice is back.
  const current = () =>
    choice.kind === "trusted" && choice.address !== address() ? saved : choice;
  const signer = () => {
    const now = current();
    if (now.kind === "trusted") return now.trusted.signer;
    if (now.kind !== "saved" || savedAddress !== address()) return undefined;
    return profile?.trusted ?? undefined;
  };
  // Without its server, a saved signer leaves the default roots, as the host decides too.
  const effective = (): Choice => {
    const now = current();
    return now.kind === "saved" && profile?.trusted && !signer() ? { kind: "none" } : now;
  };
  const changed = () => current() !== saved;

  function reveal(node: Element | null, margin = 12) {
    if (!node) return;
    const area = body.getBoundingClientRect();
    const { bottom } = node.getBoundingClientRect();
    if (bottom > area.bottom - margin) body.scrollTop += bottom - area.bottom + margin;
    const { top } = node.getBoundingClientRect();
    if (top < area.top) body.scrollTop += top - area.top - 10;
  }

  function paint() {
    const pinned = signer();
    drawn = pinned;
    const view = { server: server(), editing: !!profile, asks: asks() };
    asked = view.asks;
    for (const node of form.querySelectorAll(".issue, .trust")) node.remove();
    find(".ca").innerHTML = pinned
      ? "Trusted by you"
      : choice.kind === "file"
        ? `<code>${escapeName(choice.name)}</code>`
        : effective().kind === "saved"
          ? `<code>${escapeName(profile!.caName!)}</code>`
          : "Default roots";
    choose.textContent = effective().kind === "none" ? "Choose…" : "Change…";
    form.querySelector(".ca-again")?.toggleAttribute("hidden", effective().kind !== "none");
    // The row also carries its own rejected-file error, which the form owns.
    if (/^(ca-error|trust-title)$/.test(choose.getAttribute("aria-describedby") ?? ""))
      choose.removeAttribute("aria-describedby");
    const html =
      shown?.kind === "offer"
        ? pinned
          ? changeHtml(shown.offer, pinned, view)
          : offerHtml(shown.offer, view)
        : shown
          ? shown.html +
            (shown.impact && view.editing ? `<section class="trust">${impact(true)}</section>` : "")
          : pinned
            ? trustedHtml(pinned, view, proven)
            : proven
              ? `<section class="trust"><p class="proved">${proved}</p>${impact(view.editing, !changed())}</section>`
              : changed() && view.editing
                ? `<section class="trust">${impact(true)}</section>`
                : "";
    find(".transport").insertAdjacentHTML("afterend", html);
    if (form.querySelector("#ca-error")) choose.setAttribute("aria-describedby", "ca-error");
    else if (form.querySelector("#trust-title"))
      choose.setAttribute("aria-describedby", "trust-title");
    const field = find('[name="serverName"]');
    if (/^(ca-error|trust-title)$/.test(field.getAttribute("aria-describedby") ?? ""))
      field.removeAttribute("aria-describedby");
    if (shown?.kind === "offer" && shown.offer.names)
      field.setAttribute("aria-describedby", "trust-title");
    const picker = form.querySelector<HTMLSelectElement>(".names select");
    if (picker)
      picker.onchange = () => {
        if (shown?.kind !== "offer" || !shown.offer.names?.some((n) => n.offer === picker.value))
          return;
        shown.offer.offer = picker.value;
        paint();
        find(".names select").focus({ preventScroll: true });
        reveal(find(".trust"));
      };
    const panel = form.querySelector<HTMLElement>(".facts");
    const more = form.querySelector<HTMLButtonElement>(".more-facts");
    if (more && panel)
      more.onclick = () => {
        panel.hidden = !panel.hidden;
        more.setAttribute("aria-expanded", String(!panel.hidden));
        // The card that holds the details ends a little lower.
        if (!panel.hidden) reveal(panel, 24);
      };
    const forget = form.querySelector<HTMLButtonElement>(".forget-trust");
    if (forget)
      forget.onclick = () => {
        file.value = "";
        select({ kind: "none" });
        form.dispatchEvent(new Event("input"));
        if (!profile) choose.focus({ preventScroll: true });
      };
    const allow = form.querySelector<HTMLButtonElement>(".allow");
    if (allow) {
      const { offer } = allow.dataset;
      allow.disabled = !enabled || (!offer && !asked);
      if (!offer && asked) allow.onclick = ask;
      else if (!offer) return;
      else if (native()) {
        allow.dataset.control = "trust";
        // AppKit draws over the page, so it needs to know what lies behind.
        if (allow.closest(".changing")) allow.dataset.index = "1";
      } else {
        allow.dataset.gesture = JSON.stringify({ action: "trust", offer });
        allow.onclick = () => check(offer);
      }
    }
  }

  function select(next: Choice) {
    choice = profile?.caName || next.kind !== "none" ? next : saved;
    shown = undefined;
    proven = false;
    if (profile) ask();
    paint();
    reveal(form.querySelector(".trust") ?? find(".transport"));
  }

  function show(next: Shown, target: HTMLElement | null = choose) {
    shown = next;
    paint();
    reveal(form.querySelector(".trust") ?? form.querySelector(".issue"));
    (target ?? form.querySelector<HTMLElement>(".names select") ?? find(".more-facts")).focus({
      preventScroll: true,
    });
  }

  // A password typed after the offer, because the test used the saved one, still belongs to it.
  function answers(tested: Login) {
    const now = login();
    return (
      now.draft === tested.draft &&
      (tested.password === undefined || tested.password === now.password)
    );
  }

  const text = (html: string, warns = true): Shown => ({ kind: "text", html, impact: warns });

  paint();
  return {
    changed,
    proposed: () => (shown?.kind === "offer" ? selected(shown.offer) : undefined),
    // What the draft says of its authority. The host holds the certificate itself.
    draft: (verified: boolean) => {
      const now = current();
      return {
        trusted: verified && now.kind === "trusted" ? now.trusted.id : undefined,
        forgetCa: now.kind === "none" && !!profile?.caName,
      };
    },
    chosen: (name: string) => select({ kind: "file", name }),
    // Any edit withdraws what the last test found, unless it still describes this very draft.
    edited(ready: boolean) {
      enabled = ready;
      const stale = shown && !(shown.kind === "offer" && answers(shown.login));
      if (stale) shown = undefined;
      const asking = shown?.kind === "offer" && asked !== asks();
      if (stale || proven || asking || drawn !== signer()) {
        proven = false;
        paint();
      }
      const allow = form.querySelector<HTMLButtonElement>(".allow");
      if (allow) allow.disabled = !ready || (!allow.dataset.offer && !asked);
    },
    withdraw() {
      if (!shown) return;
      shown = undefined;
      paint();
    },
    connected(trusted?: Trusted, serverName?: string) {
      shown = undefined;
      proven = !!serverName;
      if (serverName) {
        // Restoring an old name must not restore a signer the proof did not use.
        if (!trusted) choice = effective();
        find<HTMLInputElement>('[name="serverName"]').value = serverName;
      }
      if (trusted) {
        choice = { kind: "trusted", trusted, address: address() };
        proven = true;
      }
      paint();
      // With commands, AppKit owns the footer and the page's own button does nothing.
      if (proven && !native()) find("footer .btn").focus({ preventScroll: true });
    },
    failed({ cause, certificate }: ConnectionFailure, mismatch: string) {
      if (certificate && "names" in certificate) {
        const { names } = certificate;
        const offer = names.length === 1 ? (names[0]!.offer ?? "") : "";
        show({ kind: "offer", offer: { ...certificate, offer, mismatch }, login: login() }, null);
      } else if (certificate && "offer" in certificate) {
        looked = signerName(certificate.signer, server());
        const previous = !!signer();
        show({ kind: "offer", offer: certificate, login: login() }, previous ? choose : null);
      } else if (certificate && "missing" in certificate) {
        show(
          text(
            missingHtml(
              certificate.missing,
              certificate.mismatch ? mismatch : "",
              effective().kind === "none",
            ),
          ),
        );
        if (certificate.mismatch)
          find('[name="serverName"]').setAttribute("aria-describedby", "ca-error");
      } else if (cause === "unproven") {
        show(text(unprovenHtml(looked)));
      } else if (refusal(cause)) show(text(issue(refusal(cause)!), false));
      else show(text(issue("The server certificate isn’t trusted. Check the CA certificate.")));
    },
    reveal: (node: Element) => reveal(node),
  };
}
