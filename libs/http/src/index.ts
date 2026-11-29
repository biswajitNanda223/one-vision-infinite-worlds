import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { AppError, nullLogger } from "@ovw/common";
import type { Logger } from "@ovw/common";

export interface RequestContext {
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  headers: IncomingMessage["headers"];
}

export interface Reply {
  status?: number;
  body: unknown;
  /** When set (e.g. "text/plain"), `body` must be a string and is sent verbatim, not as JSON. */
  contentType?: string;
}

export type Handler = (ctx: RequestContext) => Promise<Reply> | Reply;

interface Route {
  method: string;
  segments: string[];
  handler: Handler;
}

/** Tiny router: `/shows/:id/seats`. No framework, no deps. */
export class Router {
  private readonly routes: Route[] = [];

  add(method: string, path: string, handler: Handler): this {
    this.routes.push({ method, segments: path.split("/").filter(Boolean), handler });
    return this;
  }
  get(path: string, h: Handler): this {
    return this.add("GET", path, h);
  }
  post(path: string, h: Handler): this {
    return this.add("POST", path, h);
  }
  delete(path: string, h: Handler): this {
    return this.add("DELETE", path, h);
  }

  match(
    method: string,
    pathname: string,
  ): { handler: Handler; params: Record<string, string> } | undefined {
    const parts = pathname.split("/").filter(Boolean);
    for (const route of this.routes) {
      if (route.method !== method || route.segments.length !== parts.length) continue;
      const params: Record<string, string> = {};
      const ok = route.segments.every((seg, i) => {
        const part = parts[i] as string;
        if (seg.startsWith(":")) {
          params[seg.slice(1)] = decodeURIComponent(part);
          return true;
        }
        return seg === part;
      });
      if (ok) return { handler: route.handler, params };
    }
    return undefined;
  }
}

const MAX_BODY_BYTES = 1_000_000;

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new AppError("INVALID", "body too large");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new AppError("INVALID", "malformed JSON");
  }
}

export function createJsonServer(router: Router, opts: { logger?: Logger } = {}): Server {
  const log = opts.logger ?? nullLogger;
  return createServer((req, res) => {
    void (async () => {
      const startedAt = performance.now();
      let status = 200;
      let payload: unknown;
      let contentType: string | null = null;
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        const hit = router.match(req.method ?? "GET", url.pathname);
        if (!hit) throw new AppError("NOT_FOUND", `${req.method} ${url.pathname}`);
        const reply = await hit.handler({
          params: hit.params,
          query: url.searchParams,
          body: await readJson(req),
          headers: req.headers,
        });
        status = reply.status ?? 200;
        payload = reply.body;
        contentType = reply.contentType ?? null;
      } catch (err) {
        if (err instanceof AppError) {
          status = err.httpStatus;
          payload = { error: { code: err.code, message: err.message } };
        } else {
          log.error("unhandled error", {
            method: req.method,
            url: req.url,
            err: err instanceof Error ? (err.stack ?? err.message) : String(err),
          });
          status = 500;
          payload = { error: { code: "INTERNAL", message: "internal error" } };
        }
      }
      if (contentType !== null && typeof payload === "string") {
        res.writeHead(status, { "content-type": contentType });
        res.end(payload);
      } else {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      }
      log.info("request", {
        method: req.method,
        path: (req.url ?? "").split("?")[0],
        status,
        ms: Math.round((performance.now() - startedAt) * 10) / 10,
      });
    })();
  });
}

/** Narrowing helpers so handlers validate input without a schema lib. */
export function requireString(obj: unknown, key: string): string {
  const v = (obj as Record<string, unknown> | undefined)?.[key];
  if (typeof v !== "string" || v === "")
    throw new AppError("INVALID", `${key} is required`);
  return v;
}

export function requireNumber(obj: unknown, key: string): number {
  const v = (obj as Record<string, unknown> | undefined)?.[key];
  if (typeof v !== "number" || !Number.isFinite(v))
    throw new AppError("INVALID", `${key} must be a number`);
  return v;
}

export function requireStringArray(obj: unknown, key: string): string[] {
  const v = (obj as Record<string, unknown> | undefined)?.[key];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new AppError("INVALID", `${key} must be an array of strings`);
  }
  return v as string[];
}

export function requireHeader(ctx: RequestContext, name: string): string {
  const v = ctx.headers[name];
  if (typeof v !== "string" || v === "")
    throw new AppError("INVALID", `header ${name} is required`);
  return v;
}
