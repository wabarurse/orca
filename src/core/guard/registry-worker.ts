import { claimLaunch } from "./registry";

declare const self: Worker;

self.onmessage = (): void => {
  const claims = Array.from({ length: 10 }, () => claimLaunch("agent", { maxProcesses: 7, maxStartsPerMinute: 100 }, Date.now()));
  self.postMessage(claims.filter(claim => claim.ok).length);
};
