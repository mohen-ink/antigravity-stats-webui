'use strict';
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const isWin = process.platform === 'win32';

const apiProc = spawn(process.execPath, [path.join(root, 'server', 'index.js'), '--no-open'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env }
});

const webProc = spawn(
  isWin ? 'cmd.exe' : 'npx',
  isWin ? ['/c', 'npx', 'vite', '--config', 'web/vite.config.ts'] : ['vite', '--config', 'web/vite.config.ts'],
  {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env }
  }
);

function shutdown() {
  try { apiProc.kill(); } catch {}
  try { webProc.kill(); } catch {}
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
apiProc.on('exit', (code) => { if (code) console.error(`[api] exited with code ${code}`); });
webProc.on('exit', (code) => { if (code) console.error(`[web] exited with code ${code}`); });
