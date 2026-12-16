import { checkIcon, dbCylinderIcon, xIcon } from "../../plugin/src/icons";

function engine(name: string, selected = false) {
  return `<div class="engine">${dbCylinderIcon}<b>${name}</b>${selected ? checkIcon : "<span>Coming soon</span>"}</div>`;
}

export const connection = `<section class="sheet" aria-labelledby="add">
  <div class="panel-head"><span class="panel-head-ico">${dbCylinderIcon}</span>
    <span class="panel-title" id="add">Add connection</span>
    <button class="plain" aria-label="Close" type="button">${xIcon}</button>
  </div>
  <h2>Database type</h2>
  <div class="engines">${engine("PostgreSQL", true)}${engine("MySQL")}${engine("SQLite")}</div>
  <footer><button type="button" class="btn approve write" disabled>Continue</button></footer>
</section>`;
