import { menuBlocked, menuExit, showSheet } from "./sheet";
import "tabulator-tables/dist/css/tabulator_midnight.min.css";
import "../../ui/src/style.css";
import "./style.css";
import "./profile.css";
import "./agents.css";
import "./appearance.css";
import "./swarm.css";
import "./permissions.css";
import "./identity.css";
import "./remember.css";
import "./ask.css";
import "./modes.css";
import "./feedback.css";
import "./audit-export.css";
import "./imports.css";
import "./trust.css";
import "./sheet.css";
import "./tags.css";
import "./motion.css";
import { registerEngines } from "../../sql/src/engine";
import { pgEngine } from "../../sql/src/pg/engine";
import { loadPgParser } from "../../sql/src/pg/parse";
import { wasmBytes } from "../../sql/src/pg/wasm";
import { botIcon, gearIcon } from "../../ui/src/icons";
import { connectionName } from "../../ui/src/render/connection";
import { about } from "./about";
import { accesses, presence, type Roster, sessionNumbers } from "./access";
import type { Back } from "./appearance";
import { firstConnection } from "./ask";
import { connection } from "./connection";
import { controls } from "./controls";
import type { Draft } from "./conversation";
import { feedback } from "./feedback";
import { offerImport } from "./imports";
import { Initials } from "./initials";
import { models } from "./models";
import { updateWindowAccess } from "./modes";
import { observePages, signal, trackVisibility } from "./motion";
import { setFirstTab } from "./navigation";
import { permissionSettings } from "./permissions";
import { confirmChange, type Directory, editProfile, type Profile } from "./profile";
import { queue, sidebar } from "./queue";
import { cells, currentConnection, labeled, rail, rememberConnection } from "./rail";
import { follow, guardPresses, guardScreenClicks, latest, revealTogether } from "./readiness";
import { correctionDrafts, inbox, localReviews, type Snapshot } from "./review";
import { canManageAgents, service, serviceStatus } from "./service";
import { preferences } from "./settings";
import { connectAgent, setup } from "./setup";
import { allowSetup, screen, updater } from "./update";
import { chooseSchema, newConnections, welcome } from "./welcome";

customElements.define("gk-initials", Initials);

declare global {
  interface Window {
    __TAURI__: {
      core: { invoke(command: string, args: object): Promise<unknown> };
      event: {
        listen(name: string, handler: (event: { payload: string }) => void): Promise<() => void>;
      };
    };
  }
}

function mount(version: string, profiles: Profile[], lastConnection?: string | null) {
  document.body.replaceChildren(document.querySelector("template")!.content);
  const main = document.querySelector("main")!;
  guardPresses(window);
  guardScreenClicks(main);
  trackVisibility();
  // WebKit can match :focus-visible on the first button after a pointer opens a dialog (247416).
  let keyTarget: WeakRef<EventTarget> | undefined;
  const keyboardFocus = () => {
    keyTarget = undefined;
    document.body.removeAttribute("data-pointer");
  };
  document.addEventListener(
    "pointerdown",
    () => {
      keyTarget = undefined;
      document.body.toggleAttribute("data-pointer", true);
    },
    true,
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (
        !document.body.hasAttribute("data-pointer") ||
        event.isComposing ||
        event.getModifierState(event.key)
      )
        return;
      const { target } = event;
      // Editing or copying can keep focus, even if the field is mounted again.
      if (
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        (target instanceof HTMLElement && target.matches(":read-write"))
      ) {
        if (target) keyTarget ??= new WeakRef(target);
      } else keyboardFocus();
    },
    true,
  );
  document.addEventListener(
    "focusin",
    (event) => {
      if (keyTarget && keyTarget.deref() !== event.target) keyboardFocus();
    },
    true,
  );
  const updates = updater(screen(main, version));
  const drafts = feedback(main, version);
  const conversations = new Map<string, Draft>();
  const notes = correctionDrafts();
  const title = document.querySelector("header")!;
  let selected = currentConnection(profiles, lastConnection)?.profileId;
  const remember = rememberConnection(selected);
  const { numbers, refresh: numberSessions } = sessionNumbers();
  let roster: Roster & Snapshot = { agents: [], lost: [], ready: [], reviews: [] };
  let active: ReturnType<typeof inbox> | undefined;
  let drawRail: (() => void) | undefined;
  const updatePermissions = () =>
    main.querySelector(".catalog")?.dispatchEvent(new Event("accesses"));
  let updateSettings: ReturnType<typeof preferences> | undefined;
  let refreshEditor: ReturnType<typeof editProfile> | undefined;
  function load(panel: HTMLElement, profile?: Profile) {
    drafts.bind(panel);
    panel.querySelector<HTMLButtonElement>(".ver-dock")!.onclick = () => showSettings();
    panel.querySelector<HTMLButtonElement>(".cta-fab.star")!.onclick = () => {
      void window.__TAURI__.core
        .invoke("shell", { action: "repository" })
        .catch(() => console.warn("Could not open GitHub."));
    };
    active?.destroy();
    active = profile
      ? inbox(panel, profile, () => void refresh(), conversations, notes)
      : undefined;
    if (profile)
      updateSettings = preferences(
        panel,
        profile,
        () => active?.preferences(),
        showSettings,
        (retest) => edit(profile, retest),
        () => void refresh(),
      );
    void refresh();
    if (profile) remember(profile.profileId);
  }
  function renderPresence() {
    const p = profiles.find((p) => p.profileId === selected);
    presence(main, roster, numbers, p, (retest) => edit(p, retest));
  }
  const refresh = latest(async () => {
    if (!main.querySelector(".gk")) return;
    const state = (await window.__TAURI__.core.invoke("shell", {
      action: "accesses",
      // The host works more for a window someone can see.
      ...(document.hidden && { hidden: true }),
    })) as Roster & Snapshot & { drafts?: number };
    // A reply can be lost after the host commits a switch. Follow the
    // authoritative directory even when another panel is now open.
    const changed = state.modes?.filter(
      (m) =>
        m.activation &&
        profiles.some((p) => p.profileId === m.profileId && p.activation !== m.activation),
    );
    if (changed?.length) {
      const before = profiles;
      const next = labeled(
        (await window.__TAURI__.core.invoke("shell", { action: "profiles" })) as Profile[],
      );
      if (
        before !== profiles ||
        changed.some(
          (m) => !next.some((p) => p.profileId === m.profileId && p.activation === m.activation),
        )
      )
        return;
      // A deferred Disconnect can finish while someone is editing a connection or model.
      if (main.querySelector(".sheet-host[open] :is(.profile, .model)")) {
        refreshEditor?.(next);
        return;
      }
      roster = state;
      for (const row of next) {
        const index = profiles.findIndex((p) => p.profileId === row.profileId);
        if (index >= 0 && profiles[index].activation !== row.activation) {
          profiles[index].window = undefined;
          profiles[index] = row;
        }
      }
      if (changed.some((m) => m.profileId === selected)) {
        const tab = main.querySelector<HTMLElement>('.pane-tab[aria-selected="true"]');
        const menu = main.querySelector<HTMLElement>("#details:not([hidden])");
        const restore =
          menu?.contains(document.activeElement) || document.activeElement?.matches(".inspect");
        const tabFocused = document.activeElement === tab;
        profiles = next;
        showQueue(false);
        const destination = tab && main.querySelector<HTMLButtonElement>(`#${tab.id}`);
        destination?.click();
        if (tabFocused) destination?.focus();
        if (restore || menu) {
          const trigger = main.querySelector<HTMLButtonElement>(".bar .inspect");
          trigger?.focus();
          if (menu) trigger?.click();
        }
      }
    }
    for (const profile of profiles) updateWindowAccess(profile, state.modes);
    updatePermissions();
    drafts.count(state.drafts ?? 0);
    numberSessions(state.agents, state.reviews);
    roster = state;
    updateSettings?.(state);
    renderPresence();
    drawRail?.();
    await active?.update(state, numbers);
  });
  function links() {
    return cells(
      profiles.map((p) => {
        const current = roster.modes?.find((m) => m.profileId === p.profileId);
        return {
          ...p,
          connected: roster.ready.includes(p.profileId) && !current?.rejected,
          mode: current?.mode,
          auto: roster.automatic?.includes(p.profileId),
          pending: localReviews(roster.reviews, p).filter((r) => !r.startedAt).length,
        };
      }),
      selected,
    );
  }
  main.addEventListener("tagschanged", () => {
    const current = profiles.find((p) => p.profileId === selected);
    // Keep the open grid and folds. Decisions for a previous destination have no mention.
    if (current)
      for (const mark of main.querySelectorAll(".gk .mention"))
        mark.outerHTML = connectionName(current);
    updateSettings?.(roster);
    void refresh();
  });
  follow(() => void refresh());
  void window.__TAURI__.event.listen("ask", () => void active?.ask());
  function showQueue(focus = true) {
    if (!profiles.length) return showConnection(focus);
    delete main.dataset.welcome;
    title.querySelector(".title-actions")?.remove();
    main.innerHTML = `${sidebar}<div class="gk"></div>`;
    const list = main.querySelector<HTMLElement>(".cells")!;
    const panel = main.querySelector<HTMLElement>(".gk")!;
    const current = currentConnection(profiles, selected);
    selected = current?.profileId;
    drawRail = rail(list, profiles, links, () =>
      confirmChange("Changes couldn’t be saved. Try again.", "", "OK", ""),
    );
    drawRail();
    panel.innerHTML = queue(current);
    load(panel, current);
    list.onclick = (event) => {
      if (!(event.target instanceof Element)) return;
      const button = event.target.closest("button");
      const id = button?.closest<HTMLElement>(".cell")?.dataset.profile;
      const profile = profiles.find((p) => p.profileId === id);
      if (!button || !profile) return;
      if (button.matches(".plain")) return edit(profile);
      if (profile.profileId === selected) return;
      void revealTogether(panel, async () => {
        const content = queue(profile);
        return () => {
          panel.innerHTML = content;
          selected = profile.profileId;
          load(panel, profile);
          renderPresence();
          signal(panel.querySelector(".bar .mini-cell"), "destination-light");
          list.querySelector("[aria-current]")?.removeAttribute("aria-current");
          button.setAttribute("aria-current", "true");
        };
      });
    };
    title.insertAdjacentHTML(
      "beforeend",
      `<div class="title-actions">
        <button class="plain setup-link" type="button" disabled>${botIcon}Connect an agent</button>
        <button type="button" class="plain app-settings" aria-label="Settings" title="Settings">${gearIcon}<span>Settings</span></button>
      </div>`,
    );
    const settings = title.querySelector<HTMLButtonElement>(".app-settings")!;
    settings.onclick = () => {
      settings.focus({ preventScroll: true });
      showSettings();
    };
    const opener = title.querySelector<HTMLButtonElement>(".setup-link")!;
    opener.onclick = async () => {
      if (!(await allowSetup())) return;
      const { state } = await serviceStatus();
      if (
        !opener.isConnected ||
        opener.disabled ||
        menuBlocked() ||
        main.querySelector(".sheet-host[open]")
      )
        return;
      opener.focus({ preventScroll: true });
      if (!canManageAgents(state)) return showSettings();
      const profile = profiles.find((p) => p.profileId === selected);
      if (profile?.settings.setupStep) return startWelcome(profile, profile.settings.setupStep);
      showSettings("connect");
    };
    renderPresence();
    const add = main.querySelector<HTMLButtonElement>(".add button")!;
    add.onclick = () => showConnection(true);
    if (focus) (list.querySelector<HTMLElement>("[aria-current]") ?? add).focus();
  }
  function page() {
    if (!profiles.length) return main;
    const open = main.querySelector<HTMLDialogElement>(":scope > .sheet-host");
    if (open) return open;
    const dialog = document.createElement("dialog");
    dialog.className = "sheet-host";
    dialog.setAttribute("aria-labelledby", "heading");
    const cancel = (event: Event) => {
      event.preventDefault();
      if (!dialog.inert && !dialog.querySelector("[inert]:not(.catalog.tables > .flowbody)"))
        dismiss(dialog);
    };
    dialog.oncancel = cancel;
    // A second native cancel can be non-cancelable. Each Escape goes back just one page.
    dialog.onkeydown = (event) => {
      if (event.key !== "Escape" || !dialog.querySelector(".welcome") || event.defaultPrevented)
        return;
      const target = event.target;
      if (target instanceof HTMLInputElement && target.type === "search" && target.value) return;
      event.stopPropagation();
      if (event.repeat) event.preventDefault();
      else cancel(event);
    };
    guardScreenClicks(dialog);
    observePages(dialog);
    main.prepend(dialog);
    showSheet(dialog);
    return dialog;
  }
  function dismiss(root: HTMLElement) {
    (
      root.querySelector<HTMLButtonElement>(".welcome .draft .commit .plain") ??
      root.querySelector<HTMLButtonElement>(".profile .cancel, .back, .close")
    )?.click();
  }
  function closePage() {
    if (!profiles.length) return showConnection(true);
    const dialog = main.querySelector<HTMLDialogElement>(":scope > .sheet-host");
    dialog?.close();
    dialog?.remove();
    if (document.activeElement === document.body)
      title.querySelector<HTMLElement>(".setup-link:enabled, .app-settings")?.focus();
  }
  function routes(
    main: HTMLElement,
    current: Profile | undefined,
    back: () => void,
    returnTo?: Back,
  ) {
    const connect = (top?: number) => {
      if (!current) return showConnection(true);
      const previous =
        top === undefined
          ? undefined
          : () => {
              if (main.isConnected) showAgents(top);
            };
      void setup(main, current, back, previous)
        .then((opened) => {
          if (!opened) (previous ?? back)();
        })
        .catch(previous ?? back);
    };
    const agents = () => showAgents();
    const showAgents = (top?: number) =>
      accesses(
        main,
        profiles,
        connect,
        back,
        settings,
        decision,
        permissions,
        numbers,
        returnTo,
        top,
      );
    const settings = () =>
      service(main, version, agents, back, decision, permissions, false, returnTo);
    const askConnect = connectAgent(main, (resume) =>
      routes(main, current, back, { label: "Ask your agent", go: resume }).settings(),
    );
    const decision = () => void models(main, settings, agents, back, permissions, returnTo);
    const permissions = () => showPermissions(false);
    const showPermissions = (direct: boolean, origin = returnTo, next?: () => void) =>
      permissionSettings(
        main,
        profiles,
        settings,
        agents,
        decision,
        back,
        askConnect,
        current,
        origin,
        direct,
        next,
      );
    return { connect, agents, settings, decision, permissions, askConnect, showPermissions };
  }
  function showSettings(tab = "settings", restore?: () => void) {
    if (menuBlocked() || document.querySelector(".sheet-host[open], .flow:not(.engine-list)"))
      return;
    const current = profiles.find((p) => p.profileId === selected);
    const host = page();
    const back = () => {
      closePage();
      updateSettings?.();
      void refresh();
    };
    const { connect, agents, decision, permissions, showPermissions } = routes(
      host,
      current,
      back,
      restore && {
        label: "Settings",
        go: () => {
          back();
          restore();
        },
      },
    );
    if (tab === "connect") connect();
    else if (tab === "agents") agents();
    else if (tab === "models") decision();
    else if (tab === "tables" && current) showPermissions(true);
    else service(host, version, agents, back, decision, permissions, tab === "restart");
  }
  main.addEventListener("editconnection", (event) => {
    const profile = (event as CustomEvent<Profile>).detail;
    if (!profiles.includes(profile)) return;
    const tab = main.querySelector<HTMLElement>('.pane-tab[aria-selected="true"]')?.id;
    const host = page();
    const previous = host.querySelector(".catalog");
    refreshEditor = editProfile(
      host,
      profile,
      (saved) => {
        refreshEditor = undefined;
        const updated = saved?.profiles.find(
          (p) =>
            p.profileId === profile.profileId &&
            p.activation === profile.activation &&
            p.destinationRevision === profile.destinationRevision,
        );
        if (previous && (!saved || updated)) {
          if (updated) Object.assign(profile, updated, { window: undefined });
          host.replaceChildren(previous);
          updatePermissions();
          host.querySelector<HTMLElement>(".connect")?.focus();
          void refresh();
          return;
        }
        finishEdit(saved, true);
        if (saved && tab && saved.profileId === profile.profileId)
          main.querySelector<HTMLButtonElement>(`#${tab}`)?.click();
      },
      profiles,
    );
  });
  function edit(profile?: Profile, retest = false) {
    const close = (saved?: Directory) => finishEdit(saved, !!profile);
    refreshEditor = editProfile(page(), profile, close, profiles, undefined, undefined, retest);
  }
  function finishEdit(saved?: Directory, editing = false) {
    refreshEditor = undefined;
    if (!saved) {
      closePage();
      void refresh();
      return;
    }
    const before = profiles;
    profiles = labeled(saved.profiles);
    selected = saved.profileId ?? selected;
    showQueue(false);
    notes.prune(profiles.flatMap((p) => localReviews(roster.reviews, p)));
    if (editing) return;
    const additions = newConnections(before, profiles);
    const created = additions.find((p) => p.profileId === saved.profileId);
    if (!created) return;
    // Keep the first connection's four screens together after individual import choices.
    const first = firstConnection(before.length, editing, saved);
    const pending = additions.filter((p) => !first || p !== created);
    const next = () => {
      const profile = pending.shift();
      if (profile) return chooseSchema(page(), profile, closePage, next);
      if (first) return startWelcome(created, 1);
      void refresh();
      closePage();
    };
    next();
  }
  function startWelcome(profile: Profile, step: 1 | 2 | 3) {
    const host = page();
    const { showPermissions, settings } = routes(host, profile, closePage);
    welcome(
      host,
      profile,
      closePage,
      (go, next) => showPermissions(true, { label: "Permissions", go }, next),
      () => !!roster.automatic?.includes(profile.profileId),
      settings,
      step,
      () => void refresh(),
    );
  }
  function showConnection(focus = false) {
    if (!profiles.length) {
      active?.destroy();
      active = undefined;
      drawRail = undefined;
      title.querySelector(".title-actions")?.remove();
    }
    const main = page();
    main.innerHTML = connection;
    const close = main.querySelector("button")!;
    close.onclick = closePage;
    const next = main.querySelector<HTMLButtonElement>(".btn")!;
    const request = main.querySelector<HTMLButtonElement>(".more-data")!;
    request.onclick = () => drafts.requestDatabase(request);
    const chooser = main.firstElementChild!;
    next.onclick = () =>
      editProfile(main, undefined, finishEdit, profiles, undefined, {
        label: "Database type",
        go: () => {
          main.replaceChildren(chooser);
          next.focus();
        },
      });
    if (!profiles.length) close.remove();
    if (focus) (profiles.length ? close : next).focus();
    void offerImport(main, profiles, finishEdit);
  }
  if (profiles.length) showQueue(false);
  else {
    main.dataset.welcome = "";
    signal(main, "dawn");
    showConnection();
  }
  async function desktop({ payload }: { payload: string }) {
    if (payload === "quit") {
      if (document.querySelector("dialog.quit[open]")) return;
      const answer = confirmChange(
        "Quit while a query runs?",
        "The query may keep running. Your agent may never receive the result.",
        "Quit",
        "Keep open",
      );
      document.querySelector("body > dialog.confirm-change:last-of-type")?.classList.add("quit");
      if (await answer)
        await window.__TAURI__.core.invoke("shell", { action: "quit", confirmed: true });
      return;
    }
    if (payload === "update") return void updates.present().catch(() => {});
    if (menuBlocked()) return;
    if (payload === "about") return about(version);
    if (payload === "checkUpdate") return void updates.check();
    const leave = menuExit(main);
    if (!leave) return;
    if ((payload === "connect" || payload === "agents") && !(await allowSetup())) return;
    // A notification adds the request it is about.
    const [name, request] = payload.split(" ");
    if (name === "queue") {
      const state = (await window.__TAURI__.core.invoke("shell", {
        action: "accesses",
      })) as Snapshot;
      const next = state.reviews.find((r) => !r.startedAt && (!request || r.id === request));
      if ((request && !next) || !leave() || main.querySelector(".flow")) return;
      const profileId = next?.profileId ?? selected;
      if (!active || profileId !== selected) {
        if (active?.hasDraft()) return;
        selected = profileId;
        showQueue(false);
      }
      active?.queue(request);
      return;
    }
    if (
      payload === "settings" ||
      payload === "restart" ||
      payload === "connect" ||
      payload === "agents"
    ) {
      const { state } = await serviceStatus();
      if (leave()) showSettings(canManageAgents(state) ? payload : "settings");
    }
  }
  void window.__TAURI__.event.listen("desktop", desktop);
  void serviceStatus().then(({ state }) => {
    if (state === "busy" || state === "unavailable" || state === "permission") showSettings();
  });
  if (import.meta.env.MODE !== "proof")
    void updates.present().catch(() => console.error("Could not read the update state"));
  document.addEventListener("keydown", (event) => {
    if (event.metaKey && event.key === ",") {
      event.preventDefault();
      if (main.querySelector(".preferences[open]")) return void desktop({ payload: "settings" });
      return showSettings();
    }
    if (
      event.key !== "Escape" ||
      document.querySelector("dialog[open], [inert]:not(#inbox *, .catalog.tables > .flowbody)")
    )
      return;
    if (main.querySelector(".sheet")) dismiss(main);
    else if (main.querySelector("aside")?.contains(document.activeElement)) {
      const back = main.querySelector<HTMLElement>(".pane-back");
      if (back?.offsetWidth) back.focus();
      else main.querySelector<HTMLElement>('.pane-tab[aria-selected="true"]')?.focus();
    } else active?.escape();
  });
}

async function start() {
  registerEngines({ postgresql: pgEngine });
  await revealTogether(document.body, async () => {
    const [{ version }, profiles, status] = await Promise.all([
      window.__TAURI__.core.invoke("shell", { action: "version" }) as Promise<{
        version: string;
      }>,
      window.__TAURI__.core.invoke("shell", { action: "profiles" }) as Promise<Profile[]>,
      serviceStatus().catch(() => undefined),
      controls(),
      loadPgParser(wasmBytes),
      Promise.allSettled([
        document.fonts.load('13px "Gatekeeper Geist"'),
        document.fonts.load('12px "Gatekeeper Geist Mono"'),
      ]),
      import.meta.env.MODE === "proof"
        ? import("./proof").then(({ captureLoader }) => captureLoader())
        : undefined,
    ]);
    if (typeof version !== "string") throw Error("missing build version");
    setFirstTab(!!status?.askFirst, status?.tabOrder);
    return () => mount(version, labeled(profiles), status?.lastConnection);
  });
  if (import.meta.env.MODE === "proof") await (await import("./proof")).prove();
}
void start();
