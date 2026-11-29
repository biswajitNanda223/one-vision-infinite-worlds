import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface HttpGitServer {
  /** e.g. http://127.0.0.1:PORT/origin.git */
  url: (repo: string) => string;
  /** Every Authorization header value the server received (to prove what was sent). */
  seenAuth: (string | undefined)[];
  /** Requests rejected for missing/wrong credentials. */
  rejected: number;
  close(): void;
}

/**
 * A real Git smart-HTTP server: `git http-backend` (CGI) behind HTTP Basic auth. It lets tests
 * prove that credentials are sent to the right origin, that anonymous access fails, and that the
 * token never ends up in the repository config.
 */
export async function startHttpGitServer(
  projectRoot: string,
  expected: { username: string; token: string },
): Promise<HttpGitServer> {
  const want = `Basic ${Buffer.from(`${expected.username}:${expected.token}`).toString("base64")}`;
  const state = { seenAuth: [] as (string | undefined)[], rejected: 0 };
  const server = createServer((req, res) => {
    state.seenAuth.push(req.headers.authorization);
    if (req.headers.authorization !== want) {
      state.rejected++;
      res.writeHead(401, { "www-authenticate": 'Basic realm="git"' });
      res.end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://x");
    const cgi = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env["PATH"] ?? "",
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_HTTP_MAX_REQUEST_BUFFER: "100M",
        REQUEST_METHOD: req.method ?? "GET",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        CONTENT_LENGTH: "",
        REMOTE_USER: expected.username,
        REMOTE_ADDR: "127.0.0.1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
        HTTP_GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
      },
    });
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      // CONTENT_LENGTH must match the body we feed the CGI.
      cgi.stdin.end(Buffer.concat(chunks));
    });
    const out: Buffer[] = [];
    cgi.stdout.on("data", (c: Buffer) => out.push(c));
    cgi.on("close", () => {
      const raw = Buffer.concat(out);
      const split = raw.indexOf("\r\n\r\n");
      const headerText = raw.subarray(0, split < 0 ? 0 : split).toString("utf8");
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of headerText.split("\r\n").filter(Boolean)) {
        const i = line.indexOf(":");
        const k = line.slice(0, i).toLowerCase();
        const v = line.slice(i + 1).trim();
        if (k === "status") status = Number.parseInt(v, 10);
        else headers[k] = v;
      }
      res.writeHead(status, headers);
      res.end(raw.subarray(split < 0 ? 0 : split + 4));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: (repo) => `http://127.0.0.1:${port}/${repo}`,
    get seenAuth() {
      return state.seenAuth;
    },
    get rejected() {
      return state.rejected;
    },
    close: () => server.close(),
  } as HttpGitServer;
}
