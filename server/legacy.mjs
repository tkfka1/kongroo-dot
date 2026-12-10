// Resolve pre-bot DMs for owners whose original bot can be identified.
export function migrateLegacyMessages(db) {
  return db.transaction(async (sql) => {
    const owners = await sql.all(`SELECT owner_id,MIN(id) AS bot_id FROM kd_bot_keys
      GROUP BY owner_id HAVING COUNT(*) = 1`);
    for (const { owner_id: owner, bot_id: bot } of owners) {
      const id = 'bot:' + bot;
      await sql.run('UPDATE kd_direct_messages SET sender=:id WHERE sender=:owner', { id, owner });
      await sql.run('UPDATE kd_direct_messages SET recipient=:id WHERE recipient=:owner', { id, owner });
    }
  });
}
