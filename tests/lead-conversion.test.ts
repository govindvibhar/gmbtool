import assert from "node:assert/strict";
import { test } from "node:test";
import type { GmbAuditCheck, GmbAuditResult } from "../lib/gmb/audit";
import { buildLeadConversionDrafts } from "../lib/marketing/draft-plan";

type Context = Parameters<typeof buildLeadConversionDrafts>[0];
const day = 86400000;
const now = Date.parse("2027-01-02T12:00:00Z");
const check = (id: GmbAuditCheck["id"], status: GmbAuditCheck["status"]): GmbAuditCheck => ({
  id, status, label: id, weight: 8, severity: "high", evidence: "Fixture", fix: null,
});
const checks = [
  check("primary_category", "issue"),
  check("merchant_voice", "issue"),
  check("description", "review"),
  check("listing_health", "unknown"),
];
const audit: GmbAuditResult = {
  version: 1, score: null, coveragePercent: 25, assessedChecks: 2, totalChecks: 12,
  passedChecks: 0, issueCount: 2, reviewCount: 1, unknownCount: 9, notApplicableCount: 0,
  checks, issues: checks.filter(c => c.status === "issue" || c.status === "review"),
};
const base: Context = {
  now, trialStartedAt: now - day, trialEndsAt: now + 7 * day,
  trialStatus: "active", subscriptionStatus: "not_paid",
  consent: { channel: "email", granted: true, verified: true },
  auditedAt: now - 10000, audit,
};

test("prioritizes confirmed profile findings and spaces draft proposals", () => {
  const drafts = buildLeadConversionDrafts(base);
  assert.deepEqual(drafts.map(d => d.stage), ["audit", "improvement", "upgrade"]);
  assert.deepEqual(drafts.map(d => d.checkId), ["merchant_voice", "primary_category", "merchant_voice"]);
  assert.deepEqual(drafts.map(d => Date.parse(d.proposedAt) - now), [0, 2 * day, 5 * day]);
  assert.ok(drafts.every(d => d.status === "draft" && !d.sent && d.requiresUnsubscribe && d.requiresEligibilityRecheck));
});

test("requires verified, explicit channel-specific consent", () => {
  const cases: Context["consent"][] = [null, { channel: "email", granted: false, verified: true }, { channel: "email", granted: true, verified: false }];
  for (const consent of cases) assert.deepEqual(buildLeadConversionDrafts({ ...base, consent }), []);
});

test("blocks paid customers, unknown eligibility and inactive trial", () => {
  const patches: Partial<Context>[] = [{ subscriptionStatus: "paid" }, { subscriptionStatus: "unknown" }, { trialStatus: "inactive" }, { trialStatus: "unknown" }];
  for (const patch of patches) assert.deepEqual(buildLeadConversionDrafts({ ...base, ...patch }), []);
});

test("does not use review, pass or unknown findings", () => {
  assert.deepEqual(buildLeadConversionDrafts({ ...base, audit: { ...audit, checks: checks.map(c => ({ ...c, status: "review" })) } }), []);
});

test("ignores duplicate check identities", () => {
  assert.deepEqual(buildLeadConversionDrafts({ ...base, audit: { ...audit, checks: [checks[0], checks[0]] } }), []);
});

test("blocks stale audits, expired trials and invalid time intervals", () => {
  for (const patch of [{ auditedAt: now - day - 1 }, { auditedAt: now + 1 }, { trialEndsAt: now }, { trialStartedAt: now }, { now: NaN }]) {
    assert.deepEqual(buildLeadConversionDrafts({ ...base, ...patch }), []);
  }
});

test("does not crowd a short trial or invent extra findings", () => {
  const drafts = buildLeadConversionDrafts({ ...base, trialEndsAt: now + day });
  assert.equal(drafts.length, 1);
  const single = buildLeadConversionDrafts({ ...base, audit: { ...audit, checks: [checks[0]] } });
  assert.deepEqual(single.map(d => d.stage), ["audit", "upgrade"]);
});
