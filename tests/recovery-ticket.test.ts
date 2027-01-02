import assert from "node:assert/strict";
import test from "node:test";
import { createRecoveryTicket, recoveryCookieOptions, recoveryOrigin, recoverySecret, verifyRecoveryTicket, RECOVERY_TTL_SECONDS } from "../lib/auth/recovery-ticket";

const user = "11111111-1111-4111-8111-111111111111";
const session = "22222222-2222-4222-8222-222222222222";
const another = "33333333-3333-4333-8333-333333333333";
const secret = Buffer.alloc(32, 7);
const now = 1700000000000;

test("recovery destination requires a configured exact origin", () => {
  assert.equal(recoveryOrigin("https://rankpulse.example/"), "https://rankpulse.example");
  assert.equal(recoveryOrigin("http://localhost:3000"), "http://localhost:3000");
  for (const invalid of [undefined, "http://evil.example", "https://good.example@evil.example/path", "https://rankpulse.example/path", "https://rankpulse.example?next=//evil.example", "//evil.example"]) {
    assert.equal(recoveryOrigin(invalid), null);
  }
});
test("recovery ticket is signed, session-bound and time limited", () => {
  const ticket = createRecoveryTicket(secret, user, session, now);
  assert.equal(verifyRecoveryTicket(ticket, secret, user, session, now + 1000), true);
  assert.equal(verifyRecoveryTicket(ticket, secret, another, session, now + 1000), false);
  assert.equal(verifyRecoveryTicket(ticket, secret, user, another, now + 1000), false);
  assert.equal(verifyRecoveryTicket(ticket, secret, user, session, now + RECOVERY_TTL_SECONDS * 1000), false);
  assert.equal(verifyRecoveryTicket(ticket, Buffer.alloc(32, 8), user, session, now), false);
  assert.equal(verifyRecoveryTicket(ticket + "x", secret, user, session, now), false);
  const [payload, signature] = ticket.split(".");
  assert.equal(verifyRecoveryTicket(payload + "." + (signature[0] === "A" ? "B" : "A") + signature.slice(1), secret, user, session, now), false);
});
test("only a canonical 32-byte secret is accepted and cookies stay restricted", () => {
  assert.deepEqual(recoverySecret(secret.toString("base64url")), secret);
  assert.equal(recoverySecret("weak"), null);
  const options = recoveryCookieOptions("https://rankpulse.example");
  assert.equal(options.secure, true);
  assert.equal(options.httpOnly, true);
  assert.equal(options.path, "/reset-password");
  assert.equal(options.sameSite, "lax");
});
