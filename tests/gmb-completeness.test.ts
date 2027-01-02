import assert from "node:assert/strict";
import test from "node:test";
import type { GmbCheckId, GmbCheckStatus } from "../lib/gmb/audit";
import { profileCompleteness } from "../lib/gmb/completeness";

const fieldIds: GmbCheckId[] = ["business_name", "primary_category", "phone", "website", "address_service_area", "regular_hours", "special_hours", "description", "services"];

test("completeness counts only the nine measured profile fields, not listing health or rank", () => {
  const checks = fieldIds.map((id) => ({ id, status: "pass" as const }));
  const result = profileCompleteness([...checks, { id: "merchant_voice", status: "issue" }, { id: "listing_health", status: "issue" }]);
  assert.equal(result.score, 100);
  assert.equal(result.applicableCount, 9);
  assert.equal(result.confirmedCount, 9);
  assert.equal(result.needsAttentionCount, 0);
});

test("unknown/owner-review fields remain distinct from missing or invalid fields; inapplicable fields are excluded", () => {
  const statuses: GmbCheckStatus[] = ["pass", "pass", "review", "review", "pass", "not_applicable", "not_applicable", "issue", "unknown"];
  const result = profileCompleteness(fieldIds.map((id, i) => ({ id, status: statuses[i] })));
  assert.equal(result.score, 43);
  assert.equal(result.applicableCount, 7);
  assert.equal(result.confirmedCount, 3);
  assert.equal(result.needsAttentionCount, 1);
  assert.equal(result.ownerReviewCount, 2);
  assert.equal(result.unknownCount, 1);
  assert.equal(result.notApplicableCount, 2);
});

test("unmeasured records do not produce a pretend score", () => {
  const result = profileCompleteness([]);
  assert.equal(result.score, null);
  assert.equal(result.unknownCount, 9);
  assert.equal(result.needsAttentionCount, 0);
});
