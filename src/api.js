import { maxFile, hashPattern, models, textFile, validPath } from './shared.js';
import { body, boundedBytes, checkObjects, commit, createProject, enforce, first, getCredential, HttpError, json,
  normalizePreferences, normalizeProject, objectKey, preferences, projectRow, readProject, readText, rows, run, saveObject,
  setCredential, statement, validId } from './store.js';
import { agent, completeAtCursor, usage } from './agent.js';

const tables = {
  revisions: ['rev', 'state', 'message', 'created'],
  conversations: ['id', 'title', 'updated'],
  messages: ['conversation', 'id', 'role', 'body', 'created'],
  proposals: ['id', 'base', 'changes', 'status', 'created'],
  builds: ['target', 'rev', 'artifact']
};
const period = 5 * 60 * 1000;
const templates = {
  cvpr: 'https://codeload.github.com/cvpr-org/author-kit/zip/refs/tags/CVPR2027-v1',
  neurips: 'https://media.neurips.cc/Conferences/NeurIPS2026/Formatting_Instructions_For_NeurIPS_2026.zip'
};

function artifactFields(input) {
  enforce(input && typeof input === 'object' && typeof input.log === 'string' &&
    (input.pdf == null || hashPattern.test(input.pdf)) && (input.synctex == null || hashPattern.test(input.synctex)),
    400, 'Invalid compilation artifact.');
  return {
    log: input.log.slice(-100000), pdf: input.pdf || null, synctex: input.synctex || null,
    selection: Array.isArray(input.selection) ? [...new Set(input.selection.filter(validPath))].sort() : [],
    ms: Number.isFinite(input.ms) ? Math.min(600000, Math.max(0, input.ms)) : 0,
    success: input.success === true && !!input.pdf, updated: Date.now()
  };
}

async function restoreBackup(env, owner, data) {
  const state = normalizeProject(data.state);
  const history = data.revisions ?? [];
  enforce(Array.isArray(history) && history.every(item => validId(item.rev) && typeof item.message === 'string' &&
    Number.isFinite(item.created)), 400, 'Invalid backup history.');
  const files = { ...state.files };
  for (const item of history) {
    const snapshot = normalizeProject(JSON.parse(item.state));
    for (const entry of Object.values(snapshot.files)) files['blob-' + entry.hash] = entry;
    item.state = JSON.stringify(snapshot);
  }
  for (const proposal of data.proposals ?? []) {
    for (const [path, entry] of Object.entries(JSON.parse(proposal.changes))) {
      enforce(validPath(path) && (!entry || hashPattern.test(entry.hash)), 400, 'Invalid backup proposal.');
      if (entry) files['blob-' + entry.hash] = entry;
    }
  }
  for (const item of data.builds ?? []) {
    const artifact = artifactFields(JSON.parse(item.artifact));
    for (const hash of [artifact.pdf, artifact.synctex].filter(Boolean)) {
      enforce(await env.BUCKET.head(objectKey(owner, hash)), 400, 'Backup compilation artifact is missing.');
    }
  }
  await checkObjects(env, owner, { files });
  const id = crypto.randomUUID();
  const rev = validId(data.rev) ? data.rev : crypto.randomUUID();
  const now = Date.now();
  const actions = [statement(env, 'INSERT INTO projects VALUES(?,?,?,?,?,?)',
    owner, id, rev, JSON.stringify(state), now, now)];
  for (const [table, columns] of Object.entries(tables)) {
    if (!data[table]?.length) continue;
    enforce(Array.isArray(data[table]) && data[table].every(row => columns.every(key =>
      typeof row[key] === 'string' || typeof row[key] === 'number')), 400, 'Invalid backup record.');
    const selection = columns.map(key => `json_extract(value,'$.${key}')`).join(',');
    actions.push(statement(env, `INSERT INTO ${table}(owner,project,${columns.join(',')})
      SELECT ?,?,${selection} FROM json_each(?)`, owner, id, JSON.stringify(data[table])));
  }
  await env.DB.batch(actions);
  return { ...state, id, rev, updated: now, opened: now };
}

export async function api(request, env, owner) {
  const [, , section, id, area, item, action] = new URL(request.url).pathname.split('/');
  const method = request.method;
  if (!['GET', 'HEAD'].includes(method)) {
    const origin = request.headers.get('origin');
    enforce(origin === new URL(request.url).origin && request.headers.get('x-kaleidoscope') === '1', 403, 'Invalid request origin.');
  }

  if (section === 'objects') {
    enforce(typeof id === 'string' && hashPattern.test(id), 404, 'File unavailable.');
    if (method === 'PUT') return json(await saveObject(env, owner, await boundedBytes(request, maxFile), id));
    if (method === 'HEAD') {
      const object = await env.BUCKET.head(objectKey(owner, id));
      return new Response(null, { status: object ? 200 : 404, headers: { 'cache-control': 'no-store' } });
    }
    if (method === 'GET') {
      const object = await env.BUCKET.get(objectKey(owner, id));
      enforce(object, 404, 'File unavailable.');
      return new Response(object.body, { headers: {
        'content-type': 'application/octet-stream', 'content-length': String(object.size),
        'x-content-type-options': 'nosniff', 'content-disposition': 'attachment', 'cache-control': 'private, no-store'
      } });
    }
  }

  if (section === 'settings') {
    if (!id && method === 'GET') {
      const { settings, credential } = await preferences(env, owner);
      return json({ ...settings, keyConfigured: Boolean(credential || env.OPENAI_API_KEY), keyWritable: Boolean(env.KEY_ENCRYPTION),
        usage: await usage(env, owner), models });
    }
    if (!id && method === 'PUT') {
      const value = await body(request);
      const settings = normalizePreferences(value);
      await run(env, `INSERT INTO preferences(owner,settings) VALUES(?,?)
        ON CONFLICT(owner) DO UPDATE SET settings=excluded.settings`, owner, JSON.stringify(settings));
      return json(settings);
    }
    if (id === 'key' && method === 'PUT') {
      await setCredential(env, owner, (await body(request)).key);
      return json({ saved: true });
    }
    if (id === 'test' && method === 'POST') {
      const key = await getCredential(env, owner);
      const { settings } = await preferences(env, owner);
      const response = await fetch('https://api.openai.com/v1/models/' + encodeURIComponent(settings.model), {
        headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20000)
      });
      enforce(response.ok, 422, `OpenAI model access check returned HTTP ${response.status}.`);
      return json({ model: settings.model });
    }
  }

  if (section === 'templates' && method === 'GET' && Object.hasOwn(templates, id)) {
    const source = await fetch(templates[id], { redirect: 'follow', signal: AbortSignal.timeout(30000) });
    enforce(source.ok, 502, 'The template publisher could not be reached.');
    return new Response(source.body, { headers: {
      'content-type': 'application/zip', 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff'
    } });
  }

  if (section !== 'projects') throw new HttpError(404, 'Endpoint unavailable.');
  if (!id && method === 'GET') {
    const projects = await rows(env, `SELECT id,rev,updated,opened,json_extract(state,'$.title') AS title,
      json_extract(state,'$.archived') AS archived,json_extract(state,'$.deleted') AS deleted,
      json_extract(state,'$.main') AS main FROM projects WHERE owner=? ORDER BY updated DESC`, owner);
    return json(projects);
  }
  if (!id && method === 'POST') return json(await createProject(env, owner, await body(request)), 201);
  if (id === 'restore' && method === 'POST') return json(await restoreBackup(env, owner, await body(request, 8 * 1024 * 1024)), 201);

  const row = await projectRow(env, owner, id, !area || area === 'backup' || area === 'history');
  const project = readProject(row);
  if (area === 'completion' && method === 'POST') return completeAtCursor(request, env, owner, project, await body(request, 32 * 1024));
  if (!area && method === 'GET') return json(project);
  if (!area && method === 'PUT') {
    const data = await body(request);
    const last = await first(env, 'SELECT max(created) AS timestamp FROM revisions WHERE owner=? AND project=?', owner, id);
    const message = (typeof data.message === 'string' && data.message.trim()) ||
      (Date.now() - (last?.timestamp ?? 0) > period ? 'Periodic checkpoint' : 'Autosave');
    return json(await commit(env, owner, row, data.rev, data, message));
  }
  if (area === 'open' && method === 'POST') {
    await run(env, 'UPDATE projects SET opened=? WHERE owner=? AND id=?', Date.now(), owner, id);
    return json(project);
  }
  if (area === 'duplicate' && method === 'POST') {
    return json(await createProject(env, owner, { ...project, title: project.title.slice(0, 149) + ' (copy)', archived: false },
      'Duplicated project'), 201);
  }
  if (area === 'history' && method === 'GET') {
    if (!item) return json(await rows(env,
      'SELECT rev,message,created FROM revisions WHERE owner=? AND project=? ORDER BY created DESC', owner, id));
    const snapshot = await first(env, 'SELECT state FROM revisions WHERE owner=? AND project=? AND rev=?', owner, id, item);
    enforce(snapshot, 404, 'Revision unavailable.');
    return json({ ...JSON.parse(snapshot.state), rev: item });
  }
  if (area === 'backup' && method === 'GET') {
    const data = { state: JSON.parse(row.state), rev: row.rev };
    for (const table of Object.keys(tables)) {
      data[table] = await rows(env, `SELECT ${tables[table].join(',')} FROM ${table} WHERE owner=? AND project=?`, owner, id);
    }
    return json(data);
  }
  if (area === 'builds') {
    const target = item || 'current';
    const proposal = target === 'current' ? null :
      await first(env, 'SELECT * FROM proposals WHERE owner=? AND project=? AND id=?', owner, id, target);
    enforce(target === 'current' || proposal, 404, 'Proposal unavailable.');
    const stored = await first(env, 'SELECT rev,artifact FROM builds WHERE owner=? AND project=? AND target=?', owner, id, target);
    const previous = stored && JSON.parse(stored.artifact);
    if (method === 'GET') return json(stored ? { ...previous, rev: stored.rev } : null);
    if (method === 'PUT') {
      const data = await body(request);
      const result = artifactFields(data);
      enforce(data.rev === row.rev && (!proposal || proposal.base === row.rev), 409, 'Compilation belongs to an older revision.');
      enforce(!proposal || (result.selection.length && result.selection.every(path =>
        Object.hasOwn(JSON.parse(proposal.changes), path))), 400, 'Invalid proposal selection.');
      for (const hash of [result.pdf, result.synctex].filter(Boolean)) {
        enforce(await env.BUCKET.head(objectKey(owner, hash)), 400, 'Compilation asset could not be found.');
      }
      result.lastPdf = result.success ? result.pdf : previous?.lastPdf ?? null;
      result.lastSync = result.success ? result.synctex : previous?.lastSync ?? null;
      await run(env, `INSERT INTO builds VALUES(?,?,?,?,?)
        ON CONFLICT(owner,project,target) DO UPDATE SET rev=excluded.rev,artifact=excluded.artifact`,
      owner, id, target, row.rev, JSON.stringify(result));
      return json(result);
    }
  }
  if (area === 'conversations') {
    if (!item && method === 'GET') return json(await rows(env,
      'SELECT id,title,updated FROM conversations WHERE owner=? AND project=? ORDER BY updated DESC', owner, id));
    if (!item && method === 'POST') {
      const conversation = crypto.randomUUID();
      const title = String((await body(request)).title || 'New conversation').trim().slice(0, 100);
      await run(env, 'INSERT INTO conversations VALUES(?,?,?,?,?)', owner, id, conversation, title, Date.now());
      return json({ id: conversation, title }, 201);
    }
    const conversation = await first(env, 'SELECT id FROM conversations WHERE owner=? AND project=? AND id=?', owner, id, item);
    enforce(conversation, 404, 'Conversation unavailable.');
    if (!action && method === 'GET') return json(await rows(env,
      'SELECT id,role,body,created FROM messages WHERE owner=? AND project=? AND conversation=? ORDER BY created,rowid',
      owner, id, item));
    if (action === 'agent' && method === 'POST') return agent(request, env, owner, project, item, await body(request));
  }
  if (area === 'proposals') {
    if (!item && method === 'GET') return json(await rows(env,
      'SELECT id,base,status,created FROM proposals WHERE owner=? AND project=? ORDER BY created DESC', owner, id));
    const proposal = await first(env, 'SELECT * FROM proposals WHERE owner=? AND project=? AND id=?', owner, id, item);
    enforce(proposal, 404, 'Proposal unavailable.');
    const changes = JSON.parse(proposal.changes);
    if (method === 'GET') return json({ ...proposal, changes, owner: undefined });
    if (method === 'PUT') {
      const data = await body(request);
      enforce(proposal.status === 'pending', 409, 'This proposal has already been resolved.');
      if (data.reject === true) {
        await run(env, "UPDATE proposals SET status='rejected' WHERE owner=? AND project=? AND id=? AND status='pending'", owner, id, item);
        return json({ rejected: true });
      }
      enforce(row.rev === proposal.base, 409, 'The project changed after this proposal was created.');
      const build = await first(env, 'SELECT artifact FROM builds WHERE owner=? AND project=? AND target=? AND rev=?',
        owner, id, item, row.rev);
      const selection = [...new Set(data.paths || [])].sort();
      enforce(selection.length && selection.every(path => Object.hasOwn(changes, path)), 400, 'Select proposed files.');
      const artifact = build && JSON.parse(build.artifact);
      enforce(artifact?.success && data.validation === artifact.pdf &&
        JSON.stringify(selection) === JSON.stringify(artifact.selection), 409, 'Compile the selected changes successfully before approval.');
      const files = Object.assign(Object.create(null), project.files);
      for (const path of selection) {
        if (changes[path]) files[path] = changes[path];
        else delete files[path];
      }
      enforce(!project.main || Object.hasOwn(files, project.main), 400, 'Keep the main document while approving changes.');
      return json(await commit(env, owner, row, row.rev, { ...project, files }, 'Applied AI proposal', item));
    }
  }
  if (area === 'text' && method === 'GET') {
    const path = new URL(request.url).searchParams.get('path');
    enforce(validPath(path) && textFile(path) && Object.hasOwn(project.files, path), 404, 'Source file unavailable.');
    return json(await readText(env, owner, project.files[path], maxFile));
  }
  throw new HttpError(404, 'Endpoint unavailable.');
}
