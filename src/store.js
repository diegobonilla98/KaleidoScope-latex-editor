import { defaults, digest, engines, hashPattern, idPattern, maxFile, maxFiles, maxProject, MiB, validPath } from './shared.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const enforce = (condition, status, message) => {
  if (!condition) throw new HttpError(status, message);
};
export const json = (value, status = 200) => Response.json(value, {
  status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
});
export const statement = (env, sql, ...values) => env.DB.prepare(sql).bind(...values);
export const first = (env, sql, ...values) => statement(env, sql, ...values).first();
export const rows = async (env, sql, ...values) => (await statement(env, sql, ...values).all()).results;
export const run = (env, sql, ...values) => statement(env, sql, ...values).run();
export const readProject = row => ({
  ...JSON.parse(row.state), id: row.id, rev: row.rev, updated: row.updated, opened: row.opened
});
export const encodeKey = owner => encodeURIComponent(owner);
export const objectKey = (owner, hash) => `users/${encodeKey(owner)}/${hash}`;
export const validId = id => typeof id === 'string' && idPattern.test(id);

export async function boundedBytes(request, limit) {
  enforce(Number(request.headers.get('content-length')) <= limit, 413, 'Request exceeds the upload limit.');
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      enforce(length <= limit, 413, 'Request exceeds the upload limit.');
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel();
    throw error;
  }
  const output = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

export async function body(request, limit = 768 * 1024) {
  const bytes = await boundedBytes(request, limit);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HttpError(400, 'Invalid JSON request.');
  }
}

export async function saveObject(env, owner, bytes, expected) {
  const hash = await digest(bytes);
  enforce(!expected || hash === expected, 400, 'Upload checksum mismatch.');
  const key = objectKey(owner, hash);
  if (!await env.BUCKET.head(key)) await env.BUCKET.put(key, bytes);
  return { hash, size: bytes.byteLength };
}

export async function readText(env, owner, entry, byteLimit = 200 * 1024) {
  if (!entry || entry.size > byteLimit) return null;
  const object = await env.BUCKET.get(objectKey(owner, entry.hash));
  if (!object) throw new HttpError(409, 'Project content is unavailable.');
  return object.text();
}

export async function projectRow(env, owner, id, includeDeleted = false) {
  enforce(validId(id), 404, 'Project unavailable.');
  const row = await first(env, 'SELECT * FROM projects WHERE owner=? AND id=?', owner, id);
  enforce(row && (includeDeleted || !JSON.parse(row.state).deleted), 404, 'Project unavailable.');
  return row;
}

export function normalizeProject(value) {
  enforce(value && typeof value.title === 'string' && value.title.trim().length && value.title.length <= 160,
    400, 'Enter a project name of up to 160 characters.');
  enforce(value.files && typeof value.files === 'object' && !Array.isArray(value.files), 400, 'Invalid file manifest.');
  const files = Object.create(null);
  const entries = Object.entries(value.files);
  enforce(entries.length <= maxFiles, 413, 'The project has too many files.');
  let total = 0;
  for (const [path, entry] of entries) {
    enforce(validPath(path) && entry && typeof entry.hash === 'string' && hashPattern.test(entry.hash) &&
      Number.isInteger(entry.size) && entry.size >= 0 && entry.size <= maxFile, 400, 'Invalid file manifest entry.');
    const parents = path.split('/');
    while (parents.length > 1) {
      parents.pop();
      enforce(!Object.hasOwn(value.files, parents.join('/')), 400, 'A directory and file share the same path.');
    }
    files[path] = { hash: entry.hash, size: entry.size };
    total += entry.size;
  }
  enforce(total <= maxProject, 413, 'The project exceeds the total upload limit.');
  const main = value.main || '';
  enforce(main === '' || (typeof main === 'string' && /\.tex$/i.test(main) && Object.hasOwn(files, main)),
    400, 'Choose an existing .tex file as the main document.');
  enforce(engines.includes(value.engine), 400, 'Choose a supported LaTeX engine.');
  enforce(Array.isArray(value.directories ?? []), 400, 'Invalid project directories.');
  const state = {
    title: value.title.trim(), files, main, engine: value.engine, archived: value.archived === true,
    deleted: value.deleted === true, directories: [...new Set(value.directories ?? [])]
  };
  enforce(Array.isArray(value.directories ?? []) && state.directories.length <= maxFiles &&
    state.directories.every(path => validPath(path) && !Object.hasOwn(files, path) &&
      !path.split('/').slice(0, -1).some((_, index, parts) => Object.hasOwn(files, parts.slice(0, index + 1).join('/')))),
    400, 'Invalid project directories.');
  enforce(new TextEncoder().encode(JSON.stringify(state)).length < 700 * 1024, 413, 'Project manifest is too large.');
  return state;
}

export async function checkObjects(env, owner, state, previous = { files: {} }) {
  const known = new Set(Object.values(previous.files).map(entry => `${entry.hash}:${entry.size}`));
  const entries = [...new Map(Object.values(state.files).map(entry => [`${entry.hash}:${entry.size}`, entry])).values()]
    .filter(entry => !known.has(`${entry.hash}:${entry.size}`));
  for (let offset = 0; offset < entries.length; offset += 6) {
    await Promise.all(entries.slice(offset, offset + 6).map(async entry => {
      const stored = await env.BUCKET.head(objectKey(owner, entry.hash));
      enforce(stored?.size === entry.size, 409, 'Upload the changed project files before saving.');
    }));
  }
}

export async function createProject(env, owner, value, message = 'Created project') {
  const state = normalizeProject({ ...value, deleted: false });
  await checkObjects(env, owner, state);
  const id = crypto.randomUUID();
  const rev = crypto.randomUUID();
  const now = Date.now();
  const serialized = JSON.stringify(state);
  await env.DB.batch([
    statement(env, 'INSERT INTO projects VALUES(?,?,?,?,?,?)', owner, id, rev, serialized, now, now),
    statement(env, 'INSERT INTO revisions VALUES(?,?,?,?,?,?)', owner, id, rev, serialized, message, now)
  ]);
  return { ...state, id, rev, updated: now, opened: now };
}

export async function commit(env, owner, row, expected, value, message, proposal) {
  enforce(row.rev === expected, 409, 'This project changed in another session. Keep your draft and reload to compare.');
  const state = normalizeProject(value);
  const previous = JSON.parse(row.state);
  await checkObjects(env, owner, state, previous);
  const rev = crypto.randomUUID();
  const now = Date.now();
  const serialized = JSON.stringify(state);
  const before = statement(env, `INSERT INTO revisions
    SELECT owner,id,rev,state,?,? FROM projects WHERE owner=? AND id=? AND rev=?
    ON CONFLICT(owner,project,rev) DO NOTHING`, 'Before ' + message.toLowerCase(), now - 1, owner, row.id, expected);
  const condition = proposal ? " AND EXISTS (SELECT 1 FROM proposals WHERE owner=? AND project=? AND id=? AND status='pending')" : '';
  const args = proposal ? [owner, row.id, proposal] : [];
  const update = statement(env, 'UPDATE projects SET rev=?,state=?,updated=? WHERE owner=? AND id=? AND rev=?' + condition,
    rev, serialized, now, owner, row.id, expected, ...args);
  const after = statement(env, `INSERT INTO revisions
    SELECT owner,id,rev,state,?,? FROM projects WHERE owner=? AND id=? AND rev=?`,
    message.slice(0, 120), now, owner, row.id, rev);
  const actions = [update];
  if (message !== 'Autosave') actions.unshift(before), actions.push(after);
  if (proposal) actions.push(statement(env, `UPDATE proposals SET status='applied' WHERE owner=? AND project=? AND id=?
    AND EXISTS (SELECT 1 FROM projects WHERE owner=? AND id=? AND rev=?)`,
    owner, row.id, proposal, owner, row.id, rev));
  const result = await env.DB.batch(actions);
  enforce(result[message === 'Autosave' ? 0 : 1].meta.changes === 1, 409, 'A newer revision already exists.');
  return { ...state, id: row.id, rev, updated: now, opened: row.opened };
}

export async function preferences(env, owner) {
  const data = await first(env, 'SELECT settings,credential FROM preferences WHERE owner=?', owner);
  return { settings: { ...defaults, ...JSON.parse(data?.settings ?? '{}') }, credential: data?.credential ?? null };
}

export function normalizePreferences(input) {
  const settings = { ...defaults };
  if (['light', 'dark'].includes(input.theme)) settings.theme = input.theme;
  if (['Mod-Enter', 'Mod-Shift-Enter'].includes(input.compileShortcut)) settings.compileShortcut = input.compileShortcut;
  settings.autoCompile = input.autoCompile === true;
  if (['low', 'medium', 'high'].includes(input.effort)) settings.effort = input.effort;
  for (const [name, min, max] of [['delay', 1000, 30000], ['monthlyBudget', 1, 1000], ['maxTurns', 1, 10], ['maxOutput', 500, 12000]]) {
    if (Number.isInteger(input[name]) && input[name] >= min && input[name] <= max) settings[name] = input[name];
  }
  if (typeof input.model === 'string' && /^[a-z0-9.-]{1,60}$/.test(input.model)) settings.model = input.model;
  settings.hiddenPanels = Array.isArray(input.hiddenPanels) ?
    [...new Set(input.hiddenPanels.filter(name => ['files', 'pdf', 'assistant'].includes(name)))] : ['assistant'];
  const supplied = input.panelSizes;
  if (supplied && typeof supplied === 'object') {
    settings.panelSizes = {
      files: Math.min(430, Math.max(160, Number(supplied.files) || 205)),
      assistant: Math.min(435, Math.max(180, Number(supplied.assistant) || 285)),
      pdf: Math.min(60, Math.max(23, Number(supplied.pdf) || 34))
    };
  }
  return settings;
}

export async function secretKey(env) {
  enforce(typeof env.KEY_ENCRYPTION === 'string' && env.KEY_ENCRYPTION.length >= 40, 503,
    'API credential storage is awaiting a server encryption secret.');
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(env.KEY_ENCRYPTION));
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function setCredential(env, owner, key) {
  enforce(key === null || (typeof key === 'string' && /^sk-[A-Za-z0-9_-]{20,300}$/.test(key)), 400, 'Enter a valid OpenAI API key.');
  let encrypted = null;
  if (key !== null) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({
      name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(owner)
    }, await secretKey(env), new TextEncoder().encode(key)));
    encrypted = btoa(String.fromCharCode(...iv, ...ciphertext));
  }
  await run(env, `INSERT INTO preferences(owner,settings,credential) VALUES(?, '{}', ?)
    ON CONFLICT(owner) DO UPDATE SET credential=excluded.credential`, owner, encrypted);
}

export async function getCredential(env, owner) {
  const { credential } = await preferences(env, owner);
  if (!credential && env.OPENAI_API_KEY) return env.OPENAI_API_KEY;
  enforce(credential, 412, 'Add your OpenAI API key in Settings.');
  try {
    const bytes = Uint8Array.from(atob(credential), char => char.charCodeAt(0));
    const plain = await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(owner)
    }, await secretKey(env), bytes.slice(12));
    return new TextDecoder().decode(plain);
  } catch {
    throw new HttpError(503, 'The stored key could not be decrypted. Replace it in Settings.');
  }
}

export const maxUpload = Math.max(maxFile, MiB);
