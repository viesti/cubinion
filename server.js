import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function parseArgs(argv) {
  const args = { port: 8080, host: '0.0.0.0', cert: null, key: null };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--port' && argv[i + 1]) {
      args.port = Number(argv[++i]);
    } else if (token === '--host' && argv[i + 1]) {
      args.host = argv[++i];
    } else if (token === '--cert' && argv[i + 1]) {
      args.cert = argv[++i];
    } else if (token === '--key' && argv[i + 1]) {
      args.key = argv[++i];
    }
  }
  return args;
}

function getLanAddresses() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const entries of Object.values(nets)) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        ips.push(entry.address);
      }
    }
  }
  return ips;
}

function resolveSafePath(urlPath) {
  const raw = decodeURIComponent(urlPath.split('?')[0]);
  const normalized = raw === '/' ? '/index.html' : raw;
  const target = path.resolve(ROOT_DIR, `.${normalized}`);
  if (target !== ROOT_DIR && !target.startsWith(`${ROOT_DIR}${path.sep}`)) {
    return null;
  }
  return target;
}

function handleRequest(req, res) {
  const filePath = resolveSafePath(req.url || '/');
  if (!filePath) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (statErr, stats) => {
    if (statErr || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

const args = parseArgs(process.argv.slice(2));
const useHttps = Boolean(args.cert && args.key);

const server = useHttps
  ? https.createServer(
      {
        cert: fs.readFileSync(args.cert),
        key: fs.readFileSync(args.key),
      },
      handleRequest,
    )
  : http.createServer(handleRequest);

server.listen(args.port, args.host, () => {
  const proto = useHttps ? 'https' : 'http';
  console.log(`Cubinion server running:`);
  console.log(`  Local: ${proto}://localhost:${args.port}`);
  for (const ip of getLanAddresses()) {
    console.log(`  LAN:   ${proto}://${ip}:${args.port}`);
  }
  if (!useHttps) {
    console.log(
      '\nNote: Mobile Web Bluetooth requires HTTPS on non-localhost URLs (use --cert and --key or host over HTTPS).',
    );
  }
});
