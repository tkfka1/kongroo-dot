import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isolatedOracle } from '../server/test-support/oracle.mjs';

const image = 'gvenzl/oracle-free:23-slim-faststart';
const docker = (args, options) => (execFileSync('docker', args, { encoding: 'utf8', ...options }) ?? '').trim();
const shutdown = new AbortController();
process.once('SIGINT', () => shutdown.abort());
process.once('SIGTERM', () => shutdown.abort());

async function waitForOracle(container) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline && !shutdown.signal.aborted) {
    try {
      docker(['exec', '--user', 'oracle', container, 'healthcheck.sh'], { timeout: 8000, stdio: 'ignore' });
      return;
    } catch {
      await delay(1500, undefined, { signal: shutdown.signal });
    }
  }
  throw new Error('The Oracle test container did not become ready.');
}

let container;
try {
  const password = 'Kd1' + randomBytes(16).toString('hex');
  container = docker(['run', '--detach', '--rm', '--publish', '127.0.0.1::1521',
    '--env', 'ORACLE_PASSWORD', image], {
    env: { ...process.env, ORACLE_PASSWORD: password },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const settings = {
    KONGROO_TEST_ORACLE_PORT: docker(['inspect', '--format',
      '{{(index (index .NetworkSettings.Ports "1521/tcp") 0).HostPort}}', container]),
    KONGROO_TEST_ORACLE_PASSWORD: password,
  };
  await waitForOracle(container);
  const database = await isolatedOracle(settings, { observeLocks: true });
  const env = { ...process.env, ...settings, ...database.env };
  for (const key of ['ORACLE_WALLET_DIR', 'ORACLE_WALLET_PASSWORD']) delete env[key];
  const flags = process.argv.slice(2).filter((arg) => arg !== '--coverage');
  if (process.argv.includes('--coverage')) {
    await mkdir('coverage', { recursive: true });
    flags.push('--experimental-test-coverage', '--test-reporter=spec', '--test-reporter-destination=stdout',
      '--test-reporter=lcov', '--test-reporter-destination=coverage/lcov.info');
  }
  shutdown.signal.throwIfAborted();
  const tests = spawn(process.execPath, ['--test', '--test-concurrency=1', ...flags,
    'server/*.test.mjs', 'server/test/*.oracle.test.mjs'], {
    env, stdio: 'inherit', signal: shutdown.signal,
  });
  const [code] = await once(tests, 'exit');
  process.exitCode = code ?? 1;
} finally {
  if (container) docker(['stop', '--time', '2', container], { stdio: 'ignore' });
}
