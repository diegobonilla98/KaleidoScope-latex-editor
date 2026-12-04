import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { mkdir, readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';

await mkdir('.local', { recursive: true });
const engine = new Miniflare({
  modules: true, scriptPath: 'dist/server/index.js', compatibilityDate: '2026-04-15',
  d1Databases: { DB: 'kaleidoscope' }, r2Buckets: { BUCKET: 'kaleidoscope' },
  d1Persist: '.local/d1', r2Persist: '.local/r2',
  outboundService: async request => {
    const headers = new Headers(request.headers);
    headers.delete('host');
    headers.set('accept-encoding', 'identity');
    const body = ['GET', 'HEAD'].includes(request.method) ? undefined : request.body;
    const response = await fetch(request.url, { headers, method: request.method, body, duplex: 'half', redirect: 'manual' });
    const output = new Headers(response.headers);
    if (output.has('content-encoding')) {
      output.delete('content-encoding');
      output.delete('content-length');
    }
    return new Response(response.body, { status: response.status, headers: output });
  },
  bindings: { KEY_ENCRYPTION: 'local-development-key-not-used-on-any-hosted-deployment' }
});
const db = await engine.getD1Database('DB');
const exists = await db.prepare("SELECT name FROM sqlite_master WHERE name='projects'").first();
if (!exists) {
  const sql = await readFile('drizzle/0000_workspace.sql', 'utf8');
  await db.batch(sql.split(';').map(statement => statement.trim()).filter(Boolean).map(statement => db.prepare(statement)));
}

const port = 3876;
const server = createServer(async (req, res) => {
  try {
    const url = `http://127.0.0.1:${port}${req.url}`;
    const headers = new Headers(req.headers);
    headers.delete('host');
    headers.set('oai-authenticated-user-id', 'local-owner');
    const result = await engine.dispatchFetch(url, {
      method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Readable.toWeb(req), duplex: 'half',
    });
    res.writeHead(result.status, Object.fromEntries(result.headers));
    if (result.body) Readable.fromWeb(result.body).pipe(res);
    else res.end();
  } catch {
    res.writeHead(500).end('Local runtime error.');
  }
});
server.listen(port, '127.0.0.1', () => console.log(`KaleidoScope local dev at http://127.0.0.1:${port}`));
