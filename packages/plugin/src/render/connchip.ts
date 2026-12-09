import { escapeHtml } from "../html";
import { dbCylinderIcon } from "../icons";

// Shared by the header chip and the audit-trail head so the two can never drift. Only the
// header is live: its database glyph shows the check and opens the #connPop popover, and
// the header sets its aria-label from the check state.
export function connChipInner(
  conn: { name: string; dialect: string; path: string },
  live = false,
): string {
  const path = conn.path.trim();
  const db = live
    ? '<span class="chip-db" tabindex="0" role="img" aria-label="Database check" aria-describedby="connPop">'
    : '<span class="chip-db" aria-hidden="true">';
  // The dialect tag gives way first when the chip runs short of room (see .chip-tail), so the
  // name carries the dialect as its title too.
  return (
    `${db}${dbCylinderIcon}</span>` +
    `<span class="chip-name" title="${escapeHtml(conn.dialect)}">${escapeHtml(conn.name)}</span>` +
    `<span class="chip-tail"><span class="badge">${escapeHtml(conn.dialect)}</span>` +
    (path ? `<span class="chip-path">${escapeHtml(path)}</span>` : "") +
    "</span>"
  );
}
