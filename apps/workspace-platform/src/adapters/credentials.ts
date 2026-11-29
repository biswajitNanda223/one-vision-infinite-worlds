import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CredentialProvider } from "../ports.ts";

const REF = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Resolves a credential NAME to a token on the server. Order: file `<secretsDir>/<ref>` (a
 * Kubernetes Secret mounted as files), then env `REPO_TOKEN_<REF>`. Tokens exist only in server
 * memory for the duration of one git command; they are never returned by any API.
 */
export class EnvCredentialProvider implements CredentialProvider {
  private readonly env: NodeJS.ProcessEnv;
  private readonly secretsDir: string | undefined;

  constructor(opts: { env?: NodeJS.ProcessEnv; secretsDir?: string } = {}) {
    this.env = opts.env ?? process.env;
    this.secretsDir = opts.secretsDir;
  }

  async get(ref: string | null): Promise<{ username: string; token: string } | null> {
    if (!ref) return null;
    if (!REF.test(ref)) throw new Error("invalid credential reference");
    const key = ref.toUpperCase().replace(/[^A-Z0-9]/g, "_");
    let token = this.env[`REPO_TOKEN_${key}`];
    if (!token && this.secretsDir)
      token = (await readFile(join(this.secretsDir, ref), "utf8").catch(() => "")).trim();
    if (!token) throw new Error(`no credential configured for "${ref}"`);
    return { username: this.env[`REPO_USER_${key}`] ?? "oauth2", token };
  }
}
