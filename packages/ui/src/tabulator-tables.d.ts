// tabulator-tables@6.5.2 ships no bundled type declarations and @types/tabulator-tables
// is deliberately not installed (no new dependency). This declares just the display-only
// surface render/grid.ts uses; runtime resolves the real ESM module unchanged.
declare module "tabulator-tables" {
  export interface CellComponent {
    getValue(): unknown;
    getField(): string;
    getRow(): RowComponent;
  }

  export interface RowComponent {
    getElement(): HTMLElement;
    getData(): Record<string, unknown>;
    scrollTo(position: "nearest", ifVisible: boolean): Promise<void>;
  }

  export type Formatter = (
    cell: CellComponent,
    formatterParams: Record<string, unknown>,
    onRendered: (callback: () => void) => void,
  ) => string | HTMLElement;

  export type Tooltip =
    | boolean
    | ((
        event: Event,
        cell: CellComponent,
        onRendered: (callback: () => void) => void,
      ) => string | HTMLElement | boolean);

  export interface ColumnDefinition {
    title: string;
    field?: string;
    formatter?: string | Formatter;
    titleFormatter?: Formatter;
    tooltip?: Tooltip;
    cssClass?: string;
    hozAlign?: "left" | "center" | "right";
    headerHozAlign?: "left" | "center" | "right";
    sorter?: string;
    headerSort?: boolean;
    resizable?: boolean;
    frozen?: boolean;
    width?: number;
    minWidth?: number;
  }

  export interface Options {
    data?: Record<string, unknown>[];
    columns?: ColumnDefinition[];
    rowHeader?: ColumnDefinition;
    columnDefaults?: Partial<ColumnDefinition>;
    layout?: "fitData" | "fitColumns" | "fitDataFill" | "fitDataStretch" | "fitDataTable";
    maxHeight?: number | string;
    movableColumns?: boolean;
    nestedFieldSeparator?: string | false;
    pagination?: boolean;
    paginationSize?: number;
    paginationSizeSelector?: number[] | boolean;
    paginationCounter?: string;
    paginationElement?: HTMLElement;
    paginationButtonCount?: number;
    langs?: Record<string, { pagination?: Record<string, string> }>;
  }

  export class Tabulator {
    constructor(selector: string | HTMLElement, options?: Options);
    destroy(): void;
    getPage(): number | false;
    getPageSize(): number | boolean;
    setPage(page: number): Promise<void>;
    getColumns(): {
      getField(): string | undefined;
      getElement(): HTMLElement;
      getWidth(): number;
      setWidth(width: number): void;
    }[];
    getRows(range: "visible" | "display"): RowComponent[];
    redraw(force?: boolean): void;
    on(
      event: "tableBuilt" | "pageLoaded" | "columnMoved" | "renderComplete" | "scrollVertical",
      callback: () => void,
    ): void;
    on(event: "dataSorted", callback: (sorters: unknown, rows: RowComponent[]) => void): void;
    on(
      event: "cellClick" | "cellDblClick",
      callback: (event: MouseEvent, cell: CellComponent) => void,
    ): void;
  }

  export class TabulatorFull extends Tabulator {}
}
