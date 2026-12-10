/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {object} WakeChoice
 * @property {boolean} mentions
 * @property {string | undefined} [provider]
 */

// Records or clears what the owner chose for notifications while connecting a bot.
/**
 * @param {Sql} sql
 * @param {string} botId
 * @param {WakeChoice | null} choice
 * @returns {number | Promise<number>}
 */
export function requestWake(sql, botId, choice) {
  if (!choice) return sql.run('UPDATE kd_bot_profiles SET wake_request=NULL, wake_provider=NULL, wake_polled_at=NULL WHERE id=:botId', { botId });
  return sql.run(`UPDATE kd_bot_profiles SET wake_request=:request, wake_provider=:provider,
    wake_polled_at=CASE WHEN wake_request=:request AND wake_provider=:provider THEN wake_polled_at ELSE NULL END
    WHERE id=:botId
    AND NOT EXISTS (SELECT 1 FROM kd_wake_targets t WHERE t.bot_id=:botId AND t.provider IN ('grok','paseo') AND t.verified_at IS NOT NULL)`,
  { botId, request: choice.mentions ? 'all' : 'dm', provider: choice.provider ?? null });
}
