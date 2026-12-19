import { checkIcon, dbCylinderIcon, xIcon } from "../../plugin/src/icons";
import { brand } from "./appearance";
import postgresql from "./assets/postgresql.svg";
import sqlite from "./assets/sqlite.svg";

function engine(name: string, logo?: string, selected = false) {
  const icon = logo ? `<img alt="" src="${logo}">` : dbCylinderIcon;
  return `<div class="engine">${icon}<b>${name}</b>${selected ? checkIcon : "<span>Coming soon</span>"}</div>`;
}

export const connection = `<section class="sheet flow engine-list" aria-labelledby="add">
  <div class="panel-head">${brand}
    <span class="panel-title" id="add">Add connection</span>
    <button class="plain close" aria-label="Close" type="button">${xIcon}</button>
  </div>
  <h2>Database type</h2>
  <div class="engines">${engine("PostgreSQL", postgresql, true)}${engine("MySQL")}${engine("SQLite", sqlite)}
  <footer><button type="button" class="btn approve write">Continue</button></footer></div>
</section>`;
