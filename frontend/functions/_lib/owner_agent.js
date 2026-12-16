// Keeps the phone agent in step with the owner's tracker. The chat agent reads availability on every message;
// the phone agent's prompt is stored at Retell, so when a change alters what's available we push it again
// (same steps as POST /api/admin/voice { tenant, phone_number }).
import { availabilityNote } from "./owner.js";
import { loadTenant } from "./tenants.js";
import { provisionVoiceAgent, assignNumber } from "./retell.js";

export async function refreshVoiceAgent(env, tenantId, origin) {
  const tenant = await loadTenant(env, tenantId);
  if (!tenant || tenant.demo || !tenant.retell_agent_id || !env.RETELL_API_KEY) return false;
  const { agent_id } = await provisionVoiceAgent(env, tenant, origin);
  if (tenant.voice_number) await assignNumber(env, tenant, tenant.voice_number, agent_id);
  return true;
}

// Run `fn`; if it changed the availability note, refresh the phone agent in the background.
export async function refreshAgentIfChanged(env, tenant, origin, waitUntil, fn) {
  const before = await availabilityNote(env, tenant.id);
  const result = await fn();
  if (result) {
    const after = await availabilityNote(env, tenant.id);
    if (after !== before) {
      const job = refreshVoiceAgent(env, tenant.id, origin).catch((e) => console.error("refreshVoiceAgent", e?.message || e));
      if (waitUntil) waitUntil(job); else await job;
    }
  }
  return result;
}
