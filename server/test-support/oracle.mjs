import { randomBytes } from 'node:crypto';
import oracle from 'oracledb';

export async function isolatedOracle(settings = process.env, { observeLocks = false } = {}) {
  const port = Number(settings.KONGROO_TEST_ORACLE_PORT);
  const adminPassword = settings.KONGROO_TEST_ORACLE_PASSWORD;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !adminPassword) {
    throw new Error('Run npm test to start the disposable Oracle test database.');
  }
  const connectString = '127.0.0.1:' + port + '/FREEPDB1';
  const user = 'KD_TEST_' + randomBytes(8).toString('hex').toUpperCase();
  const password = 'Kd1' + randomBytes(16).toString('hex');
  const admin = await oracle.getConnection({ user: 'sys', password: adminPassword, connectString, privilege: oracle.SYSDBA });
  try {
    await admin.execute(`CREATE USER ${user} IDENTIFIED BY "${password}" QUOTA UNLIMITED ON USERS`);
    await admin.execute(`GRANT CREATE SESSION, CREATE TABLE, CREATE TRIGGER TO ${user}`);
    if (observeLocks) await admin.execute(`GRANT SELECT ON SYS.V_$SESSION TO ${user}`);
  } finally {
    await admin.close();
  }
  return {
    env: { ORACLE_USER: user, ORACLE_PASSWORD: password, ORACLE_CONNECT_STRING: connectString },
    async query(statement, binds = {}) {
      const connection = await oracle.getConnection({ user, password, connectString });
      try {
        const { rows, rowsAffected } = await connection.execute(statement, binds, {
          outFormat: oracle.OUT_FORMAT_OBJECT, autoCommit: true,
        });
        return rows?.map((row) => Object.fromEntries(
          Object.entries(row).map(([key, value]) => [key.toLowerCase(), value]),
        )) ?? rowsAffected ?? 0;
      } finally {
        await connection.close();
      }
    },
  };
}
