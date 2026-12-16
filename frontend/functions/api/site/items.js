// GET /api/site/items?tenant=<id> — public listings for a client website (no buyer/private fields),
// plus the upcoming litters and gallery photos the owner manages from their admin page.
import { loadTenant } from "../../_lib/tenants.js";
import { listItems } from "../../_lib/tracker.js";
import { listLitters, listPhotos } from "../../_lib/owner.js";
import { json } from "../../_lib/http.js";

export async function onRequestGet({ request, env }) {
  const tid = new URL(request.url).searchParams.get("tenant");
  const tenant = await loadTenant(env, tid);
  if (!tenant || tenant.demo) return json({ detail: "Not found" }, 404, { "access-control-allow-origin": "*" });
  const origin = env.SITE_ORIGIN || new URL(request.url).origin;
  const [items, litters, photos] = await Promise.all([listItems(env, tenant.id), listLitters(env, tenant.id), listPhotos(env, tenant.id, origin, { galleryOnly: true })]);
  return json({ items, litters, photos: photos.map(({ id, url, caption, width, height }) => ({ id, url, caption, width, height })), phone: tenant.voice_number || null }, 200, { "access-control-allow-origin": "*", "cache-control": "public, max-age=30" });
}
