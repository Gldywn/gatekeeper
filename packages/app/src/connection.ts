import { checkIcon, dbCylinderIcon, xIcon } from "../../plugin/src/icons";
import { brand } from "./appearance";

function engine(name: string, selected = false) {
  return `<div class="engine">${dbCylinderIcon}<b>${name}</b>${selected ? checkIcon : "<span>Coming soon</span>"}</div>`;
}

export const connection = `<section class="sheet flow engine-list" aria-labelledby="add">
  <div class="panel-head">${brand}
    <span class="panel-title" id="add">Add connection</span>
    <button class="plain close" aria-label="Close" type="button">${xIcon}</button>
  </div>
  <h2>Database type</h2>
  <div class="engines">${engine("PostgreSQL", true)}${engine("MySQL")}${engine("SQLite")}
  <footer><button type="button" class="btn approve write">Continue</button></footer></div>
</section>`;
