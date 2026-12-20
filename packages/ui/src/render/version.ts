import { escapeHtml } from "../html";
import {
  alertTriangleIcon,
  arrowUpCircleIcon,
  checkIcon,
  gitBranchIcon,
  helpCircleIcon,
} from "../icons";

export const VERSION_MISMATCH = "Gatekeeper version mismatch.";

export type VersionDock =
  | { kind: "ok"; version: string }
  | { kind: "dev" }
  | { kind: "mismatch" }
  | { kind: "update"; latest: string }
  | { kind: "unknown" };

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
