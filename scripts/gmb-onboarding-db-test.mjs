import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const { PGlite } = await import(process.env.PGLITE_MODULE || "@electric-sql/pglite");
const db = new PGlite();
try {
  await db.exec("create role anon; create role authenticated; create role service_role bypassrls; create table public.workspaces(id uuid primary key); grant usage on schema public to service_role; insert into public.workspaces values ('00000000-0000-0000-0000-000000000001'),('00000000-0000-0000-0000-000000000002');");
  await db.exec(await readFile(new URL("../supabase/migrations/20270101203000_gmb_onboarding_limits.sql", import.meta.url), "utf8"));
  const reserve = async (n, action) => (await db.query("select public.reserve_gmb_onboarding($1::uuid,$2) as allowed", ["00000000-0000-0000-0000-00000000000"+n,action])).rows[0].allowed;
  await db.exec("set role service_role");
  assert.equal(await reserve(1,"start"), true);
  assert.equal(await reserve(1,"start"), false);
  assert.equal(await reserve(2,"start"), true);
  for(let i=0; i<5; i++) assert.equal(await reserve(1,"complete"), true);
  assert.equal(await reserve(1,"complete"), false);
  assert.equal(await reserve(1,"unknown"), false);
  await db.exec("reset role; set role authenticated");
  await assert.rejects(reserve(1,"start"), /permission denied/);
  await assert.rejects(db.query("select * from public.gmb_onboarding_limits"), /permission denied/);
  await db.exec("reset role; update public.gmb_onboarding_limits set window_start=now()-interval '11 minutes'; set role service_role");
  assert.equal(await reserve(1,"start"), true);
  console.log("Onboarding limits: workspace isolation, action limits, expiry, RPC and table permissions passed");
} finally { await db.close(); }
