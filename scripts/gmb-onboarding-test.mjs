import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const root = await mkdtemp(join(tmpdir(), "rankpulse-onboarding-test-"));
const transpile = s => ts.transpileModule(s, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
try {
  await writeFile(join(root, "onboarding.mjs"), transpile(await readFile(new URL("../lib/gmb/onboarding.ts", import.meta.url), "utf8")));
  const lib = await import(pathToFileURL(join(root, "onboarding.mjs")));
  const code = await readFile(new URL("../lib/gmb/onboarding-api.ts", import.meta.url), "utf8");
  await writeFile(join(root, "api.mjs"), transpile(code.replace('import "server-only";', "").replace("@/lib/gmb/client", "./client.mjs").replace("@/lib/gmb/onboarding", "./onboarding.mjs")));
  await writeFile(join(root, "client.mjs"), 'export async function listGmbAccounts() {return {items: [{name:"accounts/10",type:"PERSONAL",role:"PRIMARY_OWNER"}],nextPageToken:null}}; export async function listGmbLocations(){return {items:[{name:"locations/20"}],nextPageToken:null}}; export async function getGmbLocation(){return {serviceAreaType:null}};');
  const api = await import(pathToFileURL(join(root, "api.mjs")));
  const selection = { ownerConfirmed: true, accountName: "accounts/10", locationName: "locations/20" };
  const business = { title: "Example fixture", category: "gcid:dentist", region: "IN", address: "Test address", city: "Pune", state: "Maharashtra", postal: "411001", phone: "+919000000000", website: "" };
  const creation = { ownerConfirmed: true, business, accountName: "accounts/10", requestId: "3c5042ba-a3bb-40f5-8422-8aeffdcdd8d0" };
  const mock = (replies) => { const seen = []; const original = globalThis.fetch; globalThis.fetch = async (url, init) => {
    seen.push({url, method:init.method, body:init.body ? JSON.parse(init.body) : undefined});
    assert.ok(replies.length, "unexpected provider request");
    const data = replies.shift(); return new Response(JSON.stringify(data), {status:200, headers:{"Content-Type":"application/json"}});
  }; return { seen, finish: () => { globalThis.fetch = original; assert.equal(replies.length,0); } }; };
  await test("owner consent and resource scoping", () => {
    assert.throws(() => lib.parseInput({action:"status", ...selection, ownerConfirmed:false}), /owner/);
    assert.throws(() => lib.parseInput({action:"complete", ...selection, verification:"locations/99/verifications/1", pin:"123456"}));
    assert.throws(() => lib.parseInput({action:"start", ...selection, method:"TRUSTED_PARTNER", destination:"",contact:""}));
    assert.throws(() => lib.parseInput({action:"create", ...creation, business:{...business,website:"javascript:alert(1)"}}));
  });
  await test("creation stops on duplicate match", async () => {
    const m = mock([{googleLocations:[{name:"googleLocations/1"}]}]);
    try { const data = await api.performOnboarding("fake", lib.parseInput({action:"create", ...creation}), async()=>true); assert.equal(data.status,"possible_match"); assert.equal(m.seen.length,1); assert.match(m.seen[0].url,/googleLocations:search/); } finally { m.finish(); }
  });
  await test("validate does not create; create validates and sends UUID", async () => {
    let m = mock([{},{}]); try { const r = await api.performOnboarding("fake",lib.parseInput({action:"validate",...creation}), async()=>true); assert.equal(r.status,"validated"); assert.match(m.seen[1].url,/validateOnly=true/); } finally { m.finish(); }
    m = mock([{}, {}, {name:"locations/20"}]); try { const r = await api.performOnboarding("fake",lib.parseInput({action:"create",...creation}), async()=>true); assert.equal(r.locationName,"locations/20"); assert.match(m.seen[2].url,/requestId=/); } finally { m.finish(); }
  });
  await test("status distinguishes ownership conflict, review and ready", () => {
    assert.equal(lib.parseStatus({resolveOwnershipConflict:{}},{},selection.locationName).action,"ownership");
    assert.equal(lib.parseStatus({waitForVoiceOfMerchant:{}},{},selection.locationName).action,"review");
    assert.equal(lib.parseStatus({hasVoiceOfMerchant:true},{},selection.locationName).action,"ready");
  });
  await test("start requires fresh Google option; unoffered destination blocked", async () => {
    let m = mock([{verify:{}},{},{options:[{verificationMethod:"SMS",phoneNumber:"+919000000000"}]}]);
    try { await assert.rejects(api.performOnboarding("fake", lib.parseInput({action:"start",...selection,method:"SMS",destination:"+919999999999",contact:""}),async()=>true),/no longer offers/); assert.equal(m.seen.length,3); } finally { m.finish(); }
    m = mock([{verify:{}},{},{options:[{verificationMethod:"SMS",phoneNumber:"+919000000000"}]},{verification:{name:"locations/20/verifications/1",method:"SMS",state:"PENDING"}}]);
    try { const r = await api.performOnboarding("fake",lib.parseInput({action:"start",...selection,method:"SMS",destination:"+919000000000",contact:""}),async()=>true); assert.equal(r.verification.state,"PENDING"); assert.equal(m.seen[3].body.phoneNumber,"+919000000000"); assert.match(m.seen[0].url,/VoiceOfMerchantState$/); } finally { m.finish(); }
  });
  await test("existing pending verification prevents resend", async () => {
    const m = mock([{verify:{hasPendingVerification:true}},{}]);
    try { await assert.rejects(api.performOnboarding("fake",lib.parseInput({action:"start",...selection,method:"AUTO",destination:"",contact:""}),async()=>true),/pending/); } finally { m.finish(); }
  });
  await test("only selected pending PIN attempt can complete", async () => {
    const pending = {name:"locations/20/verifications/1",method:"SMS",state:"PENDING"};
    const m = mock([{verify:{hasPendingVerification:true}},{verifications:[pending]},{verification:{...pending,state:"COMPLETED"}}]);
    try { const r= await api.performOnboarding("fake",lib.parseInput({action:"complete",...selection,verification:pending.name,pin:"123456"}),async()=>true); assert.equal(r.verification.state,"COMPLETED"); assert.equal(m.seen[2].body.pin,"123456"); assert.match(m.seen[2].url,/:complete$/); } finally { m.finish(); }
  });
  await test("connection change prevents create", async () => {
    const m = mock([{},{}]); let checks=0;
    try { await assert.rejects(api.performOnboarding("fake",lib.parseInput({action:"create",...creation}),async()=>++checks<3),/connection changed/); assert.equal(m.seen.length,2); } finally { m.finish(); }
  });
  await test("video and partner options are handoff-only", () => {
    assert.equal(lib.parseOptions({options:[{verificationMethod:"OFFLINE_VIDEO",offlineVideoData:{videoCaptureUrl:"https://business.google.com/verify"}}]})[0].handoffUrl,"https://business.google.com/verify");
    assert.equal(lib.parseOptions({options:[{verificationMethod:"OFFLINE_VIDEO",offlineVideoData:{videoCaptureUrl:"https://google.com.example.invalid/verify"}}]})[0].handoffUrl,null);
    assert.deepEqual(lib.parseOptions({options:[{verificationMethod:"OFFLINE_VIDEO",offlineVideoData:{videoCaptureUrl:"https://example.invalid"}},{verificationMethod:"TRUSTED_PARTNER"},{verificationMethod:"AUTO"}]}).map(o=>o.supported),[false,false,true]);
  });
} finally { await rm(root,{recursive:true,force:true}); }
