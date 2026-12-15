// Vienības testi lead filtram un demo rindai. Palaist: node --test _bot/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { isSpamLead, contactKey, buildLead, handleLead } from "../src/leads.js";
import { normalizeUrl } from "../src/audit.js";

const base = { type: "demo", consent: "on", email: "klients@example.lv", message: "Gribu mājaslapu manikīram Jelgavā", lang: "lv" };

function memStore() {
  const m = new Map();
  return {
    m,
    async get(k) { return m.has(k) ? m.get(k) : null; },
    async put(k, v) { m.set(k, v); },
    async list() { return { keys: [], list_complete: true }; },
  };
}

test("spam: izdomāts domēns un balvas teksts", () => {
  assert.equal(isSpamLead({ message: "https://exampletest.com <<< Exclusive alert: your profile has been to obtain a special prize" }), true);
  assert.equal(isSpamLead({ message: "Top priority: your profile is fully to a special tier" }), true);
});

test("spams: normāls pieteikums netiek atzīmēts", () => {
  assert.equal(isSpamLead(base), false);
  assert.equal(isSpamLead({ message: "Vēlos mājaslapu, lūdzu zvanīt" }), false);
});

test("contactKey normalizē e-pastu", () => {
  assert.equal(contactKey({ email: " Klients@Example.LV " }), "lead-contact:klients@example.lv");
  assert.equal(contactKey({}), null);
});

test("buildLead joprojām atgriež tipu un kopsavilkumu", () => {
  const l = buildLead(base);
  assert.equal(l.type, "demo");
  assert.match(l.summary, /Bezmaksas demo: klients@example\.lv/);
});

test("normalizeUrl noraida IP adreses un ļauj parastus domēnus", () => {
  assert.equal(normalizeUrl("http://10.0.0.1"), null);
  assert.equal(normalizeUrl("http://169.254.169.254/latest"), null);
  assert.equal(normalizeUrl("https://aiboostpro.lv"), "https://aiboostpro.lv/");
});

test("handleLead: spams netiek apstrādāts (nav demo rindas)", async () => {
  const store = memStore();
  const req = new Request("https://aiboost-bot.example.workers.dev/lead", {
    method: "POST", headers: { "content-type": "application/json", Origin: "https://aiboostpro.lv", "CF-Connecting-IP": "1.2.3.4" },
    body: JSON.stringify({ ...base, message: "https://exampletest.com Exclusive alert special prize" }),
  });
  const res = await handleLead(req, {}, store, null);
  assert.equal(res.status, 200);
  const demoKeys = [...store.m.keys()].filter((k) => k.startsWith("demo:"));
  assert.equal(demoKeys.length, 0);
  const logKey = [...store.m.keys()].find((k) => k.startsWith("log:form:"));
  assert.equal(JSON.parse(store.m.get(logKey)).spam, true);
});

test("handleLead: demo pieteikums tiek ielikts rindā, nevis ģenerēts", async () => {
  const store = memStore();
  const req = new Request("https://aiboost-bot.example.workers.dev/lead", {
    method: "POST", headers: { "content-type": "application/json", Origin: "https://aiboostpro.lv", "CF-Connecting-IP": "5.6.7.8" },
    body: JSON.stringify(base),
  });
  const res = await handleLead(req, {}, store, null);
  assert.equal(res.status, 200);
  const demoKey = [...store.m.keys()].find((k) => k.startsWith("demo:"));
  assert.ok(demoKey, "demo jābūt rindā");
  assert.equal(JSON.parse(store.m.get(demoKey)).status, "queued");
});

test("handleLead: tas pats kontakts otrreiz nedublē demo", async () => {
  const store = memStore();
  const mk = (ip) => new Request("https://aiboost-bot.example.workers.dev/lead", {
    method: "POST", headers: { "content-type": "application/json", Origin: "https://aiboostpro.lv", "CF-Connecting-IP": ip },
    body: JSON.stringify(base),
  });
  await handleLead(mk("9.9.9.1"), {}, store, null);
  await handleLead(mk("9.9.9.2"), {}, store, null);
  const demoKeys = [...store.m.keys()].filter((k) => k.startsWith("demo:"));
  assert.equal(demoKeys.length, 1);
});
