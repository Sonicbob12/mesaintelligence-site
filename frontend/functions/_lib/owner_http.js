// Shared by the /api/owner endpoints: CORS headers (the admin page lives on the client's own domain) and session auth.
import { loadTenant } from "./tenants.js";
import { sessionFromRequest } from "./owner.js";

export const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "authorization, content-type", "access-control-max-age": "86400" };

export async function ownerAuth(request, env) {
  const session = await sessionFromRequest(env, request);
  if (!session) return null;
  const tenant = await loadTenant(env, session.tenant_id);
  return tenant ? { session, tenant } : null;
}
