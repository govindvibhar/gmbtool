import assert from "node:assert/strict";
import test from "node:test";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { config } from "../proxy";

test("session refresh matches authenticated pages and their descendants", () => {
  for (const url of [
    "/dashboard",
    "/dashboard/reports",
    "/settings",
    "/settings/profile",
    "/report",
    "/report/123",
    "/report/123?source=dashboard",
    "/login",
    "/signup",
    "/reset-password",
  ]) {
    assert.equal(unstable_doesMiddlewareMatch({ config, url }), true, url);
  }
});

test("session refresh does not match unrelated public pages or lookalike paths", () => {
  for (const url of ["/", "/pricing", "/reporting", "/settings-public", "/api/audits", "/_next/static/app.js"]) {
    assert.equal(unstable_doesMiddlewareMatch({ config, url }), false, url);
  }
});
