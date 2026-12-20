import type { BuildIdentity } from "@gatekeeper/shared";
import { escapeHtml } from "../html";
import {
  alertTriangleIcon,
  arrowUpCircleIcon,
  checkIcon,
  externalLinkIcon,
  gitBranchIcon,
  helpCircleIcon,
} from "../icons";
import type { VersionDock, VersionRow, VersionStatus } from "../version";

export const VERSION_MISMATCH = "Gatekeeper version mismatch.";

function value(r: VersionRow): string {
  if (r.kind === "unknown") return `<span class="ver none">unknown</span>`;
  if (r.kind === "dev") {
    const sha = r.sha ? `<span class="ver">${escapeHtml(r.sha)}</span>` : "";
    return `<span class="set-ex reads">dev</span>${sha}`;
  }
  return `<span class="ver">${escapeHtml(r.version)}</span>`;
}

function status(icon: string, text: string, cls = ""): string {
  return `<span class="set-desc ver-status${cls ? ` ${cls}` : ""}">${icon}<span>${text}</span></span>`;
}

const ADVICE: Record<
  "Plugin" | "Server",
  { peer: string; fix: string; restart: string; note?: string }
> = {
  Plugin: {
    peer: "server",
    fix: "Update the plugin in Beekeeper Studio.",
    restart: "Beekeeper Studio",
  },
  Server: {
    peer: "plugin",
    fix: "Update it if its version is pinned.",
    restart: "your agent sessions",
    // pnpm waits a day before it resolves a new version and can reuse its cache for another
    // (docs/INSTALL.md, Updating), so a restart alone may not bring the update yet.
    note: "With pnpm dlx, the update can take up to two days.",
  },
};

function advice(name: "Plugin" | "Server", r: Extract<VersionRow, { kind: "behind" }>): string {
  const { peer, fix, restart, note } = ADVICE[name];
  const lead =
    r.tone === "warn"
      ? `Older than the ${peer} (${escapeHtml(r.peer)}).`
      : `Gatekeeper <span class="ver-new">${escapeHtml(r.latest)}</span> is available.`;
  return `${status(r.tone === "warn" ? alertTriangleIcon : arrowUpCircleIcon, `${lead} ${fix}`)}
              <span class="ver-then">Then restart ${restart}.</span>${
                note ? `\n              <span class="set-note ver-note">${note}</span>` : ""
              }`;
}

function rowHtml(name: "Plugin" | "Server", r: VersionRow): string {
  let detail = "";
  if (r.kind === "ok") detail = status(checkIcon, "Up to date", "ok");
  else if (r.kind === "unknown")
    detail = status(helpCircleIcon, "Couldn't determine the version.", "unknown");
  else if (r.kind === "dev" && r.branch) detail = status(gitBranchIcon, escapeHtml(r.branch));
  else if (r.kind === "behind") detail = advice(name, r);
  const tone = r.kind === "behind" ? ` ${r.tone}` : "";
  return `
          <div class="set-row${tone}">
            <div class="set-text">
              <span class="set-name">${name}</span>
              ${detail}
            </div>
            <span class="set-control">${value(r)}</span>
          </div>`;
}

export function versionGroupHtml(s: VersionStatus): string {
  return `
          <div class="set-group-head with-link">
            <span class="set-group-name">Version</span>
            <button class="pair-link" type="button" data-releases>Releases on GitHub ${externalLinkIcon}</button>
          </div>
          ${rowHtml("Plugin", s.plugin)}
          ${rowHtml("Server", s.server)}`;
}

function describe(b: BuildIdentity | null): string {
  if (!b) return "unknown";
  if (!b.dev) return b.version;
  const branch = b.dev.branch ? ` (${b.dev.branch})` : "";
  return `dev${b.dev.sha ? ` ${b.dev.sha}` : ""}${branch}`;
}

// Plain text for title / aria-label; the caller assigns it, never as HTML. The label replaces
// the corner's own text for a screen reader, so it says what the corner shows.
export function versionDockTitle(
  plugin: BuildIdentity,
  server: BuildIdentity | null,
  dock: VersionDock,
): string {
  const state =
    dock.kind === "update"
      ? ` · Latest ${dock.latest}`
      : dock.kind === "mismatch"
        ? " · Version mismatch"
        : "";
  return `Plugin ${describe(plugin)} · Server ${describe(server)}${state}`;
}

export function versionDockHtml(dock: VersionDock): { cls: string; html: string } {
  switch (dock.kind) {
    case "ok":
      return {
        cls: "ok",
        html: `${checkIcon}<span class="num">${escapeHtml(dock.version)}</span>`,
      };
    case "mismatch":
      return { cls: "warn", html: `${alertTriangleIcon}<span>Version mismatch</span>` };
    case "update":
      return {
        cls: "info",
        html: `${arrowUpCircleIcon}<span class="num">${escapeHtml(dock.latest)}</span>`,
      };
    case "unknown":
      return { cls: "unknown", html: `${helpCircleIcon}<span>Version unknown</span>` };
    case "dev":
      return { cls: "dev", html: `${gitBranchIcon}<span>dev</span>` };
  }
}
