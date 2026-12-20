// Tabulator's dark base theme first, so our token overrides in style.css cascade last.
// The light default bled white through the rows; midnight starts dark, so we only re-tint.
import "tabulator-tables/dist/css/tabulator_midnight.min.css";
import "../../ui/src/style.css";
import { host } from "#host";
import { registerEngines } from "../../sql/src/engine";
import { nspEngine } from "../../sql/src/nsp/engine";
import { pgEngine } from "../../sql/src/pg/engine";
import { loadPgParser } from "../../sql/src/pg/parse";
import { wasmBytes } from "../../sql/src/pg/wasm";
import { Gatekeeper, openMacShowcase } from "./app";

function applyTheme(cssString: string): void {
  const el = document.getElementById("app-theme");
  if (el) {
    el.textContent = `:root { ${cssString} }`;
  }
}

async function bootstrap(): Promise<void> {
  const root = document.querySelector<HTMLDivElement>("#app");
  if (!root) {
    return;
  }
  registerEngines({ postgresql: pgEngine, others: nspEngine });
  if (!(await loadPgParser(wasmBytes))) {
    host.log.error("PostgreSQL parser failed to load");
  }
  const app = new Gatekeeper(root, openMacShowcase);
  void app.start();
  try {
    const theme = await host.theme.get();
    applyTheme(theme.css);
    host.on("theme.changed", (next) => applyTheme(next.css));
  } catch (err) {
    host.log.error(err instanceof Error ? err : String(err));
  }
}

void bootstrap();
