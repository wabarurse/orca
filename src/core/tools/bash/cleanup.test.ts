import { expect, test } from "bun:test";
import { alwaysRuns } from "./cleanup";

test("commands that only read or stop things run while others are held", () => {
  const cases: [string, boolean][] = [
    ["kill 123", true], ["kill -9 -123 456", true], ["kill -s TERM 12", true], ["pkill -P 12", true], ["killall node || true", true],
    ["kill $(lsof -ti :3000)", true], ["lsof -ti :3000 | xargs kill -9", true], ["ps aux | grep node", true], ["kill 1; sleep 2; ps -p 1", true],
    ["docker stop db && docker rm db", true], ["docker compose -f a.yml down", true], ["docker-compose down -v", true], ["tmux kill-session -t x", true],
    ["orca kill", true], ["cat a.txt", true],
    ["bun test", false], ["kill 1; bun test", false], ["kill 1 && bun test", false], ["kill $(bun run pids)", false], ["docker compose up", false], ["docker run x", false],
    ["kill 1 & bun test", false], ["sleep 600", false], ["orca msg hi", false], ["xargs bun test", false], ["", false],
  ];
  expect(cases.filter(([command, wanted]) => alwaysRuns(command) !== wanted)).toEqual([]);
});
