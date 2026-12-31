import { fail } from "../../config";

const REFUSED = "orca refused this start: ";

export const refuse = (why: string): { ok: false; error: string } => fail(`${REFUSED}${why}`);
export const wasRefused = (error: string): boolean => error.includes(REFUSED);
