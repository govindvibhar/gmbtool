import "server-only";
import * as Sentry from "@sentry/nextjs";
import type { GmbLocation } from "./client";

export type GmbCheckId =
  | "business_name"
  | "primary_category"
  | "phone"
  | "website"
  | "address_service_area"
  | "regular_hours"
  | "special_hours"
  | "description"
  | "services"
  | "merchant_voice"
  | "operating_status"
  | "listing_health";

export type GmbCheckStatus = "pass" | "issue" | "review" | "unknown" | "not_applicable";
export type GmbSeverity = "critical" | "high" | "medium" | "low";

export interface GmbAuditCheck {
  id: GmbCheckId;
  label: string;
  weight: number;
  status: GmbCheckStatus;
  severity: GmbSeverity | null;
  evidence: string;
  fix: string | null;
}

export interface GmbAuditResult {
  version: 1;
  score: number | null;
  coveragePercent: number;
  assessedChecks: number;
  totalChecks: 12;
  passedChecks: number;
  issueCount: number;
  reviewCount: number;
  unknownCount: number;
  notApplicableCount: number;
  checks: GmbAuditCheck[];
  issues: GmbAuditCheck[];
}

const CHECKS = [
  { id: "business_name", label: "Business name", weight: 12 },
  { id: "primary_category", label: "Primary category", weight: 12 },
  { id: "phone", label: "Contact phone", weight: 8 },
  { id: "website", label: "Website", weight: 8 },
  { id: "address_service_area", label: "Address or service area", weight: 12 },
  { id: "regular_hours", label: "Regular business hours", weight: 10 },
  { id: "special_hours", label: "Special and holiday hours", weight: 4 },
  { id: "description", label: "Business description", weight: 8 },
  { id: "services", label: "Services", weight: 5 },
  { id: "merchant_voice", label: "Merchant control and publishing", weight: 12 },
  { id: "operating_status", label: "Operating status", weight: 3 },
  { id: "listing_health", label: "Listing health", weight: 6 },
] as const satisfies readonly { id: GmbCheckId; label: string; weight: number }[];

const SEVERITY_ORDER: Record<GmbSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
const MIN_COVERAGE_PERCENT = 45;
const MIN_ASSESSED_CHECKS = 5;

function present(value: string | null): boolean {
  return Boolean(value?.trim());
}

function hasDescriptionLink(value: string): boolean {
  return /(?:\bhttps?:\/\/|\bwww\.|\bmailto:|<\s*a\b)/i.test(value);
}

function evaluate(location: GmbLocation): GmbAuditResult {
  const checks: GmbAuditCheck[] = [];

  function add(id: GmbCheckId, status: GmbCheckStatus, evidence: string, fix: string | null = null, severity: GmbSeverity | null = null) {
    const definition = CHECKS.find((check) => check.id === id);
    if (!definition) throw new Error("Unknown GBP audit check");
    checks.push({ ...definition, status, severity, evidence, fix });
  }

  if (present(location.title)) {
    add("business_name", "pass", "A business name is present. Real-world name accuracy requires owner confirmation.");
  } else {
    add("business_name", "issue", "No business name was returned.",
      "Confirm the profile has the actual business name used on signage, stationery and the website. Do not add keywords, cities or promotional text unless they are genuinely part of that name.", "high");
  }

  if (location.primaryCategory && present(location.primaryCategory.name)) {
    add("primary_category", "pass", "A primary category is present. Its relevance requires owner confirmation.");
  } else {
    add("primary_category", "issue", "No primary category was returned.",
      "Choose the most specific available Google category that accurately describes the main business. Add only relevant additional categories.", "high");
  }

  if (present(location.primaryPhone)) {
    add("phone", "pass", "A primary contact phone is present; its accuracy was not independently verified.");
  } else {
    add("phone", "review", "No primary phone was returned. A phone is not appropriate for every business.",
      "If customers can contact you by phone, add the correct direct business number. Otherwise leave it unset.", "medium");
  }

  if (present(location.websiteUri)) {
    add("website", "pass", "A website URL is present. Availability and website quality require a separate website audit.");
  } else {
    add("website", "review", "No usable website URL was returned.",
      "If you have an official website, add the correct location-specific page. Do not add an unrelated or misleading URL.", "medium");
  }

  const serviceOnly = location.serviceAreaType === "CUSTOMER_LOCATION_ONLY";
  const hybrid = location.serviceAreaType === "CUSTOMER_AND_BUSINESS_LOCATION";
  const areaPresent = location.serviceAreaNames.some((name) => present(name));
  const addressPresent = Boolean(location.address?.addressLines.some((line) => present(line)) &&
    present(location.address.regionCode));

  if (serviceOnly) {
    if (areaPresent) {
      add("address_service_area", "pass", "A service-area-only business has service areas; a public street address is not required.");
    } else {
      add("address_service_area", "review", "The profile is service-area-only, but no named service areas were returned.",
        "Confirm and add the areas you actually serve. Keep the private address hidden when customers do not visit it.", "high");
    }
  } else if (hybrid) {
    if (addressPresent && areaPresent) {
      add("address_service_area", "pass", "Both a storefront address and service areas are present.");
    } else {
      add("address_service_area", "review", "The profile is hybrid, but a complete storefront address or named service area was not returned.",
        "Confirm both the customer-facing address and the actual service areas; publish an address only where customers can visit.", "high");
    }
  } else if (addressPresent) {
    add("address_service_area", "pass", "A storefront address is present; its accuracy was not independently verified.");
  } else {
    add("address_service_area", "unknown", "The API did not establish a complete storefront address or business service-area type.",
      "Confirm whether customers visit your premises or you serve them at their location before changing any address information.");
  }

  const closed = location.openStatus === "CLOSED_PERMANENTLY" || location.openStatus === "CLOSED_TEMPORARILY";

  if (closed) {
    add("regular_hours", "not_applicable", "The business is marked closed; regular hours are not scored.");
    add("special_hours", "not_applicable", "The business is marked closed; special hours are not scored.");
  } else {
    if (location.regularHours.length > 0) {
      add("regular_hours", "pass", "Regular hours are present; the actual schedule requires owner confirmation.");
    } else {
      add("regular_hours", "review", "No regular hours were returned. Some businesses do not use fixed operating hours.",
        "Set accurate customer-facing hours when applicable. Use appointment-only information rather than inventing a schedule.", "medium");
    }

    if (location.specialHoursCount > 0) {
      add("special_hours", "pass", "Special-hour entries are present; upcoming holiday coverage requires confirmation.");
    } else {
      add("special_hours", "review", "No special-hour entries were returned; upcoming exceptions are not known.",
        "When holidays or temporary changes affect your hours, confirm and update special hours. Do not create unnecessary exceptions.", "low");
    }
  }

  const description = location.description?.trim() ?? "";

  if (!description) {
    add("description", "review", "No business description was returned. The field is optional.",
      "Consider a useful, accurate description of your business and offerings, up to 750 characters, without links or promotional claims.", "medium");
  } else if (Array.from(description).length > 750 || hasDescriptionLink(description)) {
    add("description", "issue", "The returned description exceeds the character limit or contains an apparent link.",
      "Keep the description within 750 characters, remove links, and use factual information about the business rather than promotions or keyword stuffing.", "medium");
  } else {
    add("description", "pass", "A description is present within the character limit and no obvious link was detected. Factual accuracy requires review.");
  }

  if (location.metadata.canModifyServiceList === false) {
    add("services", "not_applicable", "The API indicates this location cannot modify its service list.");
  } else if (location.serviceItemCount > 0) {
    add("services", "pass", "Service entries are present; their accuracy and coverage require confirmation.");
  } else if (location.metadata.canModifyServiceList === true) {
    add("services", "review", "Services are supported, but no service entries were returned.",
      "List only genuine services offered by the business, when useful to customers.", "low");
  } else {
    add("services", "unknown", "Service eligibility was not established by the API.");
  }

  if (location.metadata.hasVoiceOfMerchant === true) {
    add("merchant_voice", "pass", "Google reports merchant control for this location.");
  } else if (location.metadata.hasVoiceOfMerchant === false) {
    add("merchant_voice", "issue", "Google explicitly reports that the location lacks merchant control.",
      "Open the Google Business Profile manager and follow Google's verification or ownership instructions. Do not assume the profile is suspended.", "high");
  } else {
    add("merchant_voice", "unknown", "Google did not return a merchant-control status.",
      "Confirm verification and profile management access in Google Business Profile.");
  }

  if (location.openStatus === "OPEN") {
    add("operating_status", "pass", "Google reports this business is open. This does not indicate that it is open at the current time.");
  } else if (closed) {
    add("operating_status", "review", "Google reports a temporary or permanent closure.",
      "Verify that the closure status reflects reality. Change it only if the business has actually reopened or its status is incorrect.", "medium");
  } else {
    add("operating_status", "unknown", "No definite business operating status was returned.");
  }

  if (present(location.metadata.duplicateLocation)) {
    add("listing_health", "issue", "Google returned a duplicate-location reference.",
      "Review the duplicate in Google Business Profile and resolve it using Google's official support process. Do not create additional listings or automatically delete one.", "high");
  } else if (location.metadata.hasGoogleUpdated === true) {
    add("listing_health", "review", "Google reports profile updates that require review.",
      "Compare Google's suggested changes with the actual business information and confirm accurate changes. Do not automatically revert Google edits.", "medium");
  } else if (location.metadata.hasPendingEdits === true) {
    add("listing_health", "review", "Google reports pending edits.",
      "Review pending edits in Google Business Profile and wait for Google's decision; do not repeatedly resubmit them.", "low");
  } else if (location.metadata.hasGoogleUpdated === false && location.metadata.hasPendingEdits === false) {
    add("listing_health", "pass", "No duplicate reference, Google update or pending edit was reported.");
  } else {
    add("listing_health", "unknown", "The API did not return sufficient listing-health flags.",
      "Review the profile manager for duplicate listings, Google updates and pending edits.");
  }

  const assessed = checks.filter((check) => check.status === "pass" || check.status === "issue");
  const applicable = checks.filter((check) => check.status !== "not_applicable");
  const assessedWeight = assessed.reduce((sum, check) => sum + check.weight, 0);
  const applicableWeight = applicable.reduce((sum, check) => sum + check.weight, 0);
  const earned = assessed.filter((check) => check.status === "pass").reduce((sum, check) => sum + check.weight, 0);
  const coveragePercent = applicableWeight ? Math.round(assessedWeight / applicableWeight * 100) : 0;
  const score = assessed.length >= MIN_ASSESSED_CHECKS && coveragePercent >= MIN_COVERAGE_PERCENT
    ? Math.round(earned / assessedWeight * 100)
    : null;
  const count = (status: GmbCheckStatus) => checks.filter((check) => check.status === status).length;
  const issues = checks.filter((check) => check.status === "issue" || check.status === "review").sort((a, b) =>
    Number(a.status === "review") - Number(b.status === "review") ||
    SEVERITY_ORDER[a.severity ?? "low"] - SEVERITY_ORDER[b.severity ?? "low"] ||
    b.weight - a.weight,
  );

  return {
    version: 1,
    score,
    coveragePercent,
    assessedChecks: assessed.length,
    totalChecks: 12,
    passedChecks: count("pass"),
    issueCount: count("issue"),
    reviewCount: count("review"),
    unknownCount: count("unknown"),
    notApplicableCount: count("not_applicable"),
    checks,
    issues,
  };
}

export function auditGmbLocation(location: GmbLocation): GmbAuditResult {
  try {
    return evaluate(location);
  } catch {
    Sentry.captureException(new Error("GBP profile audit failed."));
    throw new Error("Google Business Profile audit could not be completed.");
  }
}
