import {
  descriptionLimit,
  type FeedbackDraft,
  type FeedbackFields,
  feedbackKinds,
  titleLimit,
} from "../../shared/src/feedback";
import { escapeHtml } from "../../ui/src/html";
import {
  agentBadge,
  alertTriangleIcon,
  checkIcon,
  chevronRight,
  copyIcon,
  externalLinkIcon,
  xCircleIcon,
  xIcon,
} from "../../ui/src/icons";
import { switchInput } from "../../ui/src/render/controls";
import { heading } from "./appearance";
import { issue } from "./issue";
import { showDialog, showSheet } from "./sheet";

type Summary = Omit<FeedbackDraft, "description" | "includeVersions">;
const glyph = (path: string) =>
  `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
const icons = {
  "Bug report": glyph(
    "M6 11a6 6 0 0 1 12 0v3a6 6 0 0 1-12 0zM6 10h12M12 14v6M9 5 7 2m8 3 2-3M7 8 4 5m13 3 3-3M6 13H3m15 0h3M7 17l-4 3m14-3 4 3",
  ),
  "Feature idea": glyph("M9 17c0-3.5-4-3.5-4-7.5a7 7 0 0 1 14 0c0 4-4 4-4 7.5zM10 20h4m-3 2h2"),
  Feedback: glyph("M21.5 16a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2h13.5a2 2 0 0 1 2 2z"),
};
const examples = {
  "Bug report": [
    "The queue stays empty",
    "I received an alert, but no request appeared in the queue.",
  ],
  "Feature idea": ["Filter requests by agent", "I’d like to see only the requests from one agent."],
  Feedback: ["The new colors help", "I can tell my connections apart at a glance."],
};
const monitor = glyph("M4 3h16q2 0 2 2v11q0 2-2 2H4q-2 0-2-2V5q0-2 2-2M12 18v4m-4 0h8");
const invoke = (args: object) => window.__TAURI__.core.invoke("shell", args);
const request = (input: object) => invoke({ action: "feedback", input });
const agentName = ({ agent, harness }: Summary) =>
  `<span class="draft-agent" data-harness="${escapeHtml(harness ?? "")}"><span aria-hidden="true">${agentBadge(harness)}</span>${escapeHtml(agent)}</span>`;
const unavailable = () => console.error("Feedback drafts unavailable");
const databaseName = "[database name]";
const defaults: Record<"feedback" | "database", FeedbackFields> = {
  feedback: { kind: "Feedback", title: "", description: "", includeVersions: true },
  database: {
    kind: "Feature idea",
    title: `Add support for ${databaseName}`,
    description: "I’d like to use this database with Gatekeeper.",
    includeVersions: false,
  },
};

function missingDatabase(title: string) {
  const name = title.trim().replace(/^Add support for\s*/i, "");
  return (
    defaults.database.title.startsWith(title.trim()) ||
    title.includes(databaseName) ||
    !/[\p{L}\p{N}]/u.test(name)
  );
}

export function feedback(main: HTMLElement, version: string) {
  const unsaved = new Map<number, FeedbackDraft>();
  let total = 0;
  const personal = { ...defaults };
  function count(n: number) {
    total = n;
    const bubble = main.querySelector<HTMLButtonElement>(".fb");
    if (!bubble || Number(bubble.dataset.drafts ?? 0) === n) return;
    if (n) bubble.dataset.drafts = String(n);
    else delete bubble.dataset.drafts;
    bubble.setAttribute(
      "aria-label",
      n ? `Review ${n} ${n === 1 ? "draft" : "drafts"}` : "Give feedback",
    );
    bubble.querySelector(".cta-lbl")!.textContent = n
      ? n === 1
        ? "Review draft"
        : "Review drafts"
      : "Give feedback";
    const badge = bubble.querySelector("strong")!;
    badge.hidden = !n;
    badge.textContent = String(n);
  }

  async function choose(bubble: HTMLButtonElement, restore?: { id?: number; top: number }) {
    const dialog = document.createElement("dialog");
    dialog.className = "draft-list flow";
    dialog.setAttribute("aria-labelledby", "drafts");
    dialog.innerHTML = `<div class="draft-title"><strong id="drafts">Feedback drafts</strong>
      <button type="button" class="plain close" aria-label="Close">${xIcon}</button></div>
      <div class="flowbody"></div><button>${glyph("M4 12h16M12 4v16")}Give feedback</button>`;
    const list = dialog.querySelector(".flowbody")!;
    let after: number | undefined;
    for (;;) {
      const { page, more } = (await request({ action: "list", after })) as {
        page: Summary[];
        more: boolean;
      };
      list.insertAdjacentHTML(
        "beforeend",
        page
          .map((row) => unsaved.get(row.id) ?? row)
          .map(
            (row) => `<button data-draft="${row.id}">
        <span class="model-mark">${icons[row.kind]}</span>
        <span><b>${escapeHtml(row.title)}</b><small>${row.kind}${agentName(row)}</small></span>${chevronRight}</button>`,
          )
          .join(""),
      );
      if (!more) break;
      after = page[page.length - 1].id;
    }
    if (!bubble.isConnected || document.querySelector("dialog[open]")) return;
    dialog.onclick = (event) => {
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest("button");
      if (button?.matches(".close")) dialog.close();
      else if (button) {
        void edit(bubble, Number(button.dataset.draft) || undefined, dialog).catch(unavailable);
      }
    };
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    showDialog(dialog);
    if (restore) {
      list.scrollTop = restore.top;
      dialog
        .querySelector<HTMLButtonElement>(
          restore.id ? `[data-draft="${restore.id}"]` : ":scope > button",
        )
        ?.focus({ preventScroll: true });
    }
  }

  async function edit(opener: HTMLButtonElement, id?: number, menu?: HTMLDialogElement) {
    const picker = opener.closest(".engine-list");
    const slot = picker ? "database" : "feedback";
    const [system, draft] = await Promise.all([
      invoke({ action: "systemVersion" }),
      id
        ? (unsaved.get(id) ?? (request({ action: "get", id }) as Promise<FeedbackDraft>))
        : undefined,
    ]);
    if (menu && !menu.open) return;
    const top = menu?.querySelector(".flowbody")?.scrollTop ?? 0;
    menu?.close();
    if (
      !opener.isConnected ||
      [...document.querySelectorAll("dialog[open]")].some((d) => !d.contains(opener))
    )
      return;
    const versions = `Gatekeeper ${version} on macOS ${system}`;
    const initial = draft ?? personal[slot];
    const dialog = document.createElement("dialog");
    dialog.className = "issue-draft sheet flow";
    dialog.setAttribute("aria-labelledby", "issue-heading");
    const source = draft ? `Proposed by ${agentName(draft)}` : "";
    const copyLabel = `${copyIcon}Copy text`;
    dialog.innerHTML = `${heading("Issue draft", { id: "issue-heading", context: source, back: menu ? "Feedback drafts" : undefined })}
      <div class="flowbody">
        <div class="issue-types" role="radiogroup" aria-label="Issue type">
          ${feedbackKinds.map((kind) => `<label><input type="radio" name="kind" value="${kind}" ${initial.kind === kind ? "checked" : ""}>${icons[kind]}${kind}</label>`).join("")}
        </div>
        <label class="issue-field">Title<input name="title" maxlength="${titleLimit}" required></label>
        <label class="issue-field">Description<textarea maxlength="${descriptionLimit}" required></textarea></label>
        <label class="bunch preferences issue-versions">${monitor}<span>Include versions<small></small></span>${switchInput("versions", "Include versions", initial.includeVersions)}</label>
      </div>
      <div class="issue-actions">
        <div role="alert" hidden></div>
        <button class="discard">Discard</button>
        <button class="plain copy" aria-live="polite">${copyLabel}</button>
        <button class="btn">Continue to GitHub${externalLinkIcon}</button>
      </div>`;
    const find = <T extends HTMLElement = HTMLButtonElement>(selector: string) =>
      dialog.querySelector<T>(selector)!;
    const title = find<HTMLInputElement>("[name=title]");
    const description = find<HTMLTextAreaElement>("textarea");
    const toggle = find<HTMLInputElement>(".switch");
    const notice = find<HTMLElement>("[role=alert]");
    const copy = find(".copy");
    const go = find(".btn");
    title.value = initial.title;
    description.value = initial.description;
    find<HTMLElement>(".issue-versions small").textContent = versions;
    let failed = false;
    let copyFailed = false;
    let busy = false;
    const fields = (): FeedbackFields => ({
      kind: find<HTMLInputElement>("[name=kind]:checked").value as FeedbackFields["kind"],
      title: title.value,
      description: description.value,
      includeVersions: toggle.checked,
    });
    const fade = () =>
      description.classList.toggle(
        "more",
        description.scrollTop + description.clientHeight < description.scrollHeight - 1,
      );
    description.onscroll = fade;
    function render() {
      const data = fields();
      [title.placeholder, description.placeholder] = examples[data.kind];
      find<HTMLElement>(".issue-versions").hidden = data.kind !== "Bug report";
      const warn = issue(data, versions).overflow;
      const error = failed || copyFailed;
      const message = copyFailed
        ? "Couldn’t copy the draft."
        : failed
          ? "Couldn’t open GitHub."
          : warn
            ? "This draft is too long to prefill."
            : "";
      notice.hidden = !message;
      notice.classList.toggle("error", error);
      if (message && notice.querySelector("b")?.textContent !== message)
        notice.innerHTML = `${error ? xCircleIcon : alertTriangleIcon}<span><b>${message}</b>${copyFailed ? "Select the text to copy it." : "Manually paste the first line as the title and the rest as the description."}</span>`;
      go.disabled = copy.disabled =
        !title.value.trim() ||
        !description.value.trim() ||
        (!!picker && missingDatabase(title.value));
      fade();
    }
    dialog.oninput = () => {
      failed = copyFailed = false;
      copy.innerHTML = copyLabel;
      render();
    };
    async function act(action: "copy" | "continue" | "discard" | "save", back = false) {
      if (busy) return;
      busy = true;
      const data = fields();
      const { title, body, text, overflow } = issue(data, versions);
      const manual = failed || overflow;
      const focused = document.activeElement;
      dialog.inert = true;
      try {
        if (action === "copy" || (action === "continue" && manual)) {
          try {
            await invoke({ action: "copy", data: text });
            copyFailed = false;
          } catch {
            copyFailed = true;
            copy.innerHTML = copyLabel;
            return;
          }
          if (action === "copy") {
            copy.innerHTML = `${checkIcon}Copied`;
            return;
          }
        }
        if (action === "continue") {
          try {
            await invoke({
              action: "openIssue",
              id: id ?? null,
              issue: manual ? null : { title, body },
            });
          } catch {
            failed = true;
            return;
          }
        } else if (id) {
          await request(action === "save" ? { action, id, ...data } : { action, id });
        }
        if (!id) personal[slot] = action === "save" ? data : defaults[slot];
        else {
          unsaved.delete(id);
          if (action !== "save") count(Math.max(0, total - 1));
        }
      } catch {
        unavailable();
        if (action !== "save" || !draft) return;
        unsaved.set(draft.id, { ...draft, ...data });
      } finally {
        busy = false;
        dialog.inert = false;
        if (dialog.open) {
          render();
          if (focused instanceof HTMLElement && dialog.contains(focused)) focused.focus();
        }
      }
      dialog.close();
      opener.focus({ preventScroll: true });
      if (back) void choose(opener, { id, top }).catch(unavailable);
    }
    if (menu) find(".back").onclick = () => void act("save", true);
    find(".close").onclick = () => void act("save");
    dialog.oncancel = (event) => {
      event.preventDefault();
      void act("save");
    };
    find(".discard").onclick = () => void act("discard");
    copy.onclick = () => void act("copy");
    go.onclick = () => void act("continue");
    const observer = new ResizeObserver(fade);
    observer.observe(description);
    dialog.onclose = () => {
      observer.disconnect();
      dialog.remove();
    };
    document.body.append(dialog);
    showSheet(dialog, picker);
    render();
    if (!id) title.focus();
    const start = title.value.indexOf(databaseName);
    if (picker && start >= 0) title.setSelectionRange(start, start + databaseName.length);
  }
  return {
    count,
    requestDatabase(link: HTMLButtonElement) {
      void edit(link).catch(unavailable);
    },
    bind(panel: HTMLElement) {
      const bubble = panel.querySelector<HTMLButtonElement>(".fb")!;
      count(total);
      bubble.onclick = () => void (total ? choose(bubble) : edit(bubble)).catch(unavailable);
    },
  };
}
