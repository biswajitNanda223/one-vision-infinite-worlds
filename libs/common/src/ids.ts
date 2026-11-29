import { randomUUID } from "node:crypto";

export type IdGenerator = () => string;

/** Prefixed ids (`bkg_…`) make logs and DB rows self-describing. */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}
