// POST /api/site/waitlist — "join the waiting list" form on a client website.
// Body: { tenant, name, email, phone, city, preference, litter (id), message, website (honeypot) }
// Adds the person to the end of the owner's waiting list and emails the owner.
import { loadTenant } from "../../_lib/tenants.js";
import { hit } from "../../_lib/db.js";
import { upsertWaitlist, listLitters } from "../../_lib/owner.js";
import { notify } from "../../_lib/notify.js";
import { json, readJSON, clientIp } from "../../_lib/http.js";

const CORS = { "access-control-allow-origin": "*" };
const s = (v, n) => String(v ?? "").trim().slice(0, n);

export function onRequestOptions() {
  return new Response(null, { status: 204, headers: { ...CORS, "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type" } });
}

export async function onRequestPost({ request, env, waitUntil }) {
  const b = await readJSON(request);
  if (!b) return json({ detail: "Bad JSON" }, 400, CORS);
  if (b.website) return json({ ok: true }, 200, CORS); // honeypot
  const tenant = await loadTenant(env, b.tenant);
  if (!tenant || tenant.demo) return json({ detail: "Unknown business" }, 404, CORS);

  const name = s(b.name, 120), email = s(b.email, 200), phone = s(b.phone, 40), city = s(b.city, 120);
  const preference = s(b.preference, 200), message = s(b.message, 1500);
  if (!name) return json({ detail: "Please enter your name" }, 400, CORS);
  if (!email && phone.replace(/\D/g, "").length < 10) return json({ detail: "Please enter a phone number or email so we can reach you" }, 400, CORS);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ detail: "That email doesn't look right" }, 400, CORS);

  const ip = clientIp(request);
  const rl = await hit(env, `waitlist:${tenant.id}:${ip}`, 3600, 5);
  if (!rl.allowed) return json({ detail: "Thanks — you're already on our list. We'll be in touch." }, 429, CORS);

  const litters = await listLitters(env, tenant.id);
  const litter = litters.find((l) => l.id === b.litter) || null;
  await upsertWaitlist(env, tenant.id, { name, email, phone, city, preference, litter_id: litter?.id, notes: message || null }, { source: "website", details: { at: new Date().toISOString(), ip } });

  const job = notify(env, tenant, `Waiting list: ${name}`, [
    ["Name", name], ["Phone", phone || "—"], ["Email", email || "—"], ["From", city || "—"],
    ["Looking for", preference || "—"], ["Litter", litter?.title || "Any upcoming litter"], ["Message", message || "—"],
  ], "They've been added to the end of your waiting list. Open your admin page to see the list.").catch((e) => console.error("waitlist notify", e?.message || e));
  if (waitUntil) waitUntil(job); else await job;
  return json({ ok: true }, 200, CORS);
}
