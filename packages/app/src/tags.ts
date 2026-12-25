import { connectionLabel } from "../../shared/src/connection";
import { escapeName } from "../../ui/src/html";
import { checkIcon, chevronDown, chevronLeft, pencilIcon } from "../../ui/src/icons";
import { tagHtml } from "../../ui/src/render/connection";
import { type Color, colors } from "./appearance";
import { confirmChange, type Directory, type Profile, savedName } from "./profile";

export type Tag = { id: string; name: string; color: Color };
export const profileLabel = (p: Profile) => connectionLabel(p.name, p.tag?.name, p.readOnly);
export const tagSelector =
  '<button type="button" class="ct-trigger" aria-haspopup="dialog" aria-expanded="false"></button>';

export function tagPicker(
  trigger: HTMLButtonElement,
  selected: Tag | null,
  profiles: Profile[],
  update: (state?: Directory) => void,
) {
  function show() {
    trigger.innerHTML = (selected ? tagHtml(selected) : "Tag") + chevronDown;
    trigger.setAttribute(
      "aria-label",
      selected ? `Tag: ${selected.name}, ${selected.color}` : "Tag: No tag",
    );
  }
  show();
  trigger.onclick = async () => {
    try {
      const tags = (await window.__TAURI__.core.invoke("shell", { action: "tags" })) as Tag[];
      if (!trigger.isConnected || trigger.getAttribute("aria-expanded") === "true") return;
      picker(trigger, tags, selected, profiles, (tag, saved) => {
        selected = tag;
        show();
        update(saved);
      });
    } catch {
      await confirmChange("Changes couldn’t be saved. Try again.", "", "OK", "");
    }
  };
  return () => selected;
}

function picker(
  trigger: HTMLButtonElement,
  tags: Tag[],
  chosen: Tag | null,
  data: Profile[],
  choose: (tag: Tag | null, saved?: Directory) => void,
) {
  const $ = <T extends HTMLElement = HTMLButtonElement>(selector: string, root: Element) =>
    root.querySelector<T>(selector)!;
  const all = (selector: string, root: Element) =>
    Array.from(root.querySelectorAll<HTMLButtonElement>(selector));
  const menu = document.createElement("dialog");
  menu.className = "ct-picker";
  menu.setAttribute("aria-label", "Tag");
  document.body.append(menu);
  trigger.setAttribute("aria-expanded", "true");
  function position() {
    const r = trigger.getBoundingClientRect();
    menu.style.top = `${r.bottom + 7}px`;
    menu.style.setProperty("--top", menu.style.top);
    menu.style.left = `${Math.max(
      12,
      Math.min(innerWidth - menu.offsetWidth - 12, r.left + (r.width - menu.offsetWidth) / 2),
    )}px`;
  }
  menu.onclose = () => {
    window.removeEventListener("resize", position);
    trigger.setAttribute("aria-expanded", "false");
    trigger.focus({ preventScroll: true });
    menu.remove();
  };
  menu.onclick = (e) => {
    if (e.target === menu) menu.close();
  };
  function pick(t: Tag | null, saved?: Directory) {
    choose(t, saved);
    menu.close();
  }
  function conflict(tag: Tag, value: string | null) {
    for (const p of data) {
      if (p.tag?.id !== tag.id || value === tag.name) continue;
      const label = connectionLabel(p.name, value, p.readOnly);
      for (const other of data) {
        if (other.name !== p.name && other.name === label) return label;
        if (other.tag?.id !== tag.id && label === profileLabel(other)) return label;
      }
    }
  }
  const duplicate = (label: string) =>
    `${escapeName(label)}<br>This connection label is already in use.`;
  function check(name: string, old: Tag | null) {
    if (/[\p{Cc}\p{Bidi_Control}]/u.test(name))
      return "Check the tag for tabs or extra characters.";
    if (Array.from(name).length > 16) return "Enter a shorter tag.";
    if (/[(),]/.test(name)) return "Enter a tag without parentheses or commas.";
    if (tags.some((t) => t !== old && t.name === name)) return "This name is already in use.";
    if (old) {
      const label = conflict(old, name);
      if (label) return duplicate(label);
    }
    return "";
  }
  function display(edit: Tag | null = null) {
    let color = edit?.color || "Graphite";
    const count = edit && data.filter((p) => p.tag?.id === edit.id).length;
    const usage = `${count} ${count === 1 ? "connection" : "connections"}`;
    menu.innerHTML = `<div class="ct-menu">
      ${edit ? `<div class="ct-heading"><button aria-label="Back">${chevronLeft}</button>Edit tag<small>${usage}</small></div>` : ""}
      <label class="ct-search">${edit ? "Name" : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6"/></svg>'}
        <input name="tag" aria-label="${edit ? "Name" : "Search or create a tag"}" placeholder="${edit ? "Name" : "Search or create a tag"}" autocomplete="off" spellcheck="false">
      </label>
      <div class="ct-options"></div>
      <div class="ct-config">
        <div class="ct-preview"><span>Tag color<small></small></span><span id="ct-sample"></span></div>
        <div class="ct-colors" role="group" aria-label="Tag color">${colors.map((c) => `<button data-color="${c}" aria-label="${c}" title="${c}"><i>${checkIcon}</i></button>`).join("")}</div>
        <div role="alert" class="ct-error"></div>
        <div class="ct-actions">${edit ? '<button class="ct-delete">Delete</button><button class="ct-cancel">Cancel</button>' : ""}<button class="ct-submit">${edit ? "Save" : "Add tag"}</button></div>
      </div>
    </div>`;
    const input = $<HTMLInputElement>("input", menu),
      list = $(".ct-options", menu),
      submit = $(".ct-submit", menu),
      config = $(".ct-config", menu),
      error = $(".ct-error", menu);
    input.value = edit?.name || "";
    const value = () => savedName(input.value);
    function tint() {
      $("#ct-sample", menu).innerHTML = tagHtml({ name: value() || "Tag", color });
      for (const swatch of all(".ct-colors button", menu))
        swatch.setAttribute("aria-pressed", String(swatch.dataset.color === color));
    }
    for (const swatch of all(".ct-colors button", menu)) {
      swatch.removeAttribute("title");
      swatch.onfocus = swatch.onmouseenter = () =>
        ($(".ct-preview small", menu).textContent = swatch.dataset.color!);
      swatch.onblur = swatch.onmouseleave = () => ($(".ct-preview small", menu).textContent = "");
      swatch.onclick = () => {
        color = swatch.dataset.color as Color;
        tint();
      };
    }
    function update() {
      const name = value();
      const matches = tags
        .filter((t) => t.name.toLowerCase().includes(name.toLowerCase()))
        .sort((a, b) => Number(b.name === name) - Number(a.name === name));
      const rows = name ? matches : [null, ...matches];
      list.hidden = !!edit || !rows.length;
      if (!edit) {
        list.innerHTML = rows
          .map(
            (t) => `<div class="ct-option">
          <button class="ct-pick" aria-pressed="${t?.id === chosen?.id}" aria-label="${t ? `${escapeName(t.name)}, ${t.color}` : "No tag"}">${checkIcon}${t ? tagHtml(t) : "No tag"}</button>
          ${t ? `<button class="ct-pencil" title="Edit tag" aria-label="Edit tag: ${escapeName(t.name)}">${pencilIcon}</button>` : ""}
        </div>`,
          )
          .join("");
        all(".ct-option", list).forEach((el, i) => {
          $(".ct-pick", el).onclick = () => pick(rows[i]);
          if (rows[i]) $(".ct-pencil", el).onclick = () => display(rows[i]);
        });
      }
      config.hidden = !edit && (!name || tags.some((t) => t.name === name));
      error.innerHTML = config.hidden ? "" : check(name, edit);
      submit.disabled = !name || !!error.innerHTML;
      tint();
    }
    input.oninput = update;
    async function write(body: object) {
      menu.inert = true;
      try {
        const reply = (await window.__TAURI__.core.invoke("shell", body)) as
          | (Directory & { id: string; tags: Tag[] })
          | { conflict: string };
        if ("conflict" in reply) {
          error.innerHTML = duplicate(reply.conflict);
          return;
        }
        const selected = edit ? chosen?.id : reply.id;
        pick(reply.tags.find((t) => t.id === selected) ?? null, reply);
      } catch {
        error.textContent = "Changes couldn’t be saved. Try again.";
      } finally {
        menu.inert = false;
      }
    }
    submit.onclick = () => void write({ action: "saveTag", id: edit?.id, name: value(), color });
    if (edit) {
      $(".ct-heading button", menu).onclick = $(".ct-cancel", menu).onclick = () => display();
      $(".ct-delete", menu).onclick = async () => {
        const label = conflict(edit, null);
        if (label) {
          error.innerHTML = duplicate(label);
          return;
        }
        if (
          !(await confirmChange(
            `Delete ${edit.name}?`,
            count ? `This removes the tag from ${usage}.` : "",
            "Delete",
          ))
        )
          return;
        await write({ action: "deleteTag", id: edit.id });
      };
    }
    menu.onkeydown = (e) => {
      if (e.isComposing) return;
      const buttons = all(".ct-pick", list);
      if (e.target === input && e.key === "Enter") {
        e.preventDefault();
        if (!edit && buttons.length && !config.hidden) buttons[0].focus();
        else if (!edit && buttons.length && value()) buttons[0].click();
        else if (!config.hidden) submit.click();
      }
      if (
        buttons.length &&
        ["ArrowDown", "ArrowUp"].includes(e.key) &&
        (e.target === input || buttons.includes(e.target as HTMLButtonElement))
      ) {
        e.preventDefault();
        const i = buttons.indexOf(e.target as HTMLButtonElement);
        const next = e.key === "ArrowDown" ? i + 1 : i === -1 ? buttons.length - 1 : i - 1;
        (buttons[next] || input).focus();
      }
    };
    update();
    input.focus({ preventScroll: true });
  }
  menu.showModal();
  display();
  position();
  window.addEventListener("resize", position);
}
