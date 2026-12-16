// /api/owner — the business owner's login and their admin page's data. Called cross-origin from the client's own
// website (e.g. https://lloydfamilydobermans.com/admin/), so every response carries CORS headers; auth is a bearer
// session token, never a cookie.
//
//   POST { op:"login", email, password }            → { token, user }
//   POST { op:"peek", token }                       → { email, name, kind }   who a setup / reset link is for
//   POST { op:"setup", token, password }            → { token, user }         set a password from a setup / reset link
//   POST { op:"forgot", email }                     → { ok }                  emails a one-hour reset link
//   — everything below needs  Authorization: Bearer <session token> —
//   GET                                             → business, listings, leads, calls, visits, photos, litters, waiting list
//   POST { op:"item" | "delete_item" | "lead" }     → same as /api/manage
//   POST { op:"litter", litter:{…} } / { op:"delete_litter", id }
//   POST { op:"waitlist", entry:{…} } / { op:"move_waitlist", id, dir:"up"|"down" } / { op:"delete_waitlist", id }
//   POST { op:"photo", photo:{ id, caption, gallery } } / { op:"delete_photo", id }      (upload: POST /api/owner/photo)
//   POST { op:"settings", settings:{ deposit:{ zelle, name, min, max, price, message } } }   how the owner takes deposits (private)
//   POST { op:"password", current, password } / { op:"logout" }
import { listItems, upsertItem, deleteItem, listLeads, updateLead, ITEM_STATUSES, LEAD_STATUSES } from "../_lib/tracker.js";
import {
  login, peekToken, setPasswordWithToken, forgotPassword, sessionFromRequest, logout, changePassword,
  listPhotos, updatePhoto, deletePhoto, listLitters, upsertLitter, deleteLitter,
  listWaitlist, upsertWaitlist, moveWaitlist, deleteWaitlist, getSettings, saveSettings, LITTER_STATUSES, WAITLIST_STATUSES,
} from "../_lib/owner.js";
import { refreshAgentIfChanged } from "../_lib/owner_agent.js";
import { CORS, ownerAuth } from "../_lib/owner_http.js";
import { hasDB, now } from "../_lib/db.js";
import { json, readJSON, clientIp } from "../_lib/http.js";

const out = (obj, status = 200) => json(obj, status, CORS);
const originOf = (request, env) => env.SITE_ORIGIN || new URL(request.url).origin;

export function onRequestOptions() { return new Response(null, { status: 204, headers: CORS }); }

export async function onRequestGet({ request, env }) {
  const a = await ownerAuth(request, env);
  if (!a) return out({ detail: "Please log in." }, 401);
  const { tenant, session } = a, origin = originOf(request, env);
  const [items, leads, photos, litters, waitlist, settings] = await Promise.all([
    listItems(env, tenant.id, { includePrivate: true }), listLeads(env, tenant.id), listPhotos(env, tenant.id, origin),
    listLitters(env, tenant.id, { includePrivate: true }), listWaitlist(env, tenant.id), getSettings(env, tenant.id),
  ]);
  let calls = [], visits = [];
  if (hasDB(env)) {
    calls = (await env.DB.prepare("SELECT id, channel, external_id, summary, turns, created_at, updated_at FROM conversations WHERE tenant_id = ? ORDER BY updated_at DESC LIMIT 60").bind(tenant.id).all()).results || [];
    visits = (await env.DB.prepare("SELECT id, customer_name, phone, email, service, start_at, end_at, notes, status FROM bookings WHERE tenant_id = ? AND start_at > ? ORDER BY start_at LIMIT 50").bind(tenant.id, now() - 86400).all()).results || [];
  }
  return out({
    business: { id: tenant.id, name: tenant.name, timezone: tenant.timezone, phone: tenant.voice_number || null },
    user: { email: session.user.email, name: session.user.name || null },
    item_statuses: ITEM_STATUSES, lead_statuses: LEAD_STATUSES, litter_statuses: LITTER_STATUSES, waitlist_statuses: WAITLIST_STATUSES,
    items, leads, calls, visits, photos, litters, waitlist, settings,
  });
}

export async function onRequestPost({ request, env, waitUntil }) {
  const b = await readJSON(request);
  if (!b || typeof b.op !== "string") return out({ detail: "Bad request" }, 400);
  if (!hasDB(env)) return out({ detail: "Not available right now." }, 503);

  // ---- no session needed ----
  try {
    if (b.op === "login") { const r = await login(env, b.email, b.password, clientIp(request)); return out({ ok: true, token: r.token, user: r.user }); }
    if (b.op === "peek") { const p = await peekToken(env, b.token); return p ? out({ ok: true, ...p }) : out({ detail: "This link has expired or was already used. Ask for a new one." }, 400); }
    if (b.op === "setup") { const r = await setPasswordWithToken(env, b.token, b.password); return out({ ok: true, token: r.token, user: r.user }); }
    if (b.op === "forgot") { const job = forgotPassword(env, b.email).catch((e) => console.error("forgot", e?.message || e)); if (waitUntil) waitUntil(job); else await job; return out({ ok: true }); }
  } catch (e) { return out({ detail: String(e?.message || e).slice(0, 200) }, 400); }

  const a = await ownerAuth(request, env);
  if (!a) return out({ detail: "Please log in." }, 401);
  const { tenant, session } = a, tid = tenant.id;
  try {
    const result = await refreshAgentIfChanged(env, tenant, originOf(request, env), waitUntil, async () => {
      switch (b.op) {
        case "item": return { item: await upsertItem(env, tid, b.item || {}) };
        case "delete_item": await deleteItem(env, tid, String(b.id || "")); return {};
        case "lead": await updateLead(env, tid, String(b.id || ""), b); return {};
        case "litter": return { litter: await upsertLitter(env, tid, b.litter || {}) };
        case "delete_litter": await deleteLitter(env, tid, String(b.id || "")); return {};
        case "waitlist": return { entry: await upsertWaitlist(env, tid, b.entry || {}) };
        case "move_waitlist": await moveWaitlist(env, tid, String(b.id || ""), b.dir === "up" ? "up" : "down"); return {};
        case "delete_waitlist": await deleteWaitlist(env, tid, String(b.id || "")); return {};
        case "settings": return { settings: await saveSettings(env, tid, b.settings || {}) };
        case "photo": await updatePhoto(env, tid, b.photo || {}); return {};
        case "delete_photo": await deletePhoto(env, tid, String(b.id || "")); return {};
        case "password": await changePassword(env, session, b.current, b.password); return {};
        case "logout": await logout(env, session); return {};
        default: return null;
      }
    });
    return result ? out({ ok: true, ...result }) : out({ detail: "Unknown action" }, 400);
  } catch (e) { return out({ detail: String(e?.message || e).slice(0, 200) }, 400); }
}
