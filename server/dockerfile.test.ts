import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");

const copySources = (dockerfile: string): string[] =>
  dockerfile.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("COPY "))
    .flatMap((line) => line.slice(5).trim().split(/\s+/).filter((part) => !part.startsWith("--")).slice(0, -1));

const filesUnder = (path: string): string[] =>
  statSync(join(root, path)).isDirectory() ? readdirSync(join(root, path)).flatMap((name) => filesUnder(join(path, name))) : [path];

const allowed = (rules: string[], path: string): boolean => {
  let keep = true;
  for (const rule of rules) {
    const negated = rule.startsWith("!");
    if (new Bun.Glob(negated ? rule.slice(1) : rule).match(path)) keep = negated;
  }
  return keep;
};

const rules = read("server/Dockerfile.dockerignore").split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
const sources = copySources(read("server/Dockerfile"));
const copied = sources.flatMap(filesUnder);

describe("server Dockerfile", () => {
  test("every COPY source exists and every file in it passes Dockerfile.dockerignore", () => {
    expect(sources.length).toBeGreaterThan(0);
    expect(copied.filter((path) => !allowed(rules, path))).toEqual([]);
  });

  test("every relative import of a copied module is copied too", () => {
    const missing = copied.filter((path) => path.endsWith(".ts")).flatMap((path) =>
      [...read(path).matchAll(/from "(\.[^"]+)"/g)].map((match) => `${normalize(relative(root, join(root, dirname(path), match[1] ?? "")))}.ts`)
        .filter((target) => !copied.includes(target)).map((target) => `${path} -> ${target}`));
    expect(missing).toEqual([]);
  });
});
