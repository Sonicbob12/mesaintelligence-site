// /api/manage?t=<token> — the business owner's private tracker (opened from /manage/?t=…).
//   GET                                        → business, listings (with buyer fields), leads, recent calls/chats, upcoming visits
//   POST { op:"item", item:{…} }               → add / update a listing
//   POST { op:"delete_item", id }              → remove a listing
//   POST { op:"lead", id, status?, notes?, item_id? } → update a lead's pipeline status / notes
//   POST { op:"invite", email, name?, admin_url }     → create the owner's login; returns a one-time setup link
// Once the business has a login with a password set (see /api/owner), this link stops working: the login replaces it.
import { loadTenant } from "../_lib/tenants.js";
import { tenantForManageToken, listItems, upsertItem, deleteItem, listLeads, updateLead, ITEM_STATUSES, LEAD_STATUSES } from "../_lib/tracker.js";
import { ownerLoginExists, inviteOwner } from "../_lib/owner.js";
import { refreshAgentIfChanged } from "../_lib/owner_agent.js";
import { hasDB, now } from "../_lib/db.js";
import { json, readJSON } from "../_lib/http.js";

async function auth(request, env) {
  const t = new URL(request.url).searchParams.get("t") || "";
  const tid = await tenantForManageToken(env, t);
  if (!tid) return null;
  if (await ownerLoginExists(env, tid)) return { replaced: true };
  return loadTenant(env, tid);
}
const REPLACED = { detail: "This link has been replaced by your login. Open your website's admin page and sign in with your email and password.", login_required: true };

export async function onRequestGet({ request, env }) {
  const tenant = await auth(request, env);
  if (!tenant) return json({ detail: "This link isn't valid. Ask Mesa Intelligence for a new one." }, 401);
  if (tenant.replaced) return json(REPLACED, 401);
  const [items, leads] = await Promise.all([listItems(env, tenant.id, { includePrivate: true }), listLeads(env, tenant.id)]);
  let calls = [], visits = [];
  if (hasDB(env)) {
    calls = (await env.DB.prepare("SELECT id, channel, external_id, summary, turns, created_at, updated_at FROM conversations WHERE tenant_id = ? ORDER BY updated_at DESC LIMIT 60").bind(tenant.id).all()).results || [];
    visits = (await env.DB.prepare("SELECT id, customer_name, phone, email, service, start_at, end_at, notes, status FROM bookings WHERE tenant_id = ? AND start_at > ? ORDER BY start_at LIMIT 50").bind(tenant.id, now() - 86400).all()).results || [];
  }
  return json({
    business: { id: tenant.id, name: tenant.name, timezone: tenant.timezone, phone: tenant.voice_number || null },
    item_statuses: ITEM_STATUSES, lead_statuses: LEAD_STATUSES, items, leads, calls, visits,
  });
}

export async function onRequestPost({ request, env, waitUntil }) {
  const tenant = await auth(request, env);
  if (!tenant) return json({ detail: "This link isn't valid." }, 401);
  if (tenant.replaced) return json(REPLACED, 401);
  const b = await readJSON(request);
  const origin = env.SITE_ORIGIN || new URL(request.url).origin;
  try {
    if (b?.op === "invite") {
      const inv = await inviteOwner(env, tenant.id, { email: b.email, name: b.name, admin_url: b.admin_url });
      return json({ ok: true, user: inv.user, setup_link: `${inv.admin_url || `${origin}/manage/`}#setup=${inv.token}`, expires_days: 7 });
    }
    const done = await refreshAgentIfChanged(env, tenant, origin, waitUntil, async () => {
      if (b?.op === "item") return { item: await upsertItem(env, tenant.id, b.item || {}) };
      if (b?.op === "delete_item" && b.id) { await deleteItem(env, tenant.id, String(b.id)); return {}; }
      if (b?.op === "lead" && b.id) { await updateLead(env, tenant.id, String(b.id), b); return {}; }
      return null;
    });
    if (done) return json({ ok: true, ...done });
  } catch (e) { return json({ detail: String(e?.message || e).slice(0, 200) }, 400); }
  return json({ detail: "Unknown action" }, 400);
}
