import browser from '../dist/client/app.js';
import source from '../dist/client/source.txt';
import css from './ui.css';
import page from './index.html';
import pdfWorker from 'pdfjs-dist/build/pdf.worker.min.mjs';
import license from '../LICENSE';
import { api } from './api.js';
import { digest } from './shared.js';
import { HttpError, json } from './store.js';

const compiler = 'https://texlyre.github.io/texlyre-busytex/core/busytex/';
const scripts = {
  'busytex_pipeline.js': '2625186ee7b454049b5479a7b50476369e3d9c30bc6eb9435d85067cca5cd0d2',
  'busytex_biber.js': '1dfc8f07df938fde690303f67b108d8b9efc8039e60b56bac0f6586835fc7147',
  'busytex.js': '752060769b85f104ecb314f50a77786f0f4c098e2fe539e892416b13295cb95d',
  'busytex_worker.js': 'a38e756734f99d37bbdcaf7f315e332150f9f0a45ccb2adb551e54478ba664d1',
  'biber.js': 'f08b8db474874ea8213ee6146847c778d5cf4e00f7856237ad7c428484948868',
  'texlive-basic.js': '3f4f6006df549f8f36fe7262911b4b1c1943c24b9d45c9ac4521d0f09fd66fc3',
  'texlive-recommended.js': '4eabf4ca52f515c0be8fb60fcbca5080328ae2da601ea0e2b4b1ef58b6b85982',
  'texlive-extra.js': '3b604077e5d1a82d114681bc7cbbdd3d488235d6b42b7d28874335631dab66e4'
};
const modules = {
  'busytex.wasm': '8d1988fc58cd1611c3cbd6bd986c3e607e5ff44f1d94252207ff7aae4cee72e0',
  'biber.wasm': '6c2ddccf3b95e06b419d4aee5f88ef10ddec658ce760fabb34d7145371ff18c5'
};
const engineData = /^(biber\.data|texlive-(basic|recommended|extra)\.data)$/;
const headers = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()'
};
const staticResponse = (value, type, extra = {}) => new Response(value, { headers: {
  ...headers, 'content-type': type, 'cache-control': 'private, no-cache', ...extra
} });

async function compilerAsset(url, name) {
  const expected = scripts[name] || modules[name];
  if ((!expected && !engineData.test(name)) || !/^[a-z0-9._-]+$/.test(name)) return json({ error: 'Compiler asset unavailable.' }, 404);
  const asset = await fetch(compiler + name, { redirect: 'manual', headers: { 'accept-encoding': 'identity' } });
  if (!asset.ok) return json({ error: `Upstream compiler asset returned HTTP ${asset.status}.` }, 502);
  const root = url.origin + '/compiler/';
  const policy = `default-src 'none'; script-src ${root} 'wasm-unsafe-eval' 'unsafe-eval'; connect-src ${root}`;
  const assetHeaders = { 'content-security-policy': policy, 'cache-control': 'private, max-age=86400' };
  if (!expected) {
    const length = asset.headers.get('content-length');
    if (length && !asset.headers.get('content-encoding')) assetHeaders['content-length'] = length;
    return staticResponse(asset.body, 'application/octet-stream', assetHeaders);
  }
  const bytes = await asset.arrayBuffer();
  if (await digest(bytes) !== expected) return json({ error: 'The compiler asset differs from the verified release.' }, 502);
  if (name.endsWith('.wasm')) return staticResponse(bytes, 'application/wasm', assetHeaders);
  if (name === 'busytex_worker.js') {
    return staticResponse('console.log=()=>{};\n' + new TextDecoder().decode(bytes), 'text/javascript; charset=utf-8', assetHeaders);
  }
  return staticResponse(bytes, 'text/javascript; charset=utf-8', assetHeaders);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const owner = request.headers.get('oai-authenticated-user-id');
    try {
      if (!owner) {
        if (url.pathname === '/' && request.method === 'GET') return Response.redirect(url.origin + '/signin-with-chatgpt?return_to=%2F', 302);
        return json({ error: 'Sign in to your private workspace.' }, 401);
      }
      if (url.pathname.startsWith('/api/')) return await api(request, env, owner);
      if (request.method !== 'GET') return json({ error: 'Method unavailable.' }, 405);
      if (url.pathname === '/app.js') return staticResponse(browser, 'text/javascript; charset=utf-8');
      if (url.pathname === '/app.css') return staticResponse(css, 'text/css; charset=utf-8');
      if (url.pathname === '/pdf-worker.mjs') return staticResponse(pdfWorker, 'text/javascript; charset=utf-8');
      if (url.pathname === '/license') return staticResponse(license, 'text/plain; charset=utf-8');
      if (url.pathname === '/source.zip') return staticResponse(
        Uint8Array.from(atob(source), char => char.charCodeAt(0)), 'application/zip',
        { 'content-disposition': 'attachment; filename="KaleidoScope-source.zip"' }
      );
      if (url.pathname === '/favicon.ico') return new Response(null, { status: 204 });
      if (url.pathname.startsWith('/compiler/')) return await compilerAsset(url, url.pathname.slice(10));
      if (url.pathname === '/healthz') return json({ ok: true, database: Boolean(env.DB), objects: Boolean(env.BUCKET) });
      if (url.pathname === '/' || /^\/project\/[a-f0-9-]{36}$/.test(url.pathname)) {
        return staticResponse(page, 'text/html; charset=utf-8', {
          'content-security-policy': "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; worker-src 'self' blob:; frame-src blob:; form-action 'self'; base-uri 'none'"
        });
      }
      return json({ error: 'Page unavailable.' }, 404);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error('KaleidoScope request failed', error?.constructor?.name,
        url.pathname.startsWith('/compiler/') ? String(error.message).slice(0, 200) : '');
      return json({ error: 'The workspace could not complete this request.' }, 500);
    }
  }
};
