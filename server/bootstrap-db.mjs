import oracledb from 'oracledb';

const { ORACLE_ADMIN_PASSWORD, ORACLE_PASSWORD, ORACLE_CONNECT_STRING, ORACLE_WALLET_DIR, ORACLE_WALLET_PASSWORD } = process.env;
if (!/^[A-Za-z0-9!]{20,64}$/.test(ORACLE_PASSWORD || '')) throw new Error('Missing or invalid application database password');

const connection = await oracledb.getConnection({
  user: 'ADMIN', password: ORACLE_ADMIN_PASSWORD, connectString: ORACLE_CONNECT_STRING,
  configDir: ORACLE_WALLET_DIR, walletLocation: ORACLE_WALLET_DIR, walletPassword: ORACLE_WALLET_PASSWORD,
});
try {
  const { rows } = await connection.execute("SELECT 1 FROM all_users WHERE username = 'KONGROO_APP'");
  if (!rows.length) await connection.execute(`CREATE USER KONGROO_APP IDENTIFIED BY "${ORACLE_PASSWORD}"`);
  await connection.execute('GRANT CREATE SESSION, CREATE TABLE TO KONGROO_APP');
  await connection.execute('ALTER USER KONGROO_APP QUOTA 512M ON DATA');
  console.log('Kongroo application database user ready');
} catch (error) {
  console.error('Application database user setup failed', error.code || error.name);
  process.exitCode = 1;
} finally {
  await connection.close();
}
