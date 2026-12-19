// Tabulator's dark base theme first, so our token overrides in style.css cascade last.
// The light default bled white through the rows; midnight starts dark, so we only re-tint.
import "tabulator-tables/dist/css/tabulator_midnight.min.css";
import "./style.css";
import { host } from "#host";
import { Gatekeeper, openMacShowcase } from "./app";
import { registerEngines } from "./sql/engine";
import { nspEngine } from "./sql/nsp/engine";
import { pgEngine } from "./sql/pg/engine";
import { loadPgParser } from "./sql/pg/parse";
import { wasmBytes } from "./sql/pg/wasm";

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
