import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { Miniflare } from 'miniflare';
import { digest } from '../src/shared.js';

const origin = 'http://localhost:8787';
let runtime;
let db;
let project;
let simulatedCalls = 0;
const privateKey = 'sk-' + 'test_fixture_'.repeat(4);
const source = String.raw`\documentclass{article}\begin{document}Original.\end{document}`;
const encode = value => new TextEncoder().encode(value);

async function openAiFixture(request) {
  assert.equal(new URL(request.url).hostname, 'api.openai.com');
  assert.equal(request.headers.get('authorization'), 'Bearer ' + privateKey);
  if (new URL(request.url).pathname.startsWith('/v1/models/')) return Response.json({ id: 'gpt-6.1-terra' });
  const outputs = [[{ type: 'function_call', call_id: 'fc_test1', name: 'replace_text',
    arguments: '{"path":"main.tex","original":"Original.","replacement":"Revised."}' }],
  [{ type: 'function_call', call_id: 'fc_test2', name: 'create_file',
    arguments: '{"path":"appendix/more.tex","content":"Additional analysis."}' }],
  [{ type: 'message', content: [{ type: 'output_text', text: 'Proposed two changes.' }] }]];
  const { tools, input } = await request.json();
  let output;
  if (tools?.[0]?.name === 'replace_selection') {
    assert.deepEqual(tools.map(tool => tool.name), ['replace_selection']);
    output = input.some(item => item.type === 'function_call_output') ? outputs.at(-1) :
      [{ type: 'function_call', call_id: 'fc_scope', name: 'replace_selection', arguments: '{"replacement":"compact"}' }];
  } else output = outputs[Math.min(simulatedCalls++, outputs.length - 1)];
  const events = [
    { type: 'response.output_text.delta', delta: output[0].type === 'message' ? 'Proposed two changes.' : '' },
    { type: 'response.completed', response: { output, usage: { input_tokens: 100, output_tokens: 40 } } }
  ];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

before(async () => {
  runtime = new Miniflare({
    modules: true, scriptPath: 'dist/server/index.js', compatibilityDate: '2026-04-15',
    d1Databases: { DB: 'test-workspace' }, r2Buckets: { BUCKET: 'test-workspace' },
    outboundService: openAiFixture, bindings: { KEY_ENCRYPTION: 'local-development-key-not-used-on-any-hosted-deployment' }
  });
  db = await runtime.getD1Database('DB');
  const sql = await readFile('drizzle/0000_workspace.sql', 'utf8');
  await db.batch(sql.split(';').map(value => value.trim()).filter(Boolean).map(value => db.prepare(value)));
});
after(async () => { await runtime?.dispose(); });

async function call(path, method = 'GET', data, owner = 'owner') {
  const headers = { origin, 'x-kaleidoscope': '1' };
  if (owner) headers['oai-authenticated-user-id'] = owner;
  return runtime.dispatchFetch(origin + '/api/' + path, { method, headers,
    body: data instanceof Uint8Array ? data : JSON.stringify(data) });
}

async function store(content) {
  const binary = encode(content);
  const hash = await digest(binary);
  const response = await call('objects/' + hash, 'PUT', binary);
  assert.equal(response.status, 200);
  return response.json();
}

test('create project, protect project and objects, reject cross-origin mutation, and detect concurrent revisions', async () => {
  const entry = await store(source);
  const created = await call('projects', 'POST', {
    title: 'Manuscript', engine: 'pdflatex', main: 'main.tex', files: { 'main.tex': entry }
  });
  assert.equal(created.status, 201);
  project = await created.json();
  assert.equal((await call('projects/' + project.id, 'GET', undefined, '')).status, 401);
  assert.equal((await call('projects/' + project.id, 'GET', undefined, 'different-owner')).status, 404);
  assert.equal((await call('objects/' + entry.hash, 'GET', undefined, 'different-owner')).status, 404);
  assert.equal((await call('objects/' + entry.hash)).status, 200);
  const cross = await runtime.dispatchFetch(origin + '/api/projects/' + project.id, {
    method: 'PUT', headers: { origin: 'https://unauthorized.example', 'x-kaleidoscope': '1',
      'oai-authenticated-user-id': 'owner' }, body: JSON.stringify(project)
  });
  assert.equal(cross.status, 403);
  const results = await Promise.all(['One', 'Two'].map(title =>
    call('projects/' + project.id, 'PUT', { ...project, title, message: 'Named checkpoint' })));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  project = await results.find(result => result.status === 200).json();
});

test('archive metadata and immutable history restore into an independent project', async () => {
  const backup = await (await call('projects/' + project.id + '/backup')).json();
  assert.ok(backup.revisions.length >= 2);
  const restored = await call('projects/restore', 'POST', backup);
  assert.equal(restored.status, 201);
  const copy = await restored.json();
  assert.notEqual(copy.id, project.id);
  assert.deepEqual(copy.files, project.files);
  const versions = await (await call('projects/' + copy.id + '/history')).json();
  assert.equal(versions.length, backup.revisions.length);
  const version = await (await call('projects/' + copy.id + '/history/' + versions.at(-1).rev)).json();
  assert.equal(version.title, 'Manuscript');
  assert.equal((await call('projects', 'POST', {
    ...project, files: { ...project.files, '../unsafe.tex': project.files['main.tex'] }
  })).status, 400);
});

test('encrypt key, stream mocked model events, stage two files, and reject without changing the manuscript', async () => {
  assert.equal((await call('settings/key', 'PUT', { key: privateKey })).status, 200);
  const secrets = await db.prepare('SELECT credential FROM preferences WHERE owner=?').bind('owner').first();
  assert.ok(secrets.credential && !secrets.credential.includes(privateKey));
  assert.equal((await call('settings/test', 'POST', {})).status, 200);
  assert.ok(!(await (await call('settings')).text()).includes(privateKey));
  const base = `projects/${project.id}`;
  const conversation = await (await call(base + '/conversations', 'POST', { title: 'Review' })).json();
  const result = await call(base + `/conversations/${conversation.id}/agent`, 'POST', {
    rev: project.rev, prompt: 'Revise the original test sentence and put extra analysis in the appendix.'
  });
  assert.equal(result.status, 200);
  const events = (await result.text()).trim().split('\n').map(line => JSON.parse(line));
  const id = events.find(event => event.type === 'done')?.proposalId;
  assert.ok(id);
  const proposal = await (await call(base + '/proposals/' + id)).json();
  assert.deepEqual(Object.keys(proposal.changes).sort(), ['appendix/more.tex', 'main.tex']);
  const unchanged = await (await call(base)).json();
  assert.equal(unchanged.rev, project.rev);
  assert.deepEqual(unchanged.files, project.files);
  const rejected = await call(base + '/proposals/' + id, 'PUT', { reject: true });
  assert.equal(rejected.status, 200);
  const after = await (await call(base)).json();
  assert.deepEqual(after.files, project.files);
  assert.equal((await call(base + '/proposals/' + id, 'PUT', { paths: ['main.tex'] })).status, 409);
});

test('stage a selected occurrence while preserving duplicate text and CRLF outside the range', async () => {
  const source = 'A small sample.\r\nA small sample.\r\nAn unchanged line.\r\n';
  const file = await store(source);
  const created = await (await call('projects', 'POST', {
    title: 'Selection fixture', engine: 'pdflatex', main: 'main.tex', files: { 'main.tex': file }
  })).json();
  const base = 'projects/' + created.id;
  const conversation = await (await call(base + '/conversations', 'POST', { title: 'Inline edit' })).json();
  const normalized = source.replace(/\r\n/g, '\n');
  const from = normalized.lastIndexOf('small');
  const endpoint = base + '/conversations/' + conversation.id + '/agent';
  const scope = { path: 'main.tex', from, to: from + 5, text: 'small' };
  const result = await call(endpoint, 'POST', { rev: created.rev, prompt: 'Improve wording.', inline: scope });
  assert.equal(result.status, 200);
  const events = (await result.text()).trim().split('\n').map(line => JSON.parse(line));
  const proposal = await (await call(base + '/proposals/' + events.at(-1).proposalId)).json();
  assert.deepEqual(Object.keys(proposal.changes), ['main.tex']);
  const staged = await (await call('objects/' + proposal.changes['main.tex'].hash)).text();
  assert.equal(staged, 'A small sample.\r\nA compact sample.\r\nAn unchanged line.\r\n');
  assert.equal((await call(endpoint, 'POST', {
    rev: created.rev, prompt: 'Improve wording.', inline: { ...scope, text: 'stale' }
  })).status, 409);
});
