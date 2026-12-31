import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_IMAGE_BYTES } from "../api";
import { errorMessage, fail, ok, type Result } from "../config";
import { MAX_REQUEST_IMAGES, saveImage } from "../core/images";
import { overSsh, type Env } from "./components";

export type Pasted = { kind: "images"; ids: string[] } | { kind: "text"; note: string | null };
type Place = "file" | "missing" | "other";

export const ELSEWHERE = "that file is on your own computer, not on this one. in rex, open this machine with `rex split --host <name>` and paste again.";
const EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const MAX_TEXT = 32_768;
const READ_MS = 5000;
const LOOKS_LIKE_PATHS = /^["']?(?:\/|~\/|file:\/\/)[\s\S]*\.(?:png|jpe?g|gif|webp)["']?$/i;
const WORD = /(?:\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|[^ \n"'\\])+/g;
const QUOTED = /\\([\s\S])|"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'/g;
const PERSONAL = /^\/(?:(?:Users|home)\/[^/]+|(?:private\/)?(?:var\/folders|var\/tmp|tmp))\//;

const trimmed = (text: string): string => text.replace(/^[ \n]+|[ \n]+$/g, "");

const unquoted = (word: string): string => word.replace(QUOTED, (_all: string, escaped: string | undefined, double: string | undefined, single: string | undefined) =>
  escaped ?? double?.replace(/\\(["\\$`])/g, "$1") ?? single ?? "");

function fromUrl(url: string): string | null {
  try { return fileURLToPath(url); } catch { return null; }
}

function imagePath(name: string): string | null {
  const path = /^file:\/\//i.test(name) ? fromUrl(name) : name.startsWith("~/") ? `${homedir()}${name.slice(1)}` : name;
  return path?.startsWith("/") === true && EXTENSIONS.has(extname(path).toLowerCase()) ? path : null;
}

function allPaths(names: string[]): string[] | null {
  const found = names.map(imagePath).filter(path => path !== null);
  return found.length > 0 && found.length === names.length && found.length <= MAX_REQUEST_IMAGES ? found : null;
}

export function pastedPaths(pasted: string): string[][] {
  const text = trimmed(pasted);
  if (text.length > MAX_TEXT || !LOOKS_LIKE_PATHS.test(text)) return [];
  const words = trimmed(text.replace(WORD, "")).length > 0 ? null : allPaths((text.match(WORD) ?? []).map(unquoted));
  const lines = allPaths(text.split("\n").map(trimmed).filter(line => line.length > 0));
  return [words, lines].filter(paths => paths !== null);
}

async function placeOf(path: string): Promise<Place> {
  try { return (await lstat(path)).isFile() ? "file" : "other"; }
  catch (error) { return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR") ? "missing" : "other"; }
}

async function imageBytes(path: string): Promise<Result<Uint8Array>> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const found = await file.stat();
    if (!found.isFile()) return fail("not a regular file");
    if (found.size > MAX_IMAGE_BYTES) return fail("image must be nonempty and at most 64 mib.");
    return ok(await file.readFile());
  } finally { await file.close(); }
}

async function saveAll(conversation: string, paths: string[]): Promise<Pasted> {
  const ids: string[] = [];
  for (const path of paths) {
    const bytes = await imageBytes(path);
    const saved = bytes.ok ? await saveImage(conversation, bytes.data) : bytes;
    if (!saved.ok) return { kind: "text", note: `pasted as text: ${saved.error}` };
    ids.push(saved.data);
  }
  return { kind: "images", ids };
}

async function readAny(conversation: string, readings: string[][], env: Env): Promise<Pasted> {
  let elsewhere = false;
  for (const paths of readings) {
    const places = await Promise.all(paths.map(placeOf));
    if (places.every(place => place === "file")) return saveAll(conversation, paths);
    elsewhere ||= paths.some((path, i) => places[i] === "missing" && PERSONAL.test(path) && !path.startsWith(`${homedir()}/`));
  }
  return { kind: "text", note: elsewhere && overSsh(env) ? ELSEWHERE : null };
}

export async function readPasted(conversation: string, readings: string[][], env: Env): Promise<Pasted> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Pasted>(resolve => { timer = setTimeout(() => { resolve({ kind: "text", note: "pasted as text: reading the image took too long" }); }, READ_MS); });
  try { return await Promise.race([readAny(conversation, readings, env), late]); }
  catch (error) { return { kind: "text", note: `pasted as text: ${errorMessage(error)}` }; }
  finally { clearTimeout(timer); }
}
