import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { AppError } from "@ovw/common";
import { createJsonServer, requireString, Router } from "../src/index.ts";

test("routes params/body, maps AppError to status, hides unknown errors", async () => {
  const router = new Router()
    .get("/echo/:id", (c) => ({ body: { id: c.params["id"] } }))
    .post("/make", (c) => ({
      status: 201,
      body: { name: requireString(c.body, "name") },
    }))
    .get("/conflict", () => {
      throw new AppError("CONFLICT", "nope");
    })
    .get("/boom", () => {
      throw new Error("secret internals");
    });
  const server = createJsonServer(router);
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.deepEqual(await (await fetch(`${base}/echo/a%20b`)).json(), { id: "a b" });
    const created = await fetch(`${base}/make`, {
      method: "POST",
      body: JSON.stringify({ name: "x" }),
    });
    assert.equal(created.status, 201);
    assert.equal(
      (await fetch(`${base}/make`, { method: "POST", body: "{bad" })).status,
      400,
    );
    assert.equal((await fetch(`${base}/conflict`)).status, 409);
    assert.equal((await fetch(`${base}/missing`)).status, 404);
    const boom = await fetch(`${base}/boom`);
    assert.equal(boom.status, 500);
    assert.ok(!(await boom.text()).includes("secret"));
  } finally {
    server.close();
  }
});
