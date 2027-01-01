import { useSyncExternalStore } from 'react';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long ago something was, in as few letters as a list has room for. */
export function ago(at: string, now: number) {
  const past = Math.max(0, now - Date.parse(at));
  if (past < MINUTE) return 'now';
  if (past < HOUR) return `${Math.floor(past / MINUTE)}m`;
  if (past < DAY) return `${Math.floor(past / HOUR)}h`;
  if (past < 7 * DAY) return `${Math.floor(past / DAY)}d`;

  return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

const thisMinute = () => Math.floor(Date.now() / MINUTE) * MINUTE;

function eachMinute(changed: () => void) {
  const timer = setInterval(changed, MINUTE / 4);

  return () => clearInterval(timer);
}

/** The time, to the minute, which goes on by itself. */
export const useNow = () => useSyncExternalStore(eachMinute, thisMinute);
