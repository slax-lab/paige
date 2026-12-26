export interface Line {
  id: number;
  time: string;
  error: boolean;
  text: string;
}

/** The interface shows at most this number of lines. A complete log has many thousands. */
export const SHOWN = 500;

/** Turns `2026-12-26T08:30:00.000Z ERROR text` into parts with the local time. The newest line comes first. */
export function readLines(log: string, onlyErrors: boolean): Line[] {
  const all = log.split("\n");
  const shown: Line[] = [];
  for (let id = all.length - 1; id >= 0 && shown.length < SHOWN; id--) {
    const [, at, level, text] = /^(\S+Z) (INFO|ERROR) (.*)$/.exec(all[id]) ?? [];
    if (!at || (onlyErrors && level !== "ERROR")) continue;
    const time = new Date(at);
    if (Number.isNaN(time.getTime())) continue;
    shown.push({ id, time: time.toLocaleString(undefined, { hour12: false }), error: level === "ERROR", text });
  }
  return shown;
}
