'use strict';

/**
 * Antigravity Stats WebUI — 本地回环 HTTP 服务（仅监听 127.0.0.1）
 * 提供 REST JSON API，并在构建后直接托管 web/dist 静态资源。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const collector = require('./collector');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(PROJECT_ROOT, 'web', 'dist');
const DEFAULT_PORT = 56789;
const MAX_PORT_ATTEMPTS = 20;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

function parseCliArgs(argv) {
  const args = { port: null, noOpen: false, agDir: null, agCliDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-open') args.noOpen = true;
    else if (a === '--port' && argv[i + 1]) args.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) args.port = Number(a.slice(7));
    else if (a === '--ag-dir' && argv[i + 1]) args.agDir = argv[++i];
    else if (a === '--ag-cli-dir' && argv[i + 1]) args.agCliDir = argv[++i];
  }
  return args;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('请求体超出大小限制'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

function serveStaticFile(reqPath, res) {
  if (!fs.existsSync(DIST_DIR)) {
    res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><body style="font-family:sans-serif;background:#090d16;color:#e2e8f0;padding:40px">
      <h2>前端尚未构建</h2>
      <p>请先在项目目录执行 <code>npm run build</code>，或使用 <code>npm run dev</code> 启动开发模式。</p>
    </body></html>`);
    return;
  }

  let cleanPath = decodeURIComponent(reqPath.split('?')[0]);
  if (cleanPath === '/' || cleanPath === '') cleanPath = '/index.html';
  const resolved = path.resolve(DIST_DIR, '.' + cleanPath);
  if (!resolved.startsWith(DIST_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  let targetFile = resolved;
  if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
    // SPA 回退到 index.html
    targetFile = path.join(DIST_DIR, 'index.html');
  }
  if (!fs.existsSync(targetFile)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(targetFile).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl = ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable';
  res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': cacheControl });
  fs.createReadStream(targetFile).pipe(res);
}

function openBrowser(url) {
  if (process.env.AG_NO_BROWSER_OPEN === '1') return;
  try {
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {}
}

function createAppServer() {
  return http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;

    // 仅允许本地回环 Origin
    const origin = String(req.headers.origin || '').trim();
    if (origin && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      if (pathname === '/api/health' && req.method === 'GET') {
        const force = reqUrl.searchParams.get('force') === '1';
        return sendJson(res, 200, collector.getHealth({ force }));
      }

      if (pathname === '/api/overview' && req.method === 'GET') {
        const period = reqUrl.searchParams.get('period') || 'all';
        const source = reqUrl.searchParams.get('source') || 'all';
        const force = reqUrl.searchParams.get('force') === '1';
        return sendJson(res, 200, collector.getOverview({ period, source, force }));
      }

      if (pathname === '/api/sessions' && req.method === 'GET') {
        const source = reqUrl.searchParams.get('source') || 'all';
        const status = reqUrl.searchParams.get('status') || 'all';
        const q = reqUrl.searchParams.get('q') || '';
        const sort = reqUrl.searchParams.get('sort') || 'active';
        const force = reqUrl.searchParams.get('force') === '1';
        return sendJson(res, 200, collector.getSessions({ source, status, q, sort, force }));
      }

      if (pathname.startsWith('/api/sessions/') && req.method === 'GET') {
        const sid = decodeURIComponent(pathname.slice('/api/sessions/'.length));
        const source = reqUrl.searchParams.get('source') || null;
        const detail = collector.getSessionDetail(sid, { source });
        const statusCode = detail.ok ? 200 : (detail.code === 'SESSION_NOT_FOUND' ? 404 : 400);
        return sendJson(res, statusCode, detail);
      }

      if (pathname === '/api/calls' && req.method === 'GET') {
        const params = {
          source: reqUrl.searchParams.get('source') || 'all',
          model: reqUrl.searchParams.get('model') || '',
          sessionId: reqUrl.searchParams.get('sessionId') || '',
          status: reqUrl.searchParams.get('status') || 'all',
          dateFrom: reqUrl.searchParams.get('dateFrom') || '',
          dateTo: reqUrl.searchParams.get('dateTo') || '',
          q: reqUrl.searchParams.get('q') || '',
          page: Number(reqUrl.searchParams.get('page') || 1),
          pageSize: Number(reqUrl.searchParams.get('pageSize') || 50),
          force: reqUrl.searchParams.get('force') === '1'
        };
        return sendJson(res, 200, collector.getCalls(params));
      }

      if (pathname === '/api/pricing' && req.method === 'GET') {
        return sendJson(res, 200, collector.getPricingConfig());
      }

      if (pathname === '/api/pricing' && (req.method === 'PUT' || req.method === 'POST')) {
        const body = await readJsonBody(req);
        if (body.resetAll === true) {
          const result = collector.resetAllCustomPricing();
          return sendJson(res, result.ok ? 200 : 400, { ...result, config: collector.getPricingConfig() });
        }
        const rules = body.rules || [{
          inputPerMillion: body.inputPerMillion,
          cacheReadPerMillion: body.cacheReadPerMillion,
          outputPerMillion: body.outputPerMillion
        }];
        const result = collector.saveCustomPricing(body.modelKey, rules);
        return sendJson(res, result.ok ? 200 : 400, { ...result, config: collector.getPricingConfig() });
      }

      if (pathname.startsWith('/api/pricing/') && req.method === 'DELETE') {
        const modelKey = decodeURIComponent(pathname.slice('/api/pricing/'.length));
        const result = collector.deleteCustomPricing(modelKey);
        return sendJson(res, result.ok ? 200 : 400, { ...result, config: collector.getPricingConfig() });
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { ok: false, error: '未知的 API 路径' });
      }

      serveStaticFile(pathname, res);
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || '服务器内部错误' });
    }
  });
}

async function startServer(options = {}) {
  const preferredPort = Number(options.port || process.env.PORT || DEFAULT_PORT);
  if (options.agDir) process.env.AG_DIR = options.agDir;
  if (options.agCliDir) process.env.AG_CLI_DIR = options.agCliDir;

  let server = null;
  let boundPort = preferredPort;

  for (let i = 0; i < MAX_PORT_ATTEMPTS; i++) {
    const candidate = preferredPort + i;
    const srv = createAppServer();
    try {
      await new Promise((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(candidate, '127.0.0.1', () => {
          server = srv;
          boundPort = candidate;
          resolve();
        });
      });
      break;
    } catch (err) {
      if (err && err.code === 'EADDRINUSE') continue;
      throw err;
    }
  }

  if (!server) {
    throw new Error(`无法在 127.0.0.1:${preferredPort}~${preferredPort + MAX_PORT_ATTEMPTS - 1} 启动服务`);
  }

  const url = `http://127.0.0.1:${boundPort}`;
  console.log(`\n  Antigravity Stats WebUI 已启动`);
  console.log(`  访问地址: ${url}`);
  console.log(`  运行模式: 纯离线只读 (仅监听 127.0.0.1)\n`);

  if (!options.noOpen) {
    openBrowser(url);
  }

  return { server, port: boundPort, url };
}

if (require.main === module) {
  const cliArgs = parseCliArgs(process.argv.slice(2));
  startServer(cliArgs).catch((err) => {
    console.error('[server] 启动失败:', err.message);
    process.exit(1);
  });
}

module.exports = { createAppServer, startServer };
