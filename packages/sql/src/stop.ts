// A stop note, "Stop requested by <who>. The query then ended with: <error>", split back into
// the stop line a human reads and the message the query ended with. It proves a stop was
// requested, not that it took effect.
export function parseStopNote(note: string): { stop: string; message: string } | null {
  const m = /^Stop requested by (.+?)\. The query then ended with: ([\s\S]*)$/.exec(note);
  if (!m) return null;
  const operator = /^the operator after (.+)$/.exec(m[1]);
  const limit = /^auto-stop (.+)$/.exec(m[1]);
  const stop = operator
    ? `Stop requested by you after ${operator[1]}.`
    : limit
      ? `Auto-stop requested ${limit[1]}.`
      : `Stop requested by ${m[1]}.`;
  return { stop, message: m[2] };
}
