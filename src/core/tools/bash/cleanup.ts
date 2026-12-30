import { readOnly } from "./readonly";

const FINDS_PIDS = /\$\(\s*(?:lsof|pgrep)\s[^()`$;&|<>]*\)/g;
const STOPS = [
  /^(?:kill|pkill|killall)(?:\s|$)/,
  /^xargs\s+(?:-\S+\s+)*kill(?:\s|$)/,
  /^(?:docker|podman)\s+(?:container\s+)?(?:stop|kill|rm)(?:\s|$)/,
  /^docker(?:-|\s+)compose\s(?:.*\s)?(?:down|stop|kill)(?:\s|$)/,
  /^tmux\s+kill-(?:server|session|window|pane)(?:\s|$)/,
  /^rex\s(?:.*\s)?(?:close|stop|kill)(?:\s|$)/,
  /^orca\s+(?:kill|daemon\s+stop)(?:\s|$)/,
  /^(?:ps|pgrep|lsof|sleep\s+[0-5])(?:\s|$)/,
];

function cleansUp(command: string): boolean {
  const text = command.replace(FINDS_PIDS, "1").replace(/\d?>&\d|[12&]?>\s*\/dev\/null/g, " ").replaceAll("&&", ";");
  if (/[<>`&()]/.test(text)) return false;
  const parts = text.split(/;|\|\||\||\n/).map(part => part.trim()).filter(part => part.length > 0);
  return parts.length > 0 && parts.every(part => part === "true" || readOnly(part) || STOPS.some(stop => stop.test(part)));
}

export const alwaysRuns = (command: string): boolean => readOnly(command) || cleansUp(command);
