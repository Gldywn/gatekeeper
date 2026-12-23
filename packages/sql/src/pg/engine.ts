import type { SqlEngine } from "../engine";
import { classifyPg } from "./classify";
import { receiptPg, tableOpsPg, tablesPg } from "./inspect";
import { loadPg } from "./load";
import { outputPg } from "./output";
import { lexPg, scanPg } from "./parse";

export const pgEngine: SqlEngine = {
  classify: classifyPg,
  tables: tablesPg,
  tableOps: tableOpsPg,
  receipt: receiptPg,
  output: outputPg,
  load: loadPg,
  scan: scanPg,
  lex: lexPg,
};
