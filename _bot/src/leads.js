// Mājaslapas formu pieteikumi (kontakts, bezmaksas audits) — saglabā tajā pašā /admin sarakstā
// blakus čatbota sarunām un nosūta paziņojumu Telegram. Formspree e-pasts paliek kā dublējums.

import { notifyTelegram } from "./log.js";
import { demoKey } from "./demo.js";
import { enqueueAudit } from "./audit.js";

const SITE_ORIGINS = ["https://aiboostpro.lv", "https://www.aiboostpro.lv"];
const LEAD_TTL = 365 * 24 * 3600;   // pieteikumi glabājas gadu
const RATE_LIMIT = 10;              // pieteikumi no vienas IP 10 minūtēs
const DUP_TTL = 24 * 3600;          // tas pats kontakts 24 stundās tiek apstrādāts tikai vienreiz
const MAX_FIELD = 2000;
const TYPES = { contact: "Kontakts", audit: "Bezmaksas audits", demo: "Bezmaksas demo" };

// Zināmi krāpšanas/spama paraugi (2026-12): izdomāti domēni un "balvas" teksti.
const SPAM_DOMAINS = ["exampletest.com"];
const SPAM_PHRASES = [/exclusive alert/i, /special prize/i, /top priority/i, /unlocks a new way to earn/i];

const cors = (origin, env) => {
  const allowed = (env.SITE_ORIGINS ? env.SITE_ORIGINS.split(",") : SITE_ORIGINS).map((o) => o.trim());
  const ok = allowed.includes(origin);
  return { ok, headers: ok ? {
    "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type", "Access-Control-Max-Age": "86400", "Vary": "Origin",
  } : {} };
};

const json = (obj, status, headers) => new Response(JSON.stringify(obj), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
});

const clean = (v) => String(v ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim().slice(0, MAX_FIELD);

// Vai pieteikums izskatās pēc spama: zināms domēns vai tipiskas krāpšanas frāzes.
export function isSpamLead(body) {
  const text = [body?.message, body?.website, body?.contact, body?.email, body?.phone, body?.name]
    .map((v) => String(v ?? "")).join("\n").toLowerCase();
  if (SPAM_DOMAINS.some((d) => text.includes(d))) return true;
  return SPAM_PHRASES.some((re) => re.test(text));
}

// Kontakta atslēga dublikātu pārbaudei (e-pasts, vai tālrunis, vai kontakts).
export function contactKey(body) {
  const c = String(body?.email || body?.contact || body?.phone || "").trim().toLowerCase().slice(0, 200);
  return c ? `lead-contact:${c}` : null;
}

// Sagatavo ierakstu no formas datiem. Atgriež null, ja dati nav derīgi.
export function buildLead(body) {
  const type = TYPES[body?.type] ? body.type : null;
  if (!type) return null;
  if (!["on", "true", "1", true].includes(body.consent)) return null;   // piekrišana ir obligāta
  const f = {
    name: clean(body.name), email: clean(body.email), phone: clean(body.phone),
    message: clean(body.message), website: clean(body.website), contact: clean(body.contact),
  };
  const contact = f.email || f.contact || f.phone;
  if (!contact) return null;
  const lines = [
    `Veids: ${TYPES[type]}`,
    f.name && `Vārds: ${f.name}`,
    f.email && `E-pasts: ${f.email}`,
    f.phone && `Tālrunis: ${f.phone}`,
    f.contact && `Kontakts: ${f.contact}`,
    f.website && `Mājaslapa: ${f.website}`,
    ["jā", "да", "yes", "on", "true"].includes(String(body.jaunumi || "").toLowerCase()) && "Jaunumi: piekrīt (atsevišķa rūtiņa)",
    f.message && `\n${f.message}`,
  ].filter(Boolean);
  return { type, text: lines.join("\n"), summary: `${TYPES[type]}: ${contact}` };
}

export async function handleLead(request, env, store, ctx) {
  const origin = request.headers.get("Origin") || "";
  const c = cors(origin, env);
  if (request.method === "OPTIONS") return new Response(null, { status: c.ok ? 204 : 403, headers: c.headers });
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: c.headers });
  if (!c.ok) return new Response("Forbidden", { status: 403 });

  let body;
  try { body = await request.json(); } catch { return json({ error: "bad_json" }, 400, c.headers); }

  // Paslēptais lauks: ja robots to aizpildījis, ziņu klusi atmet
  if (body && body._gotcha) return json({ ok: true }, 200, c.headers);

  if (!store) return json({ error: "storage_unavailable" }, 503, c.headers);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const rlKey = `lead-rl:${ip}:${Math.floor(Date.now() / 600000)}`;
  const count = Number((await store.get(rlKey)) || 0);
  if (count >= RATE_LIMIT) return json({ error: "rate_limited" }, 429, c.headers);
  await store.put(rlKey, String(count + 1), { expirationTtl: 660 });

  const lead = buildLead(body);
  if (!lead) return json({ error: "invalid" }, 400, c.headers);

  const sid = crypto.randomUUID().replace(/-/g, "");
  const now = Date.now();
  const spam = isSpamLead(body);
  // Dublikāts: tas pats kontakts jau pieteicies pēdējās 24 stundās
  const ck = contactKey(body);
  const duplicate = Boolean(ck && (await store.get(ck)));
  if (ck && !spam) await store.put(ck, String(now), { expirationTtl: DUP_TTL });

  const rec = {
    channel: "form", sid, lang: clean(body.lang || ""), page: clean(body.page || origin),
    started: now, updated: now, msgs: [{ r: "user", t: lead.text, ts: now }],
    ...(spam ? { spam: true } : {}), ...(duplicate ? { duplicate: true } : {}),
  };
  await store.put(`log:form:${sid}`, JSON.stringify(rec), {
    expirationTtl: LEAD_TTL,
    metadata: {
      channel: "form", lang: rec.lang, started: now, updated: now, n: 1,
      preview: (spam ? "[SPAMS] " : duplicate ? "[atkārtots] " : "") + lead.summary.slice(0, 120),
    },
  });

  // Spams: tikai saglabājam sarakstā, bez demo, audita un paziņojuma (neizmaksā API naudu).
  if (spam) return json({ ok: true }, 200, c.headers);

  // Atkārtots pieteikums: saglabājam, bet neveidojam jaunu demo vai auditu.
  if (!duplicate && lead.type === "audit") {
    // Audits tiek sagatavots ar cron (ik minūti); Kristīne to apstiprina /admin
    try {
      await enqueueAudit(store, sid, {
        lang: clean(body.lang || ""), website: clean(body.website), contact: clean(body.contact || body.email || body.phone),
        news: ["jā", "да", "yes", "on", "true"].includes(String(body.jaunumi || "").toLowerCase()),
      }, new URL(request.url).origin);
    } catch (e) { console.error("audit enqueue", e); }
  }
  if (!duplicate && lead.type === "demo") {
    // Demo NETIEK ģenerēts automātiski (katrs ģenerējums maksā). Kristīne to sāk /admin ar pogu.
    await store.put(demoKey(sid), JSON.stringify({
      status: "queued", created: now, lang: clean(body.lang || ""),
      message: clean(body.message), website: clean(body.website),
    }), { expirationTtl: LEAD_TTL });
  }
  try { await notifyTelegram(env, `📩 ${lead.summary}${duplicate ? " (atkārtots)" : ""}\n\n${lead.text.slice(0, 1000)}`); } catch { /* nav kritiski */ }

  return json({ ok: true }, 200, c.headers);
}
