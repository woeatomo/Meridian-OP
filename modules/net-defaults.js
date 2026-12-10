// Meridian-OP: network defaults, imported first by every entry point.
//
// Node >= 20 "happy eyeballs" gives each address only 250 ms before trying the next one. On a VPS
// with a slow IPv4 route and no IPv6 (ENETUNREACH), every fetch to e.g. api.telegram.org then dies
// with "fetch failed (ETIMEDOUT/ENETUNREACH)" while curl works. Prefer IPv4 and give it time.
// Override with NET_FAMILY_ATTEMPT_TIMEOUT_MS (ms) or NET_IPV4_FIRST=false.
import dns from "node:dns";
import net from "node:net";

if (process.env.NET_IPV4_FIRST !== "false") {
  try { dns.setDefaultResultOrder("ipv4first"); } catch { /* older Node */ }
}
const attemptMs = Number(process.env.NET_FAMILY_ATTEMPT_TIMEOUT_MS ?? 3000);
if (Number.isFinite(attemptMs) && attemptMs > 0 && typeof net.setDefaultAutoSelectFamilyAttemptTimeout === "function") {
  try { net.setDefaultAutoSelectFamilyAttemptTimeout(attemptMs); } catch { /* keep Node default */ }
}
