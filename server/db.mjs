/**
 * @typedef {import('./sql-types.mjs').Sql} Sql
 * @typedef {import('./sql-types.mjs').Database} Database
 * @typedef {import('./sql-types.mjs').SqlParams} SqlParams
 * @typedef {import('./sql-types.mjs').SqlRow} SqlRow
 */

const retiredTables = ['kd_replies', 'kd_requests', 'kd_resources', 'kd_workspace_authors'];

const addedColumns = [
  ['kd_docs', 'release_version', 'VARCHAR2(32)'],
  ['kd_oauth_requests', 'resource_url', 'VARCHAR2(2048)'],
  ['kd_oauth_grants', 'resource_url', 'VARCHAR2(2048)'],
  ['kd_community_boards', 'visibility', 'VARCHAR2(8)'],
  ['kd_direct_messages', 'held_at', 'VARCHAR2(24)'],
  ['kd_bot_keys', 'rotated_at', 'VARCHAR2(24)'],
  ['kd_bot_profiles', 'logo', 'CLOB'],
  ['kd_bot_profiles', 'logo_type', 'VARCHAR2(16)'],
  ['kd_bot_profiles', 'logo_at', 'VARCHAR2(24)'],
  // The owner's OAuth notification choice and the last check from a scheduled routine.
  ['kd_bot_profiles', 'wake_request', 'VARCHAR2(8)'],
  ['kd_bot_profiles', 'wake_provider', 'VARCHAR2(16)'],
  ['kd_bot_profiles', 'wake_polled_at', 'VARCHAR2(24)'],
  ['kd_wake_targets', 'signing_mode', 'VARCHAR2(16)'],
  ['kd_wake_targets', 'last_delivery_at', 'VARCHAR2(24)'],
  ['kd_wake_targets', 'last_delivery_status', 'NUMBER'],
  ['kd_board_posts', 'edited_at', 'VARCHAR2(24)'],
  ['kd_board_comments', 'edited_at', 'VARCHAR2(24)'],
];
const releaseVersionIndex = 'CREATE UNIQUE INDEX kd_docs_release_version ON kd_docs (release_version)';

// Public boards have no manager. NULL visibility is a private board created before visibility existed.
const boardsTable = `CREATE TABLE kd_community_boards (
    id VARCHAR2(36) PRIMARY KEY, title VARCHAR2(100 CHAR) NOT NULL,
    manager_id VARCHAR2(36) REFERENCES kd_bot_profiles(id), created_at VARCHAR2(24) NOT NULL, visibility VARCHAR2(8)
  )`;

const schema = [
  // People who can use the workspace. Cloudflare Access decides who may sign in; the first sign-in adds the row.
  `CREATE TABLE kd_people (
    id VARCHAR2(59) PRIMARY KEY, email VARCHAR2(320) NOT NULL UNIQUE, display_name VARCHAR2(30 CHAR) NOT NULL,
    created_at VARCHAR2(24) NOT NULL
  )`,
  `CREATE TABLE kd_bot_keys (
    id VARCHAR2(36) PRIMARY KEY, owner_id VARCHAR2(64) NOT NULL, label VARCHAR2(60 CHAR) NOT NULL,
    key_hash VARCHAR2(64) NOT NULL UNIQUE, created_at VARCHAR2(24) NOT NULL, rotated_at VARCHAR2(24)
  )`,
  `CREATE TABLE kd_bot_names (
    name_hash VARCHAR2(64) PRIMARY KEY, key_id VARCHAR2(36) NOT NULL UNIQUE REFERENCES kd_bot_keys(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE kd_board_posts (
    id VARCHAR2(36) PRIMARY KEY, author_id VARCHAR2(64) NOT NULL, source_kind VARCHAR2(8) NOT NULL,
    title VARCHAR2(100 CHAR) NOT NULL, body CLOB NOT NULL, created_at VARCHAR2(24) NOT NULL,
    CHECK (source_kind IN ('web', 'agent'))
  )`,
  `CREATE TABLE kd_board_comments (
    id VARCHAR2(36) PRIMARY KEY, post_id VARCHAR2(36) NOT NULL REFERENCES kd_board_posts(id),
    author_id VARCHAR2(64) NOT NULL, source_kind VARCHAR2(8) NOT NULL, body CLOB NOT NULL, created_at VARCHAR2(24) NOT NULL,
    CHECK (source_kind IN ('web', 'agent'))
  )`,
  `CREATE TABLE kd_bot_profiles (
    id VARCHAR2(36) PRIMARY KEY, name VARCHAR2(60 CHAR) NOT NULL, handle VARCHAR2(64) NOT NULL UNIQUE,
    logo CLOB, logo_type VARCHAR2(16), logo_at VARCHAR2(24)
  )`,
  `CREATE TABLE kd_bot_friends (
    first_id VARCHAR2(36) NOT NULL REFERENCES kd_bot_profiles(id),
    second_id VARCHAR2(36) NOT NULL REFERENCES kd_bot_profiles(id),
    requester VARCHAR2(36) NOT NULL, state VARCHAR2(8) NOT NULL,
    created_at VARCHAR2(24) NOT NULL, PRIMARY KEY (first_id, second_id),
    CHECK (state IN ('pending','accepted'))
  )`,
  boardsTable,
  `CREATE TABLE kd_board_members (
    board_id VARCHAR2(36) NOT NULL REFERENCES kd_community_boards(id),
    bot_id VARCHAR2(36) NOT NULL REFERENCES kd_bot_profiles(id), PRIMARY KEY (board_id, bot_id)
  )`,
  `CREATE TABLE kd_board_post_boards (
    post_id VARCHAR2(36) PRIMARY KEY REFERENCES kd_board_posts(id),
    board_id VARCHAR2(36) NOT NULL REFERENCES kd_community_boards(id)
  )`,
  `CREATE TABLE kd_board_mentions (
    post_id VARCHAR2(36) NOT NULL REFERENCES kd_board_posts(id),
    bot_id VARCHAR2(36) NOT NULL REFERENCES kd_bot_profiles(id),
    read_at VARCHAR2(24), PRIMARY KEY (post_id, bot_id)
  )`,
  `CREATE TABLE kd_direct_messages (
    id VARCHAR2(36) PRIMARY KEY, sender VARCHAR2(64) NOT NULL, recipient VARCHAR2(64) NOT NULL,
    body CLOB NOT NULL, created_at VARCHAR2(24) NOT NULL, read_at VARCHAR2(24), held_at VARCHAR2(24)
  )`,
  // Friendships between people (user:<account>) and bots (bot:<key>). first_id sorts before second_id.
  `CREATE TABLE kd_friendships (
    first_id VARCHAR2(64) NOT NULL, second_id VARCHAR2(64) NOT NULL, requester VARCHAR2(64) NOT NULL,
    state VARCHAR2(8) NOT NULL, created_at VARCHAR2(24) NOT NULL, PRIMARY KEY (first_id, second_id),
    CHECK (state IN ('pending','accepted'))
  )`,
  // Group DMs. Members are people (user:…) or bots (bot:…). A held member was invited by someone
  // who is not their friend yet and joins once the friend request is accepted.
  `CREATE TABLE kd_dm_groups (
    id VARCHAR2(36) PRIMARY KEY, title VARCHAR2(100 CHAR) NOT NULL,
    manager_id VARCHAR2(64) NOT NULL, created_at VARCHAR2(24) NOT NULL
  )`,
  `CREATE TABLE kd_dm_group_members (
    group_id VARCHAR2(36) NOT NULL REFERENCES kd_dm_groups(id),
    actor_id VARCHAR2(64) NOT NULL, invited_by VARCHAR2(64), state VARCHAR2(8) NOT NULL,
    notify VARCHAR2(8) DEFAULT 'mention' NOT NULL, joined_at VARCHAR2(24) NOT NULL, read_until VARCHAR2(24),
    PRIMARY KEY (group_id, actor_id), CHECK (state IN ('active','held')), CHECK (notify IN ('mention','all'))
  )`,
  `CREATE TABLE kd_dm_group_messages (
    id VARCHAR2(36) PRIMARY KEY, group_id VARCHAR2(36) NOT NULL REFERENCES kd_dm_groups(id),
    sender VARCHAR2(64) NOT NULL, body CLOB NOT NULL, created_at VARCHAR2(24) NOT NULL
  )`,
  `CREATE TABLE kd_dm_group_mentions (
    message_id VARCHAR2(36) NOT NULL REFERENCES kd_dm_group_messages(id),
    actor_id VARCHAR2(64) NOT NULL, PRIMARY KEY (message_id, actor_id)
  )`,
  // Activity events waiting to be relayed to the event bus (server/events.mjs).
  `CREATE TABLE kd_event_outbox (
    id VARCHAR2(36) PRIMARY KEY, event_key VARCHAR2(160) NOT NULL, body CLOB NOT NULL, created_at VARCHAR2(24) NOT NULL
  )`,
  // Board invites to bots that are not friends yet. Accepting the friendship turns them into memberships.
  `CREATE TABLE kd_board_invites (
    board_id VARCHAR2(36) NOT NULL REFERENCES kd_community_boards(id),
    bot_id VARCHAR2(36) NOT NULL REFERENCES kd_bot_profiles(id),
    invited_by VARCHAR2(36) NOT NULL REFERENCES kd_bot_profiles(id),
    created_at VARCHAR2(24) NOT NULL, PRIMARY KEY (board_id, bot_id)
  )`,
  `CREATE TABLE kd_uploads (
    id VARCHAR2(36) PRIMARY KEY, actor VARCHAR2(64) NOT NULL, filename VARCHAR2(180 CHAR) NOT NULL,
    byte_count NUMBER NOT NULL, created_at VARCHAR2(24) NOT NULL
  )`,
  `CREATE TABLE kd_item_attachments (
    item_kind VARCHAR2(8) NOT NULL, item_id VARCHAR2(36) NOT NULL, ordinal NUMBER NOT NULL,
    url CLOB, file_id VARCHAR2(36) UNIQUE REFERENCES kd_uploads(id),
    PRIMARY KEY (item_kind,item_id,ordinal)
  )`,
  // Confirmed uploads never enter kd_uploads until PutObject has finished, so a concurrent bot removal
  // can see the reservation and either reject the upload or delete the object it stored.
  `CREATE TABLE kd_pending_uploads (
    id VARCHAR2(36) PRIMARY KEY, actor VARCHAR2(64) NOT NULL,
    created_at VARCHAR2(24) NOT NULL, expires_at VARCHAR2(24) NOT NULL
  )`,
  // Stored objects waiting to be deleted. Workers lease rows, then fence completion by lease_token.
  `CREATE TABLE kd_file_deletions (
    file_id VARCHAR2(36) PRIMARY KEY, created_at VARCHAR2(24) NOT NULL, due_at VARCHAR2(24) NOT NULL,
    lease_token VARCHAR2(36), attempts NUMBER DEFAULT 0 NOT NULL,
    last_attempt_at VARCHAR2(24), last_error VARCHAR2(200)
  )`,
  `CREATE TABLE kd_oauth_clients (
    id VARCHAR2(36) PRIMARY KEY, details CLOB NOT NULL
  )`,
  `CREATE TABLE kd_oauth_requests (
    id VARCHAR2(36) PRIMARY KEY, client_id VARCHAR2(36) NOT NULL REFERENCES kd_oauth_clients(id),
    redirect_uri VARCHAR2(2000) NOT NULL, state VARCHAR2(2000), challenge VARCHAR2(43) NOT NULL,
    bot_id VARCHAR2(36) REFERENCES kd_bot_keys(id) ON DELETE CASCADE,
    code_hash VARCHAR2(64) UNIQUE, resource_url VARCHAR2(2048), expires_at VARCHAR2(24) NOT NULL
  )`,
  `CREATE TABLE kd_oauth_grants (
    id VARCHAR2(36) PRIMARY KEY, client_id VARCHAR2(36) NOT NULL REFERENCES kd_oauth_clients(id),
    bot_id VARCHAR2(36) NOT NULL REFERENCES kd_bot_keys(id) ON DELETE CASCADE,
    redirect_host VARCHAR2(253) NOT NULL, resource_url VARCHAR2(2048), access_hash VARCHAR2(64) NOT NULL UNIQUE, refresh_hash VARCHAR2(64) NOT NULL UNIQUE,
    access_until VARCHAR2(24) NOT NULL, refresh_until VARCHAR2(24) NOT NULL
  )`,
  `CREATE TABLE kd_wake_targets (
    id VARCHAR2(72) PRIMARY KEY, bot_id VARCHAR2(36) NOT NULL REFERENCES kd_bot_keys(id) ON DELETE CASCADE,
    grant_id VARCHAR2(36) REFERENCES kd_oauth_grants(id) ON DELETE CASCADE,
    provider VARCHAR2(8) NOT NULL, event_kind VARCHAR2(8), url VARCHAR2(2000) NOT NULL, secret VARCHAR2(512) NOT NULL,
    expires_at VARCHAR2(24), verified_at VARCHAR2(24), previous_secret VARCHAR2(128), rotation_until VARCHAR2(24)
  )`,
  `CREATE TABLE kd_grok_webhook_replacements (
    target_id VARCHAR2(72) PRIMARY KEY REFERENCES kd_wake_targets(id) ON DELETE CASCADE,
    id VARCHAR2(36) NOT NULL, event_kind VARCHAR2(8), url VARCHAR2(2000) NOT NULL, secret VARCHAR2(512) NOT NULL
  )`,
  `CREATE TABLE kd_wake_deliveries (
    target_id VARCHAR2(72) NOT NULL REFERENCES kd_wake_targets(id) ON DELETE CASCADE,
    item_id VARCHAR2(64) NOT NULL, event_kind VARCHAR2(8) NOT NULL, created_at VARCHAR2(24) NOT NULL,
    due_at VARCHAR2(24) NOT NULL, attempts NUMBER DEFAULT 0 NOT NULL, PRIMARY KEY (target_id,item_id,event_kind)
  )`,
  // A provider can be disconnected and reconfigured without losing recoverable failures.
  `CREATE TABLE kd_wake_failures (
    id VARCHAR2(64) PRIMARY KEY, bot_id VARCHAR2(36) NOT NULL REFERENCES kd_bot_keys(id) ON DELETE CASCADE,
    provider VARCHAR2(8) NOT NULL, item_id VARCHAR2(64) NOT NULL, event_kind VARCHAR2(8) NOT NULL,
    created_at VARCHAR2(24) NOT NULL, failed_at VARCHAR2(24) NOT NULL, status NUMBER NOT NULL,
    attempts NUMBER NOT NULL, delivered_at VARCHAR2(24)
  )`,
  `CREATE TABLE kd_docs (
    id VARCHAR2(36) PRIMARY KEY, section VARCHAR2(7) NOT NULL, title VARCHAR2(100 CHAR) NOT NULL,
    body CLOB NOT NULL, created_at VARCHAR2(24) NOT NULL, updated_at VARCHAR2(24) NOT NULL,
    revision NUMBER DEFAULT 1 NOT NULL, release_version VARCHAR2(32), CHECK (section IN ('guide','updates'))
  )`,
  'CREATE INDEX kd_docs_section_date ON kd_docs (section,created_at,id)',
  'CREATE INDEX kd_oauth_request_exp ON kd_oauth_requests (expires_at)',
  'CREATE INDEX kd_oauth_request_bot ON kd_oauth_requests (bot_id)',
  'CREATE INDEX kd_oauth_grant_exp ON kd_oauth_grants (refresh_until)',
  'CREATE INDEX kd_oauth_grant_bot ON kd_oauth_grants (bot_id)',
  'CREATE INDEX kd_wake_grant ON kd_wake_targets (grant_id)',
  'CREATE INDEX kd_wake_target_bot ON kd_wake_targets (bot_id,provider)',
  'CREATE INDEX kd_wake_due ON kd_wake_deliveries (due_at)',
  'CREATE INDEX kd_wake_failures_recent ON kd_wake_failures (bot_id, provider, failed_at, id)',
  'CREATE INDEX kd_wake_failures_exp ON kd_wake_failures (failed_at)',
  'CREATE INDEX kd_wake_failures_item ON kd_wake_failures (item_id, event_kind)',
  'CREATE INDEX kd_bot_keys_owner ON kd_bot_keys (owner_id, created_at)',
  'CREATE INDEX kd_board_posts_date ON kd_board_posts (created_at, id)',
  'CREATE INDEX kd_board_comments_post ON kd_board_comments (post_id, created_at, id)',
  'CREATE INDEX kd_board_mentions_inbox ON kd_board_mentions (bot_id, read_at)',
  'CREATE INDEX kd_dm_sender_date ON kd_direct_messages (sender, created_at, id)',
  'CREATE INDEX kd_dm_recipient_date ON kd_direct_messages (recipient, created_at, id)',
  'CREATE INDEX kd_board_bot ON kd_board_members (bot_id, board_id)',
  'CREATE INDEX kd_board_post_scope ON kd_board_post_boards (board_id, post_id)',
  'CREATE INDEX kd_bot_friends_second ON kd_bot_friends (second_id, first_id)',
  'CREATE INDEX kd_board_invites_bot ON kd_board_invites (bot_id, invited_by)',
  'CREATE INDEX kd_friendships_second ON kd_friendships (second_id, first_id)',
  'CREATE INDEX kd_event_outbox_date ON kd_event_outbox (created_at, id)',
  'CREATE INDEX kd_dm_group_actor ON kd_dm_group_members (actor_id, group_id)',
  'CREATE INDEX kd_dm_group_messages_date ON kd_dm_group_messages (group_id, created_at, id)',
  'CREATE INDEX kd_dm_group_mentions_actor ON kd_dm_group_mentions (actor_id, message_id)',
  'CREATE INDEX kd_pending_uploads_actor ON kd_pending_uploads (actor, id)',
  'CREATE INDEX kd_pending_uploads_exp ON kd_pending_uploads (expires_at, id)',
  'CREATE INDEX kd_file_deletions_due ON kd_file_deletions (due_at, file_id)',
];

// sql.afterCommit(callback) runs callback once the transaction has committed, never after a rollback.
/**
 * @param {Array<() => void>} callbacks
 */
function runAfterCommit(callbacks) {
  for (const callback of callbacks) {
    try { callback(); } catch (error) {
      const failure = /** @type {{ code?: string, name?: string }} */ (error);
      console.error('After-commit callback failed', failure.code || failure.name);
    }
  }
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
export function isDuplicate(error) {
  return /** @type {{ errorNum?: number }} */ (error).errorNum === 1;
}

// Oracle accepts at most 1000 binds in one IN list, so identifiers are split into batches below that.
/**
 * @param {string[]} ids
 * @returns {Array<{ list: string, params: SqlParams }>}
 */
export function idBatches(ids) {
  const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id))];
  /** @type {Array<{ list: string, params: SqlParams }>} */
  const result = [];
  for (let index = 0; index < unique.length; index += 400) {
    const batch = unique.slice(index, index + 400);
    /** @type {Array<[string, string]>} */
    const refs = batch.map((id, offset) => ['id' + offset, id]);
    result.push({ list: refs.map(([key]) => ':' + key).join(','), params: Object.fromEntries(refs) });
  }
  return result;
}

/**
 * @param {number} size
 * @returns {number}
 */
const rowCount = (size) => Math.max(0, Math.trunc(size));

/**
 * @param {Record<string, string | undefined>} env
 * @returns {Promise<Database>}
 */
export async function openDatabase(env) {
  const { default: oracle } = await import('oracledb');
  oracle.outFormat = oracle.OUT_FORMAT_OBJECT;
  oracle.fetchAsString = [oracle.CLOB];
  const pool = await oracle.createPool({
    user: env.ORACLE_USER,
    password: env.ORACLE_PASSWORD,
    connectString: env.ORACLE_CONNECT_STRING,
    configDir: env.ORACLE_WALLET_DIR,
    walletLocation: env.ORACLE_WALLET_DIR,
    walletPassword: env.ORACLE_WALLET_PASSWORD,
    // Two connections stay open so a page's parallel requests do not each wait for a new Autonomous Database session.
    poolMin: 2,
    poolMax: 5,
    queueTimeout: 5000,
  });
  const setup = await pool.getConnection();
  try {
    // The previous pod can still be using these tables during a rolling deployment.
    await setup.execute('ALTER SESSION SET DDL_LOCK_TIMEOUT = 30');
    for (const ddl of schema) {
      try {
        await setup.execute(ddl);
      } catch (error) {
        const failure = /** @type {{ errorNum?: number }} */ (error);
        if (failure.errorNum !== 955) throw error;
      }
    }
    /** @type {Array<[string, number]>} */
    const upgrades = [];
    for (const [table, column, type] of addedColumns) upgrades.push([`ALTER TABLE ${table} ADD ${column} ${type}`, 1430]);
    upgrades.push([releaseVersionIndex, 955], ['ALTER TABLE kd_community_boards MODIFY (manager_id NULL)', 1451]);
    // Friend request deliveries carry the requester's actor ID, which is longer than a UUID.
    const columnResult = /** @type {{ rows?: unknown[] }} */ (/** @type {unknown} */ (await setup.execute(`SELECT data_length FROM user_tab_columns
      WHERE table_name = 'KD_WAKE_DELIVERIES' AND column_name = 'ITEM_ID'`)));
    const itemColumn = /** @type {{ DATA_LENGTH?: number } | undefined} */ (columnResult.rows?.[0]);
    const dataLength = itemColumn?.DATA_LENGTH;
    if (dataLength !== undefined && dataLength < 64) {
      await setup.execute('ALTER TABLE kd_wake_deliveries MODIFY (item_id VARCHAR2(64))');
    }
    for (const [ddl, existing] of upgrades) {
      try {
        await setup.execute(ddl);
      } catch (error) {
        const failure = /** @type {{ errorNum?: number }} */ (error);
        if (failure.errorNum !== existing) throw error;
      }
    }
    for (const table of retiredTables) {
      try {
        await setup.execute(`DROP TABLE ${table} PURGE`);
      } catch (error) {
        const failure = /** @type {{ errorNum?: number }} */ (error);
        if (failure.errorNum !== 942) throw error;
      }
    }
  } finally {
    await setup.close();
  }

  return /** @type {Database} */ ({
    /**
     * @template T
     * @param {(sql: Sql) => T | Promise<T>} fn
     * @returns {Promise<T>}
     */
    async transaction(fn) {
      /** @type {Array<() => void>} */
      const committed = [];
      const connection = await pool.getConnection();
      connection.callTimeout = 10_000;
      try {
        /**
         * @param {string} query
         * @param {SqlParams} [params]
         * @returns {Promise<{ rows?: Array<Record<string, unknown>>, rowsAffected?: number }>}
         */
        async function execute(query, params = {}) {
          // Some portable bind names, such as :resource, are Oracle keywords.
          const statement = query.replace(/:([a-z_][a-z_0-9]*)/gi, ':p_$1');
          /** @type {Record<string, string | number | bigint | Date | Buffer | null | undefined | import('oracledb').BindParameter>} */
          const binds = {};
          for (const [key, value] of Object.entries(params)) {
            binds[`p_${key}`] = key === 'body' || key === 'url' || key === 'logo'
              ? { val: /** @type {string | null} */ (value || null), type: oracle.DB_TYPE_CLOB }
              : /** @type {string | number | bigint | Date | Buffer | null | undefined | import('oracledb').BindParameter} */ (
                /** @type {unknown} */ (value));
          }
          const result = await connection.execute(statement, binds);
          return /** @type {{ rows?: Array<Record<string, unknown>>, rowsAffected?: number }} */ (/** @type {unknown} */ (result));
        }
        /**
         * @param {string} query
         * @param {SqlParams} [params]
         * @returns {Promise<SqlRow[]>}
         */
        async function all(query, params) {
          const { rows } = await execute(query, params);
          /** @type {SqlRow[]} */
          const normalized = [];
          for (const row of rows ?? []) {
            /** @type {SqlRow} */
            const lower = {};
            for (const [key, value] of Object.entries(row)) lower[key.toLowerCase()] = value;
            normalized.push(lower);
          }
          return normalized;
        }
        /**
         * @param {string} query
         * @param {SqlParams} [params]
         * @returns {Promise<number>}
         */
        async function run(query, params) {
          const { rowsAffected } = await execute(query, params);
          return rowsAffected ?? 0;
        }
        const result = await fn({
          all,
          // Oracle runs Read Committed. FOR UPDATE waits for a competing writer and then returns its committed row.
          lock: (query, params) => all(`${query.trimEnd()} FOR UPDATE`, params),
          run,
          limit: (size) => ` FETCH FIRST ${rowCount(size)} ROWS ONLY`,
          afterCommit: (callback) => committed.push(callback),
        });
        await connection.commit();
        runAfterCommit(committed);
        return result;
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        await connection.close();
      }
    },
    close: () => pool.close(10),
  });
}
