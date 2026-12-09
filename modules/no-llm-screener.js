// Meridian-OP: rule-based pool pick for llmEnabled: false (no LLM in the screening cycle).
//
// Every surviving candidate must pass the same "would we deploy it alone?" gate the LLM path
// uses for a lone candidate (getLoneCandidateSkipReason: token fees, top10, bots, PVP needs a
// strong degen score, no narrative needs a strong degen score). Survivors are ranked by degen
// score, plus the opportunity smart-wallet bonus when a tracked wallet sits in the pool.
// Pure: the skip rule and the scorer are injected.

/**
 * @param {Array<{pool, sw, n, ti}>} candidates  recon'd candidates (screening cycle `passing`)
 * @param {{ skipReason: (c) => string|null, score: (pool) => number, smartBonus?: number }} deps
 * @returns {{ pick: object|null, score: number|null, ranked: Array, rejected: Array<{name, reason}> }}
 */
export function pickCandidateNoLlm(candidates, { skipReason, score, smartBonus = 0 }) {
  const rejected = [];
  const ranked = [];
  for (const c of candidates || []) {
    const name = c?.pool?.name || c?.pool?.pool || "unknown";
    const why = skipReason(c);
    if (why) { rejected.push({ name, reason: why }); continue; }
    const smart = (c.sw?.in_pool?.length ?? 0) > 0;
    const s = Number(score(c.pool)) + (smart ? Number(smartBonus) || 0 : 0);
    ranked.push({ c, name, score: Number.isFinite(s) ? s : 0, smart });
  }
  ranked.sort((a, b) => b.score - a.score);
  const best = ranked[0] || null;
  return { pick: best?.c ?? null, score: best?.score ?? null, ranked, rejected };
}

export const LLM_OFF_MESSAGE =
  "🤖 LLM is OFF (llmEnabled: false) — the bot runs on rules only. Use commands instead: " +
  "/status /positions /candidates /screen /deploy <n> /close <n> /closeall /settings. " +
  "Turn it back on with /setcfg llmEnabled true.";
