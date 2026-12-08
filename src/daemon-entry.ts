import { readFile } from 'node:fs/promises';
import { AcpDaemon } from './daemon.ts';
import type { AcpDaemonOptions } from './daemon.ts';

function parseConfigPath(argv = process.argv.slice(2), env = process.env): string {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config' && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith('--config=')) return argv[i].slice('--config='.length);
  }
  if (env.DSH_ACP_DAEMON_CONFIG) return env.DSH_ACP_DAEMON_CONFIG;
  throw new Error('Usage: node dist/daemon.js --config <path-to-daemon-config.json>');
}

async function main(): Promise<void> {
  const configPath = parseConfigPath();
  const raw = await readFile(configPath, 'utf8');
  const config = JSON.parse(raw) as AcpDaemonOptions;
  if (!config || typeof config.socketPath !== 'string' || !config.socketPath) {
    throw new Error(`Invalid daemon config (${configPath}): socketPath is required`);
  }
  const daemon = new AcpDaemon({
    ...config,
    log: (msg) => console.error(`[dsh-acp-daemon] ${msg}`),
  });
  await daemon.start();
  console.log(`[dsh-acp-daemon] listening on ${config.socketPath} (pid=${process.pid})`);

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[dsh-acp-daemon] received ${signal}, shutting down...`);
    void daemon.close().then(
      () => process.exit(0),
      (error) => {
        console.error(`[dsh-acp-daemon] shutdown error: ${String(error)}`);
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error) => {
  console.error(`[dsh-acp-daemon] fatal: ${String(error)}`);
  process.exit(1);
});
