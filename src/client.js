import { BlobReader, BlobWriter, TextReader, Uint8ArrayReader, ZipReader, ZipWriter, configure } from '@zip.js/zip.js';
import { digest, maxFile, maxFiles, maxProject, validPath } from './shared.js';

configure({ useWebWorkers: false, useCompressionStream: true });

export async function request(path, method = 'GET', data, options = {}) {
  const headers = { 'x-kaleidoscope': '1' };
  if (data !== undefined && !(data instanceof Uint8Array)) headers['content-type'] = 'application/json';
  const response = await fetch('/api/' + path, {
    method, headers, body: data instanceof Uint8Array ? data : JSON.stringify(data), signal: options.signal
  });
  if (!response.ok) {
    const error = new Error((await response.json().catch(() => ({}))).error || `Request returned HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  if (options.stream) return response.body;
  if (options.bytes) return new Uint8Array(await response.arrayBuffer());
  return response.json();
}

export const loadBlob = (hash, signal) => request('objects/' + hash, 'GET', undefined, { bytes: true, signal });
export const loadText = async hash => new TextDecoder().decode(await loadBlob(hash));
export const timestamp = value => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(value);
export const sleepTick = () => new Promise(resolve => setTimeout(resolve, 0));

export async function upload(content, skipExisting = false) {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  if (bytes.length > maxFile) throw new Error('The per-file upload limit is 24 MiB.');
  const hash = await digest(bytes);
  if (skipExisting) {
    const head = await fetch('/api/objects/' + hash, { method: 'HEAD' });
    if (head.ok) return { hash, size: bytes.length };
  }
  return request('objects/' + hash, 'PUT', bytes);
}

export async function pool(values, task, workers = 4) {
  const pending = values.entries();
  const results = new Array(values.length);
  await Promise.all(Array.from({ length: Math.min(workers, values.length) }, async () => {
    for (const [index, value] of pending) results[index] = await task(value);
  }));
  return results;
}

async function entryBytes(entry, limit = maxFile) {
  const parts = [];
  let total = 0;
  await entry.getData(new WritableStream({
    write(chunk) {
      total += chunk.byteLength;
      if (total > entry.uncompressedSize || total > limit) throw new Error('A ZIP entry exceeds its declared size.');
      parts.push(chunk);
    }
  }), { checkSignature: true, checkOverlappingEntry: true });
  if (total !== entry.uncompressedSize) throw new Error('ZIP entry has an invalid size.');
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

export async function inspectZip(blob, backup = false) {
  if (blob.size > (backup ? 500 * 1024 * 1024 : maxProject)) throw new Error('The ZIP exceeds the import limit.');
  const zip = new ZipReader(new BlobReader(blob));
  const list = await zip.getEntries();
  if (list.length > (backup ? 12000 : maxFiles)) throw new Error('The ZIP contains too many entries.');
  const seen = new Set();
  let total = 0;
  for (const entry of list) {
    const path = entry.directory ? entry.filename.replace(/\/$/, '') : entry.filename;
    const mode = entry.unixMode ?? ((entry.externalFileAttributes ?? 0) >>> 16);
    if (!validPath(path) || seen.has(path) || entry.encrypted || (mode & 0xf000) === 0xa000) {
      await zip.close();
      throw new Error(`The archive contains an unsafe, encrypted or duplicate path: ${path}`);
    }
    seen.add(path);
    const limit = backup && path.startsWith('state/') ? 8 * 1024 * 1024 : maxFile;
    if (entry.uncompressedSize > limit) throw new Error(`An archive entry is too large: ${path}`);
    total += entry.uncompressedSize;
    if (total > (backup ? 750 * 1024 * 1024 : maxProject)) throw new Error('The extracted ZIP would exceed the total limit.');
  }
  return { zip, list };
}

export async function importProject(blob, onProgress) {
  const { zip, list } = await inspectZip(blob);
  const files = Object.create(null);
  const directories = [];
  let count = 0;
  try {
    await pool(list, async entry => {
      if (entry.directory) directories.push(entry.filename.replace(/\/$/, ''));
      else files[entry.filename] = await upload(await entryBytes(entry), true);
      onProgress?.(++count, list.length);
    }, 3);
    return { files, directories };
  } finally {
    await zip.close();
  }
}

export async function makeZip(project, onProgress) {
  const zip = new ZipWriter(new BlobWriter('application/zip'));
  for (const [path, entry] of Object.entries(project.files)) {
    onProgress?.(path);
    await zip.add(path, new Uint8ArrayReader(await loadBlob(entry.hash)));
  }
  for (const directory of project.directories ?? []) await zip.add(directory, null, { directory: true });
  return zip.close();
}

function hashesOf(data) {
  const hashes = new Set();
  const files = object => Object.values(object).forEach(entry => { if (entry) hashes.add(entry.hash); });
  files(data.state.files);
  for (const revision of data.revisions) files(JSON.parse(revision.state).files);
  for (const proposal of data.proposals) files(JSON.parse(proposal.changes));
  for (const build of data.builds) {
    const artifact = JSON.parse(build.artifact);
    for (const hash of [artifact.pdf, artifact.synctex, artifact.lastPdf, artifact.lastSync]) if (hash) hashes.add(hash);
  }
  return hashes;
}

export async function backup(onProgress) {
  const [projects, settings] = await Promise.all([request('projects'), request('settings')]);
  const zip = new ZipWriter(new BlobWriter('application/zip'));
  const hashes = new Set();
  delete settings.keyConfigured;
  delete settings.keyWritable;
  delete settings.usage;
  delete settings.models;
  await zip.add('backup.json', new TextReader(JSON.stringify({ version: 1, settings, ids: projects.map(project => project.id) })));
  for (const project of projects) {
    onProgress?.(`Backing up ${project.title}`);
    const data = await request(`projects/${project.id}/backup`);
    for (const hash of hashesOf(data)) hashes.add(hash);
    await zip.add(`state/${project.id}.json`, new TextReader(JSON.stringify(data)));
  }
  let count = 0;
  for (const hash of hashes) {
    onProgress?.(`Saving file ${++count} of ${hashes.size}`);
    await zip.add('objects/' + hash, new Uint8ArrayReader(await loadBlob(hash)), { level: 0 });
  }
  return zip.close();
}

export async function restoreBackup(blob, onProgress) {
  const { zip, list } = await inspectZip(blob, true);
  try {
    const byName = new Map(list.map(entry => [entry.filename, entry]));
    const parse = async entry => JSON.parse(new TextDecoder().decode(await entryBytes(entry, 8 * 1024 * 1024)));
    if (!byName.has('backup.json')) throw new Error('Select a KaleidoScope workspace backup.');
    const manifest = await parse(byName.get('backup.json'));
    if (manifest.version !== 1 || !Array.isArray(manifest.ids) || !manifest.settings) throw new Error('Unsupported backup format.');
    const projects = [];
    const hashes = new Set();
    for (const id of manifest.ids) {
      const entry = byName.get(`state/${id}.json`);
      if (!entry) throw new Error('Backup project record is missing.');
      const data = await parse(entry);
      for (const hash of hashesOf(data)) {
        if (!byName.has('objects/' + hash)) throw new Error('Backup object is missing.');
        hashes.add(hash);
      }
      projects.push(data);
    }
    let restored = 0;
    await pool([...hashes], async hash => {
      const bytes = await entryBytes(byName.get('objects/' + hash));
      if (await digest(bytes) !== hash) throw new Error('A backup file did not match its saved checksum.');
      await upload(bytes, true);
      onProgress?.(`Restored file ${++restored} of ${hashes.size}`);
    }, 3);
    for (const data of projects) {
      onProgress?.(`Restoring ${data.state.title}`);
      await request('projects/restore', 'POST', data);
    }
    await request('settings', 'PUT', manifest.settings);
    return projects.length;
  } finally {
    await zip.close();
  }
}

const draftDb = new Promise((resolve, reject) => {
  const database = indexedDB.open('kaleidoscope-recovery', 1);
  database.onupgradeneeded = () => database.result.createObjectStore('drafts', { keyPath: ['project', 'path'] });
  database.onsuccess = () => resolve(database.result);
  database.onerror = () => reject(database.error);
});
draftDb.catch(() => {});

async function drafts(mode, operation) {
  const db = await draftDb;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('drafts', mode);
    const result = operation(transaction.objectStore('drafts'));
    transaction.oncomplete = () => resolve(result.result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}
export const writeDraft = draft => drafts('readwrite', storage => storage.put(draft));
export const removeDraft = (project, path) => drafts('readwrite', storage => storage.delete([project, path]));
export const listDrafts = project => drafts('readonly', storage => storage.getAll(
  IDBKeyRange.bound([project, ''], [project, '\uffff'])));

export function download(content, name, type = 'application/octet-stream') {
  const url = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export function node(tag, attributes = {}, ...children) {
  const item = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key === 'class') item.className = value;
    else if (key.startsWith('on')) item.addEventListener(key.slice(2), value);
    else if (key === 'text') item.textContent = value;
    else if (value !== false && value != null) item.setAttribute(key, value === true ? '' : value);
  }
  item.append(...children.flat().filter(child => child != null));
  return item;
}

export function button(text, action, className = '', attributes = {}) {
  return node('button', { type: 'button', class: className, onclick: action, ...attributes }, text);
}

export function notice(message, isError = false) {
  const status = node('div', { class: isError ? 'toast error' : 'toast' }, message);
  document.querySelector('#notifications').append(status);
  setTimeout(() => status.remove(), isError ? 12000 : 4500);
}

document.addEventListener('click', event => {
  for (const opened of document.querySelectorAll('details.menu[open]')) {
    if (!opened.contains(event.target)) opened.open = false;
  }
});

document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  const opened = document.activeElement?.closest('details.menu[open]');
  if (!opened) return;
  event.preventDefault();
  opened.open = false;
  opened.querySelector('summary').focus();
});

export function menu(title, entries, accessibleName) {
  const details = node('details', { class: 'menu' }, node('summary', { 'aria-label': accessibleName }, title));
  const list = node('div', { class: 'menu-list' });
  for (const [label, action] of entries) list.append(button(label, event => {
    details.open = false;
    action(event);
  }));
  details.append(list);
  return details;
}

export function modal(title, content, wide = false) {
  const previous = document.querySelector('#dialog');
  if (previous.open) previous.close();
  const dialog = node('dialog', { id: 'dialog', class: wide ? 'wide' : '', 'aria-label': title });
  previous.replaceWith(dialog);
  dialog.replaceChildren(node('header', {}, node('h2', {}, title),
    button('×', () => dialog.close(), 'icon', { 'aria-label': 'Close dialog' })), content);
  dialog.showModal();
  return dialog;
}

export function ask(title, label, initial = '', submit = 'Continue') {
  return new Promise(resolve => {
    const input = node('input', { value: initial, required: true, maxlength: '384', autofocus: true });
    const form = node('form', { method: 'dialog', class: 'stack' }, node('label', {}, label, input),
      node('footer', {}, node('button', { type: 'submit', class: 'primary' }, submit)));
    const dialog = modal(title, form);
    form.addEventListener('submit', event => { event.preventDefault(); resolve(input.value.trim()); dialog.close(); });
    dialog.addEventListener('close', () => resolve(null), { once: true });
    input.select();
  });
}

export function confirmAction(title, text, label = 'Confirm') {
  return new Promise(resolve => {
    const dialog = modal(title, node('div', { class: 'stack' }, node('p', {}, text),
      node('footer', {}, button('Cancel', () => dialog.close()), button(label, () => {
        resolve(true);
        dialog.close();
      }, 'danger'))));
    dialog.addEventListener('close', () => resolve(false), { once: true });
  });
}
