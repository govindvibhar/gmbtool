import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import type { GmbActionProgress, GmbActionProgressStatus } from "@/lib/gmb/action-plan";
import type { GmbCheckId } from "@/lib/gmb/audit";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

const LOCATION = /^locations\/[0-9]{1,100}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BYTES = 1024;
const CHECKS = new Set<GmbCheckId>([
  "business_name", "primary_category", "phone", "website", "address_service_area",
  "regular_hours", "special_hours", "description", "services", "merchant_voice",
  "operating_status", "listing_health",
]);
const STATUSES = new Set<GmbActionProgressStatus>(["todo", "in_progress", "marked_done"]);

type ProgressRequest =
  | { action: "list"; locationName: string }
  | { action: "set"; locationName: string; checkId: GmbCheckId; status: GmbActionProgressStatus };

class RequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

function reply(body: Record<string, unknown>, status: number) {
  return NextResponse.json(body, {
    status,
    headers: {
      "Cache-Control": "private, no-store, max-age=0",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function isCheck(value: unknown): value is GmbCheckId {
  return typeof value === "string" && CHECKS.has(value as GmbCheckId);
}

function isStatus(value: unknown): value is GmbActionProgressStatus {
  return typeof value === "string" && STATUSES.has(value as GmbActionProgressStatus);
}

async function parseRequest(request: Request): Promise<ProgressRequest> {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new RequestError("Expected a JSON request.", 415);
  }
  if (Number(request.headers.get("content-length")) > MAX_BYTES) throw new RequestError("Request is too large.", 413);
  if (!request.body) throw new RequestError("Action progress request is required.", 400);
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) {
        await reader.cancel();
        throw new RequestError("Request is too large.", 413);
      }
      text += decoder.decode(value, { stream: true });
    }
    const data: unknown = JSON.parse(text + decoder.decode());
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new RequestError("Invalid request.", 400);
    const item = data as Record<string, unknown>;
    if (typeof item.locationName !== "string" || !LOCATION.test(item.locationName)) {
      throw new RequestError("Choose a valid business location.", 400);
    }
    if (item.action === "list" && Object.keys(item).length === 2) {
      return { action: "list", locationName: item.locationName };
    }
    if (item.action === "set" && Object.keys(item).length === 4 && isCheck(item.checkId) && isStatus(item.status)) {
      return { action: "set", locationName: item.locationName, checkId: item.checkId, status: item.status };
    }
    throw new RequestError("Invalid progress action.", 400);
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError("Invalid JSON request.", 400);
  } finally {
    reader.releaseLock();
  }
}

function parseRow(value: unknown, profileId: string): GmbActionProgress {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid progress row.");
  const row = value as Record<string, unknown>;
  if (row.gmb_profile_id !== profileId || !isCheck(row.check_id) || !isStatus(row.status) ||
      typeof row.updated_at !== "string" || !Number.isFinite(Date.parse(row.updated_at))) {
    throw new Error("Invalid progress row.");
  }
  return { profileId, checkId: row.check_id, status: row.status, updatedAt: row.updated_at };
}

async function handleProgress(request: Request) {
  try {
    const site = process.env.NEXT_PUBLIC_SITE_URL;
    if (!site || process.env.GMB_ENABLED !== "true") return reply({ error: "Google Business Profile is unavailable." }, 503);
    const fetchSite = request.headers.get("sec-fetch-site");
    if (request.headers.get("origin") !== new URL(site).origin || (fetchSite !== null && fetchSite !== "same-origin")) {
      return reply({ error: "Forbidden origin." }, 403);
    }
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();
    if (authError || !user) return reply({ error: "Sign in to continue." }, 401);
    const input = await parseRequest(request);
    const { data: workspace, error: workspaceError } = await supabase
      .from("workspaces").select("id").eq("owner_id", user.id).maybeSingle<{ id: string }>();
    if (workspaceError) throw new Error("Workspace lookup failed.");
    if (!workspace) return reply({ error: "Create your workspace first." }, 409);

    const { data: connection, error: connectionError } = await supabase
      .from("gmb_connections").select("id").eq("workspace_id", workspace.id).eq("status", "connected").maybeSingle<{ id: string }>();
    if (connectionError) throw new Error("Connection lookup failed.");
    if (!connection) return reply({ error: "Connect your Google Business Profile first.", code: "connection_required" }, 409);

    const { data: profile, error: profileError } = await supabase
      .from("gmb_profiles").select("id").eq("workspace_id", workspace.id)
      .eq("gmb_location_id", input.locationName).maybeSingle<{ id: string }>();
    if (profileError) throw new Error("Profile lookup failed.");
    if (!profile) return reply({ error: "Run a Google Business Profile audit to initialize this location.", code: "profile_required" }, 404);
    if (!UUID.test(profile.id)) throw new Error("Invalid profile identity.");

    if (input.action === "list") {
      const { data, error } = await supabase.from("gmb_action_progress")
        .select("gmb_profile_id, check_id, status, updated_at").eq("gmb_profile_id", profile.id).limit(13);
      if (error || !data || data.length > CHECKS.size) throw new Error("Progress lookup failed.");
      const progress = data.map((row) => parseRow(row, profile.id));
      if (new Set(progress.map((row) => row.checkId)).size !== progress.length) throw new Error("Duplicate progress rows.");
      return reply({ locationName: input.locationName, profileId: profile.id, progress }, 200);
    }

    const { data, error } = await supabase.rpc("set_gmb_action_progress", {
      p_profile_id: profile.id, p_check_id: input.checkId, p_status: input.status,
    }).single();
    if (error) throw new Error("Progress update failed.");
    const progress = parseRow(data, profile.id);
    if (progress.checkId !== input.checkId || progress.status !== input.status) throw new Error("Unexpected progress update.");
    return reply({ locationName: input.locationName, profileId: profile.id, progress }, 200);
  } catch (error) {
    if (error instanceof RequestError) return reply({ error: error.message }, error.status);
    Sentry.captureException(new Error("GBP action progress request failed."));
    return reply({ error: "Unable to access action progress. Try again later." }, 503);
  }
}

export async function POST(request: Request) {
  return Sentry.withScope((scope) => {
    scope.addEventProcessor((event) => {
      delete event.request;
      delete event.breadcrumbs;
      delete event.extra;
      delete event.user;
      return event;
    });
    return handleProgress(request);
  });
}
