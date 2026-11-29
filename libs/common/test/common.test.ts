import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError, ManualClock, newId } from "../src/index.ts";

test("AppError maps codes to HTTP statuses", () => {
  assert.equal(new AppError("CONFLICT", "x").httpStatus, 409);
  assert.equal(new AppError("NOT_FOUND", "x").httpStatus, 404);
});

test("ManualClock advances only when told to", () => {
  const clock = new ManualClock(10);
  assert.equal(clock.now(), 10);
  clock.advance(5);
  assert.equal(clock.now(), 15);
});

test("newId is prefixed and unique", () => {
  const a = newId("bkg");
  assert.match(a, /^bkg_[0-9a-f-]{36}$/);
  assert.notEqual(a, newId("bkg"));
});
