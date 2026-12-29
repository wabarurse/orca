import { fail, ok, type Result } from "../../config";

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

export function serverAddress(typed: string, label: string, example: string): Result<string> {
  if (!URL.canParse(typed)) return fail(`not a web address: ${typed} (for example ${example})`);
  const parsed = new URL(typed);
  const loopback = LOOPBACK.includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) return fail(`the ${label} address must be https (http is allowed for localhost, 127.0.0.1 and [::1])`);
  if (parsed.username !== "" || parsed.password !== "") return fail(`the ${label} address must not contain a user name or password`);
  if (parsed.search !== "" || parsed.hash !== "") return fail(`the ${label} address must not contain a query or fragment`);
  return ok(`${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`);
}
