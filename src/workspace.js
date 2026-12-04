import { ask, button, confirmAction, download, listDrafts, loadBlob, loadText, makeZip, menu, modal, node, notice,
  pool, removeDraft, request, timestamp, upload, writeDraft } from './client.js';
import { compileProject, diagnostics, stopCompiler, syncLocations } from './compile.js';
import { buildEditor, PdfPreview, renderDiff } from './editor.js';
import { engines, inferMain, textFile, validPath } from './shared.js';
import { showHistory, showProposal } from './review.js';
import { Assistant } from './assistant.js';

const pdfTypes = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  svg: 'image/svg+xml', gif: 'image/gif', pdf: 'application/pdf' };
const engineLabels = ['pdfLaTeX', 'XeLaTeX', 'LuaLaTeX'];
const baseName = path => path.split('/').at(-1);
const empty = text => node('div', { class: 'pane-empty' }, text);
const panel = (label, ...actions) => node('div', { class: 'panel-head' },
  node('h2', {}, label), node('div', { class: 'row' }, actions));

export class Workspace {
  constructor(root, project, settings, hooks) {
    this.root = root;
    this.project = project;
    this.settings = settings;
    this.hooks = hooks;
    this.tabs = [];
    this.sources = new Map();
    this.dirty = new Map();
    this.closedFolders = new Set();
    this.conflicted = false;
    this.links = { labels: new Map(), citations: new Map() };
    this.build = null;
    this.points = [];
    this.active = '';
    this.activeEdit = '';
    this.keyboard = event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        this.flush().then(ok => { if (ok) notice('Saved to cloud.'); });
      }
    };
    this.unloading = event => {
      if (this.dirty.size) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    this.online = () => { if (this.dirty.size && !this.conflicted) this.flush(); };
  }

  api(suffix = '', method = 'GET', data, options) {
    return request(`projects/${this.project.id}${suffix}`, method, data, options);
  }

  showError(error) { notice(error.message || String(error), true); }

  async start() {
    this.compose();
    window.addEventListener('keydown', this.keyboard);
    window.addEventListener('beforeunload', this.unloading);
    window.addEventListener('online', this.online);
    const [cached, drafts] = await Promise.all([this.api('/builds').catch(() => null), listDrafts(this.project.id).catch(() => [])]);
    for (const draft of drafts) {
      if (!Object.hasOwn(this.project.files, draft.path)) {
        this.dirty.set(draft.path, draft);
        this.conflicted = true;
      } else if (draft.content !== await loadText(this.project.files[draft.path].hash)) {
        this.dirty.set(draft.path, draft);
        if (this.project.files[draft.path].hash !== draft.base) this.conflicted = true;
      } else await removeDraft(this.project.id, draft.path).catch(() => {});
    }
    if (this.dirty.size) {
      if (this.conflicted) this.status('Draft conflict', true);
      else { this.status('Recovering draft…'); this.flush(); }
    }
    if (this.project.main || Object.keys(this.project.files).length) {
      await this.openFile(this.project.main || Object.keys(this.project.files)[0]);
    }
    this.indexSources();
    if (cached) {
      this.build = cached;
      await this.showBuild(cached).catch(error => this.showError(error));
    }
    this.assistant.start();
  }

  compose() {
    this.fileTree = node('div', { class: 'file-tree', 'aria-label': 'Project files' });
    this.outline = node('div', { class: 'outline' });
    this.tabBar = node('div', { class: 'source-tabs', role: 'tablist', 'aria-label': 'Open files' });
    this.editorHost = node('div', { class: 'editor-host', hidden: true });
    this.assetHost = node('div', { class: 'asset-host' }, empty('Choose or create a source file.'));
    this.editorFoot = node('div', { class: 'editor-footer' }, node('span', {}, 'Select a source file'));
    this.inline = node('div', { class: 'inline-tools', hidden: true });
    this.pdfArea = node('div', { class: 'pdf-area' }, empty('Compile the main document to see its PDF.'));
    this.pageLabel = node('span', { class: 'page-count' }, '—');
    this.log = node('div', { class: 'log-content' }, empty('Compilation diagnostics appear here.'));
    this.logDrawer = node('details', { class: 'log-drawer' }, node('summary', {}, 'Compilation log'), this.log);
    this.saveStatus = node('button', { type: 'button', class: 'save-status', onclick: () =>
      this.conflicted ? this.recover() : this.flush() }, 'Saved');
    this.buildStatus = node('span', { class: 'build-status', role: 'status' });
    this.compileButton = button('Compile', () => this.building ? stopCompiler() : this.compile(), 'primary');
    this.preview = new PdfPreview(this.pdfArea, this.pageLabel, point => this.inverse(point));
    this.assistant = new Assistant(this);
    const fileActions = menu('Add', [
      ['New file', () => this.newFile()], ['New folder', () => this.newFolder()],
      ['Upload files', () => this.pickFiles()], ['Upload folder', () => this.pickFiles(true)]
    ]);
    this.left = node('aside', { class: 'work-panel files-panel' },
      panel('Files', fileActions, button('Search', () => this.search(), 'quiet')), this.fileTree,
      node('details', { class: 'outline-drawer', open: true }, node('summary', {}, 'Outline'), this.outline));
    this.source = node('section', { class: 'work-panel source-panel', 'aria-label': 'Source editor' },
      this.tabBar, this.editorHost, this.assetHost, this.inline, this.editorFoot);
    this.pdf = node('section', { class: 'work-panel pdf-panel', 'aria-label': 'Compiled PDF' },
      panel('Preview', this.buildStatus, menu('PDF', [['Download PDF', () => this.downloadPdf()],
        ['Download SyncTeX', () => this.downloadSync()], ['Locate source in PDF', () => this.forward()]])),
      this.pdfArea,
      node('div', { class: 'pdf-nav row' }, button('‹', () => this.preview.turn(-1), 'icon', { 'aria-label': 'Previous page' }),
        this.pageLabel, button('›', () => this.preview.turn(1), 'icon', { 'aria-label': 'Next page' }),
        node('span', { class: 'spacer' }), button('−', () => this.preview.scale(-.15), 'icon', { 'aria-label': 'Zoom out' }),
        button('+', () => this.preview.scale(.15), 'icon', { 'aria-label': 'Zoom in' })),
      this.logDrawer);
    this.panes = {
      files: this.left, source: this.source, pdf: this.pdf, assistant: this.assistant.root
    };
    this.grid = node('div', { class: 'work-grid', 'data-mobile': 'source' });
    this.activePane = 'source';
    const collapsed = this.settings.hiddenPanels ?? [];
    this.hidden = new Set(collapsed);
    const panelButtons = node('nav', { class: 'panel-tabs', 'aria-label': 'Workspace panels' });
    const panels = [['files', 'Files'], ['source', 'Editor'], ['pdf', 'PDF'], ['assistant', 'Assistant']];
    for (const [key, label] of panels) panelButtons.append(button(label, () => this.selectPanel(key, true), '', { 'data-pane': key }));
    this.panelButtons = panelButtons;
    const projectMenu = menu('Project', [
      ['Main document and engine', () => this.compileSettings()],
      ['Clean compile', () => this.compile(true)],
      ['Checkpoint', () => this.checkpoint()],
      ['Version history', () => showHistory(this)],
      ['Review AI proposals', () => this.assistant.proposals()],
      ['Export source ZIP', () => this.export()],
      ['Settings', this.hooks.settings]
    ]);
    this.root.replaceChildren(node('div', { class: 'workspace' },
      node('header', { class: 'work-header' },
        node('div', { class: 'work-title row' }, button('✳', this.hooks.back, 'home-icon', { 'aria-label': 'All projects' }),
          node('h1', { title: this.project.title }, this.project.title), this.saveStatus),
        node('div', { class: 'row work-actions' }, button('History', () => showHistory(this), 'desktop-only'), projectMenu, this.compileButton)),
      node('div', { class: 'work-tools' }, panelButtons,
        node('span', { class: 'engine-label' }, this.project.engine)),
      this.grid));
    this.editor = buildEditor(this.editorHost, {
      dark: this.settings.theme === 'dark', shortcut: this.settings.compileShortcut,
      compile: () => this.compile(), save: () => this.flush(), changed: value => this.changed(value),
      selection: state => this.updateStatus(state), complete: kind => this.complete(kind),
      assist: () => this.selectedAction('Rewrite the selected passage for clarity and academic tone.'),
      definition: () => this.definition()
    });
    this.grid.addEventListener('dragover', event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); });
    this.grid.addEventListener('drop', event => {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      this.uploadFiles([...event.dataTransfer.files]);
    });
    this.layout();
    this.renderTree();
  }

  layout() {
    const sizes = { files: 193, pdf: 33, assistant: 255, ...this.settings.panelSizes };
    const columns = { files: `${sizes.files}px`, source: 'minmax(260px,1fr)',
      pdf: `minmax(250px,${sizes.pdf}%)`, assistant: `${sizes.assistant}px` };
    const visible = Object.keys(this.panes).filter(name => !this.hidden.has(name));
    const desktop = matchMedia('(min-width: 1050px)').matches;
    this.grid.replaceChildren();
    const widths = [];
    for (const key of visible) {
      if (widths.length) {
        const sizingPane = key === 'source' ? visible[0] : key;
        const separator = node('div', { class: 'splitter', role: 'separator', tabindex: 0,
          'aria-label': `Resize ${sizingPane} panel`, 'aria-orientation': 'vertical' });
        const resize = delta => {
          if (sizingPane === 'pdf') sizes.pdf = Math.max(23, Math.min(60, sizes.pdf - delta * 100 / this.grid.clientWidth));
          else sizes[sizingPane] = Math.max(160, Math.min(435, sizes[sizingPane] + delta * (sizingPane === 'files' ? 1 : -1)));
          this.settings.panelSizes = sizes;
          const index = visible.indexOf(sizingPane) * 2;
          widths[index] = sizingPane === 'pdf' ? `minmax(250px,${sizes.pdf}%)` : `${sizes[sizingPane]}px`;
          this.grid.style.gridTemplateColumns = widths.join(' ');
        };
        separator.addEventListener('pointerdown', event => {
          separator.setPointerCapture(event.pointerId);
          let previous = event.clientX;
          const move = event => { resize(event.clientX - previous); previous = event.clientX; };
          separator.addEventListener('pointermove', move);
          separator.addEventListener('lostpointercapture', () => {
            separator.removeEventListener('pointermove', move);
            this.saveLayout();
            if (this.preview.pdf) this.preview.render().catch(() => {});
          }, { once: true });
        });
        separator.addEventListener('keydown', event => {
          if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
          resize(event.key === 'ArrowLeft' ? -12 : 12);
          this.saveLayout();
        });
        this.grid.append(separator);
        widths.push('5px');
      }
      this.grid.append(this.panes[key]);
      widths.push(columns[key]);
    }
    if (!desktop) {
      for (const key of Object.keys(this.panes)) if (this.hidden.has(key)) this.grid.append(this.panes[key]);
    }
    this.grid.style.gridTemplateColumns = widths.join(' ');
    this.grid.dataset.mobile = this.activePane;
    for (const item of this.panelButtons.children) {
      const state = desktop ? !this.hidden.has(item.dataset.pane) : this.activePane === item.dataset.pane;
      item.classList.toggle('selected', state);
      item.setAttribute('aria-pressed', String(state));
    }
  }

  selectPanel(key, toggle = false) {
    this.activePane = key;
    const desktop = matchMedia('(min-width: 1050px)').matches;
    if (desktop && toggle && key !== 'source') {
      if (this.hidden.has(key)) this.hidden.delete(key);
      else this.hidden.add(key);
      this.settings.hiddenPanels = [...this.hidden];
      this.saveLayout();
    } else if (this.hidden.has(key)) this.hidden.delete(key);
    this.layout();
    if (key === 'pdf' && this.preview.pdf) this.preview.render().catch(() => {});
  }

  saveLayout() {
    clearTimeout(this.layoutTimer);
    this.layoutTimer = setTimeout(() => request('settings', 'PUT', this.settings).catch(() => {}), 250);
  }

  configure(settings) {
    this.settings = settings;
    if (this.editor.view) {
      this.editor.configure?.(settings.theme === 'dark', settings.compileShortcut);
    }
  }

  status(message, alert = false) {
    this.saveStatus.textContent = message;
    this.saveStatus.classList.toggle('alert', alert);
  }

  changed(content) {
    const path = this.activeEdit;
    if (!path) return;
    const draft = { project: this.project.id, path, base: this.dirty.get(path)?.base ?? this.project.files[path]?.hash, content };
    this.dirty.set(path, draft);
    this.sources.set(path, { hash: 'draft', content });
    writeDraft(draft).catch(() => this.status('Local recovery unavailable', true));
    if (!this.conflicted) this.status(navigator.onLine ? 'Unsaved changes' : 'Offline · Draft saved');
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 800);
    clearTimeout(this.autoTimer);
    if (this.settings.autoCompile) this.autoTimer = setTimeout(() => { if (!this.building) this.compile(); }, this.settings.delay);
  }

  async flush() {
    clearTimeout(this.saveTimer);
    if (this.conflicted) return false;
    if (this.saving) {
      if (!await this.saving) return false;
      return this.dirty.size ? this.flush() : true;
    }
    if (!this.dirty.size) return true;
    const snapshot = [...this.dirty.values()];
    this.status('Saving…');
    this.saving = (async () => {
      try {
        const changes = await pool(snapshot, async draft => [draft.path, await upload(draft.content, true)]);
        this.project = await this.api('', 'PUT', {
          ...this.project, files: { ...this.project.files, ...Object.fromEntries(changes) }
        });
        for (const draft of snapshot) {
          const latest = this.dirty.get(draft.path);
          if (latest?.content === draft.content) {
            this.sources.set(draft.path, { hash: this.project.files[draft.path].hash, content: draft.content });
            this.dirty.delete(draft.path);
            await removeDraft(this.project.id, draft.path).catch(() => {});
          } else if (latest) {
            latest.base = this.project.files[draft.path].hash;
            await writeDraft(latest).catch(() => {});
          }
        }
        this.status(this.dirty.size ? 'Unsaved changes' : 'Saved');
        this.renderOutline();
        return true;
      } catch (error) {
        this.conflicted = error.status === 409;
        this.status(this.conflicted ? 'Draft conflict' : 'Save failed · Retry', true);
        if (navigator.onLine && !this.conflicted) this.showError(error);
        return false;
      }
    })();
    try { return await this.saving; } finally { this.saving = null; }
  }

  recover() {
    const open = async () => {
      try {
        const latest = await this.api();
        const paths = [...this.dirty.keys()];
        const list = node('div', { class: 'stack' }, node('p', {}, 'A newer cloud revision exists. Your draft is still on this device.'),
          paths.map(path => button(`Download draft · ${path}`, () => download(this.dirty.get(path).content, baseName(path), 'text/plain'))),
          button('Reload cloud revision and discard local drafts', async () => {
            if (!await confirmAction('Discard local drafts?', 'Download any drafts you want to keep first.', 'Discard drafts')) return;
            for (const path of paths) await removeDraft(this.project.id, path).catch(() => {});
            this.dirty.clear();
            this.conflicted = false;
            await this.replaceProject(latest);
          }, 'danger'));
        modal('Resolve save conflict', list);
      } catch (error) { this.showError(error); }
    };
    open();
  }

  async leave() {
    if (this.mutation) await this.mutation;
    if (this.dirty.size && !await this.flush() && !await confirmAction('Leave with unsaved drafts?',
      'Local recovery data may still be available in this browser when you reopen the project.', 'Leave project')) return false;
    clearTimeout(this.autoTimer);
    clearTimeout(this.saveTimer);
    if (this.building) stopCompiler();
    this.assistant.stop();
    this.preview.close();
    this.editor.view.destroy();
    this.assetPreview?.close();
    if (this.assetUrl) URL.revokeObjectURL(this.assetUrl);
    window.removeEventListener('keydown', this.keyboard);
    window.removeEventListener('beforeunload', this.unloading);
    window.removeEventListener('online', this.online);
    return true;
  }

  async replaceProject(project, open = this.active) {
    this.project = project;
    this.sources.clear();
    for (const path of this.tabs) this.editor.forget(path);
    this.active = '';
    this.activeEdit = '';
    this.tabs = this.tabs.filter(path => Object.hasOwn(project.files, path));
    this.renderTree();
    this.renderTabs();
    this.root.querySelector('.engine-label').textContent = this.project.engine;
    this.status('Saved');
    if (open && Object.hasOwn(project.files, open)) await this.openFile(open);
    else if (project.main) await this.openFile(project.main);
    else if (Object.keys(project.files).length) await this.openFile(Object.keys(project.files)[0]);
    else this.clearSource();
    this.indexSources();
  }

  async mutate(edit, message, open) {
    if (this.mutation) await this.mutation;
    if (!await this.flush()) return;
    this.status('Updating project…');
    const change = async () => {
      const changed = { ...this.project, files: Object.assign(Object.create(null), this.project.files),
        directories: [...(this.project.directories ?? [])] };
      await edit(changed);
      const result = await this.api('', 'PUT', { ...changed, message });
      await this.replaceProject(result, open);
      notice(message + '.');
    };
    this.mutation = change().catch(error => {
      this.status('Update failed', true);
      this.showError(error);
    });
    try { await this.mutation; } finally { this.mutation = null; }
  }

  async newFile() {
    const path = await ask('New source file', 'Project path', 'sections/untitled.tex', 'Create file');
    if (!path) return;
    await this.mutate(async project => {
      if (!validPath(path) || Object.hasOwn(project.files, path)) throw new Error('Choose a new, relative file path.');
      project.files[path] = await upload('', true);
      project.main ||= inferMain(project.files);
    }, 'Created file', path);
  }

  async newFolder() {
    const path = await ask('New folder', 'Project path', '', 'Create folder');
    if (!path) return;
    return this.mutate(project => { project.directories.push(path); }, 'Created folder');
  }

  async renameFile(path, directory) {
    const target = await ask(directory ? 'Move folder' : 'Move file', 'New project path', path, 'Move');
    if (!target || target === path) return;
    await this.mutate(project => {
      if (!validPath(target) || Object.hasOwn(project.files, target) || project.directories.includes(target) ||
        (directory && target.startsWith(path + '/'))) throw new Error('Choose an unused project path.');
      const move = name => name === path || (directory && name.startsWith(path + '/')) ? target + name.slice(path.length) : name;
      const updated = Object.create(null);
      for (const [name, entry] of Object.entries(project.files)) {
        const next = move(name);
        if (Object.hasOwn(updated, next)) throw new Error('Moving these files would overwrite another file.');
        updated[next] = entry;
      }
      project.files = updated;
      project.directories = project.directories.map(move);
      project.main = move(project.main);
    }, directory ? 'Moved folder' : 'Moved file', directory ? undefined : target);
  }

  async deleteFile(path, directory) {
    if (!await confirmAction(directory ? 'Delete folder?' : 'Delete file?', `“${path}” can be recovered from Version history.`, 'Delete')) return;
    await this.mutate(project => {
      const selected = name => name === path || (directory && name.startsWith(path + '/'));
      for (const name of Object.keys(project.files)) if (selected(name)) delete project.files[name];
      project.directories = project.directories.filter(name => !selected(name));
      if (selected(project.main)) project.main = inferMain(project.files);
    }, directory ? 'Deleted folder' : 'Deleted file');
  }

  pickFiles(directory = false) {
    const picker = node('input', { type: 'file', multiple: true, webkitdirectory: directory });
    picker.addEventListener('change', () => this.uploadFiles([...picker.files]));
    picker.click();
  }

  async uploadFiles(list) {
    if (!list.length) return;
    const paths = list.map(file => file.webkitRelativePath || file.name);
    const collisions = paths.filter(path => Object.hasOwn(this.project.files, path));
    if (collisions.length && !await confirmAction('Replace existing files?',
      collisions.slice(0, 5).join(', ') + (collisions.length > 5 ? ' and more' : ''), 'Replace files')) return;
    await this.mutate(async project => {
      if (paths.some(path => !validPath(path))) throw new Error('An upload path is invalid.');
      this.status('Uploading files…');
      const entries = await pool(list, async (file) => [file.webkitRelativePath || file.name,
        await upload(new Uint8Array(await file.arrayBuffer()), true)]);
      Object.assign(project.files, Object.fromEntries(entries));
      project.main ||= inferMain(project.files);
    }, list.length === 1 ? 'Uploaded file' : 'Uploaded files');
  }

  renderTree() {
    const tree = { name: '', children: new Map(), folders: true };
    const add = (path, directory) => {
      let cursor = tree;
      const parts = path.split('/');
      parts.forEach((name, index) => {
        if (!cursor.children.has(name)) cursor.children.set(name, { name, path: parts.slice(0, index + 1).join('/'),
          children: new Map(), folders: directory || index < parts.length - 1 });
        cursor = cursor.children.get(name);
      });
    };
    for (const path of this.project.directories ?? []) add(path, true);
    for (const path of Object.keys(this.project.files)) add(path, false);
    const display = (directory, level) => [...directory.children.values()]
      .sort((a, b) => Number(b.folders) - Number(a.folders) || a.name.localeCompare(b.name)).flatMap(entry => {
        const row = node('div', { class: 'file-row' + (this.active === entry.path ? ' active' : '') });
        row.style.setProperty('--level', level);
        const collapsed = this.closedFolders.has(entry.path);
        const toggle = () => {
          if (collapsed) this.closedFolders.delete(entry.path);
          else this.closedFolders.add(entry.path);
          this.renderTree();
        };
        const actions = [
          ['Move or rename', () => this.renameFile(entry.path, entry.folders)],
          ['Delete', () => this.deleteFile(entry.path, entry.folders)]
        ];
        if (!entry.folders && /\.tex$/i.test(entry.path) && this.project.main !== entry.path) actions.unshift([
          'Set as main document', () => this.mutate(project => { project.main = entry.path; }, 'Changed main document')
        ]);
        if (!entry.folders) actions.unshift(['Download file', async () => {
          try { download(await loadBlob(this.project.files[entry.path].hash), entry.name); }
          catch (error) { this.showError(error); }
        }]);
        row.append(button(node('span', {}, node('span', { class: 'tree-icon', 'aria-hidden': 'true' },
          entry.folders ? collapsed ? '▸' : '▾' : entry.path === this.project.main ? '◆' : '·'), entry.name),
        entry.folders ? toggle : () => this.openFile(entry.path), 'tree-button', {
          title: entry.path, 'aria-expanded': entry.folders ? String(!collapsed) : null
        }), menu('···', actions));
        return [row, ...(entry.folders && !collapsed ? display(entry, level + 1) : [])];
      });
    this.fileTree.replaceChildren(...(tree.children.size ? display(tree, 0) : [empty('No project files yet.')]));
  }

  async sourceText(path) {
    const draft = this.dirty.get(path);
    if (draft) return draft.content;
    const hash = this.project.files[path]?.hash;
    if (!hash) return '';
    const cached = this.sources.get(path);
    if (cached?.hash === hash) return cached.content;
    const content = await loadText(hash);
    this.sources.set(path, { hash, content });
    return content;
  }

  async openFile(path, line) {
    const entry = this.project.files[path];
    if (!entry) return;
    if (!this.tabs.includes(path)) this.tabs.push(path);
    const generation = (this.openGeneration ?? 0) + 1;
    this.openGeneration = generation;
    try {
      if (textFile(path) && !/\.svg$/i.test(path)) {
        const text = await this.sourceText(path);
        if (generation !== this.openGeneration) return;
        this.editor.open(path, text, this.activeEdit, /\.(tex|bib|cls|sty|bst|tikz|ltx|bbx|cbx)$/i.test(path));
        this.activeEdit = path;
        this.editorHost.hidden = false;
        this.assetHost.hidden = true;
      } else {
        const bytes = await loadBlob(entry.hash);
        if (generation !== this.openGeneration) return;
        this.assetPreview?.close();
        if (this.assetUrl) URL.revokeObjectURL(this.assetUrl);
        this.editorHost.hidden = true;
        this.assetHost.hidden = false;
        this.inline.hidden = true;
        this.assetHost.replaceChildren();
        const type = pdfTypes[path.split('.').at(-1).toLowerCase()];
        if (type?.startsWith('image/')) {
          this.assetUrl = URL.createObjectURL(new Blob([bytes], { type }));
          this.assetHost.append(node('img', { src: this.assetUrl, alt: path }));
        } else if (type === 'application/pdf') {
          const pages = node('span', { class: 'page-count' });
          const canvas = node('div', { class: 'pdf-area' });
          this.assetPreview = new PdfPreview(canvas, pages);
          this.assetHost.append(node('div', { class: 'row asset-nav' }, button('Previous', () => this.assetPreview.turn(-1)),
            pages, button('Next', () => this.assetPreview.turn(1))), canvas);
          await this.assetPreview.load(bytes);
        } else this.assetHost.append(empty('This asset can be downloaded.'));
        this.assetHost.append(button('Download ' + baseName(path), () => download(bytes, baseName(path), type)));
        this.editorFoot.textContent = path;
      }
      this.active = path;
      this.renderTree();
      this.renderTabs();
      if (this.activeEdit === path) {
        this.updateStatus(this.editor.view.state);
        if (line) this.editor.line(line);
      }
      if (this.activePane !== 'source') this.selectPanel('source');
    } catch (error) { this.showError(error); }
  }

  clearSource() {
    this.active = '';
    this.activeEdit = '';
    this.editorHost.hidden = true;
    this.assetHost.hidden = false;
    this.assetHost.replaceChildren(empty('Choose or create a source file.'));
  }

  renderTabs() {
    this.tabBar.replaceChildren(...this.tabs.map(path => node('div', { class: path === this.active ? 'source-tab selected' : 'source-tab' },
      button(baseName(path), () => this.openFile(path), 'quiet', { title: path, role: 'tab', 'aria-selected': String(path === this.active) }),
      button('×', () => {
        this.tabs = this.tabs.filter(item => item !== path);
        if (this.active === path) {
          if (this.tabs.length) this.openFile(this.tabs.at(-1));
          else this.clearSource();
        }
        this.renderTabs();
        this.renderTree();
      }, 'icon', { 'aria-label': `Close ${path}` }))));
  }

  updateStatus(state) {
    const selection = state.selection.main;
    const line = state.doc.lineAt(selection.head);
    this.editorFoot.replaceChildren(node('span', {}, `Ln ${line.number}, Col ${selection.head - line.from + 1}`),
      node('span', {}, `${state.doc.toString().match(/[\p{L}\p{N}]+/gu)?.length ?? 0} words`),
      button('Find in PDF', () => this.forward(), 'quiet'));
    if (selection.empty && this.inline.hidden) return;
    this.inline.hidden = selection.empty;
    if (!selection.empty && !this.inline.childNodes.length) {
      this.inline.append(button('Rewrite', () => this.selectedAction('Rewrite the selected passage for clarity and academic tone.')),
        button('Explain', () => this.selectedAction('Explain the selected mathematics or passage. Do not edit the project.')),
        menu('AI actions', [
          ['Shorten', () => this.selectedAction('Shorten the selected passage while preserving scientific meaning.')],
          ['Expand', () => this.selectedAction('Expand the selected passage without inventing results.')],
          ['Correct LaTeX', () => this.selectedAction('Correct LaTeX syntax in the selection.')],
          ['Check derivation', () => this.selectedAction('Review the selected derivation and point out any missing assumptions.')],
          ['Ask about selection', () => this.askSelection()]
        ]));
    }
  }

  async askSelection() {
    const text = await ask('Ask about your manuscript', 'Question');
    if (text) await this.selectedAction(text);
  }

  selectedAction(instruction) {
    const selected = this.editor.selection();
    const context = selected.text ? selected.text :
      this.editor.view.state.doc.lineAt(selected.from).text;
    const prompt = `${instruction}\n\nSource: ${this.activeEdit} at line ${selected.line}. The selected or cursor-adjacent source follows:\n${context.slice(0, 13000)}`;
    return this.assistant.send(prompt);
  }

  async indexSources() {
    const paths = Object.keys(this.project.files).filter(path => /\.(tex|bib)$/i.test(path));
    const files = await pool(paths, async path => [path, await this.sourceText(path).catch(() => '')]);
    this.scanSources(files);
  }

  scanSources(files) {
    const labels = new Map(), citations = new Map(), entries = [];
    for (const [path, text] of files) {
      const lines = text.split('\n');
      lines.forEach((line, index) => {
        const location = { path, line: index + 1 };
        for (const m of line.matchAll(/\\label\{([^}]+)\}/g)) if (!labels.has(m[1])) labels.set(m[1], location);
        const cite = line.match(/^\s*@\w+\s*\{\s*([^,]+),/);
        if (cite && !citations.has(cite[1])) citations.set(cite[1], location);
        const section = line.match(/^\s*\\(part|chapter|section|subsection|subsubsection)\*?(?:\[[^\]]*\])?\{(.+?)\}/);
        if (section) entries.push({ ...location, label: section[2], type: section[1] });
      });
    }
    this.links = { labels, citations };
    this.outline.replaceChildren(...(entries.length ? entries.map(entry => button(entry.label,
      () => this.openFile(entry.path, entry.line), 'outline-link ' + entry.type, { title: `${entry.path}:${entry.line}` })) :
      [empty('No sections found.')]));
  }

  renderOutline() {
    this.scanSources([...this.sources].filter(([path]) => /\.(tex|bib)$/i.test(path)).map(([path, value]) => [path, value.content]));
  }

  complete(kind) {
    const keys = kind === 'label' ? this.links.labels.keys() : kind === 'citation' ? this.links.citations.keys() : Object.keys(this.project.files);
    return [...keys].map(label => ({ label, type: kind === 'path' ? 'text' : 'variable' }));
  }

  definition() {
    const state = this.editor.view.state;
    const pos = state.selection.main.head;
    const line = state.doc.lineAt(pos);
    const candidate = [...line.text.matchAll(/\{([^{}]+)\}/g)]
      .find(match => line.from + match.index <= pos && line.from + match.index + match[0].length >= pos);
    const key = candidate?.[1] || this.editor.selection().text.trim();
    const location = this.links.labels.get(key) || this.links.citations.get(key);
    if (location) this.openFile(location.path, location.line);
    else if (Object.hasOwn(this.project.files, key)) this.openFile(key);
    else notice('No definition found for the cursor position.');
  }

  search() {
    const input = node('input', { type: 'search', placeholder: 'Search source files', required: true, autofocus: true });
    const results = node('div', { class: 'result-list' });
    const form = node('form', { class: 'stack' }, node('div', { class: 'row' }, input,
      node('button', { type: 'submit', class: 'primary' }, 'Search')), results);
    const dialog = modal('Search project', form, true);
    let generation = 0;
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const token = ++generation;
      const term = input.value.toLowerCase();
      results.replaceChildren(empty('Searching…'));
      const found = [];
      try {
        const paths = Object.keys(this.project.files).filter(path => textFile(path) && this.project.files[path].size <= 1024 * 1024);
        await pool(paths, async path => {
          if (found.length >= 200) return;
          const text = await this.sourceText(path);
          text.split('\n').forEach((line, index) => {
            if (found.length < 200 && line.toLowerCase().includes(term)) found.push({ path, index, line });
          });
        });
        if (token !== generation) return;
        results.replaceChildren(...(found.length ? found.map(hit => button(
          node('span', {}, node('strong', {}, `${hit.path}:${hit.index + 1}`), node('code', {}, hit.line.trim().slice(0, 180))),
          () => { dialog.close(); this.openFile(hit.path, hit.index + 1); }, 'result-button')) : [empty('No matches.')]));
      } catch (error) { results.replaceChildren(empty(error.message)); }
    });
  }

  compileSettings() {
    const main = node('select', {}, Object.keys(this.project.files).filter(path => /\.tex$/i.test(path)).map(path => node('option', { value: path }, path)));
    const engine = node('select', {}, engines.map((value, index) => node('option', { value }, engineLabels[index])));
    main.value = this.project.main;
    engine.value = this.project.engine;
    const form = node('form', { class: 'stack' }, node('label', {}, 'Main document', main),
      node('label', {}, 'Compiler', engine), node('footer', {}, node('button', { type: 'submit', class: 'primary' }, 'Save')));
    const dialog = modal('Compilation settings', form);
    form.addEventListener('submit', event => {
      event.preventDefault();
      dialog.close();
      this.mutate(project => { project.main = main.value; project.engine = engine.value; }, 'Updated compilation settings');
    });
  }

  async performBuild(project, target = 'current', selection = [], clean = false, onProgress) {
    const result = await compileProject(project, onProgress, clean);
    const bytes = result.success ? result.pdf : null;
    const pdf = bytes ? (await upload(bytes, true)).hash : null;
    const synctex = bytes && result.synctex?.length ? (await upload(result.synctex, true)).hash : null;
    const artifact = await this.api('/builds/' + target, 'PUT', {
      rev: project.rev, selection, pdf, synctex, log: result.log.slice(-100000), success: result.success, ms: result.ms
    });
    return { ...artifact, rev: project.rev, bytes };
  }

  async compile(clean = false) {
    if (this.building) return;
    this.building = true;
    try {
      if (this.mutation) await this.mutation;
      if (!await this.flush()) throw new Error('Resolve the save conflict or restore connectivity before compiling.');
      if (!this.project.main) throw new Error('Select a main LaTeX file before compiling.');
      this.compileButton.textContent = 'Cancel';
      this.selectPanel('pdf');
      this.build = await this.performBuild(this.project, 'current', [], clean, message => { this.buildStatus.textContent = message; });
      await this.showBuild(this.build);
    } catch (error) {
      this.buildStatus.textContent = error.name === 'AbortError' ? 'Canceled' : 'Build unavailable';
      if (error.name !== 'AbortError') this.showError(error);
    } finally {
      this.building = false;
      this.compileButton.textContent = 'Compile';
    }
  }

  async showBuild(build) {
    this.buildStatus.textContent = build.success ? `Compiled · ${(build.ms / 1000).toFixed(1)}s` :
      build.lastPdf ? 'Failed · Last good PDF' : 'Compilation failed';
    const hash = build.lastPdf;
    if (hash && hash !== this.displayedPdf) {
      await this.preview.load(build.bytes || await loadBlob(hash));
      this.displayedPdf = hash;
      this.points = [];
      if (build.lastSync) this.points = await syncLocations(await loadBlob(build.lastSync)).catch(() => []);
    }
    const list = diagnostics(build.log, this.project.files, this.project.main);
    this.log.replaceChildren(node('div', { class: 'row log-actions' },
      button('Download log', () => download(build.log, 'compile.log', 'text/plain')),
      button('Fix compilation errors', () => this.assistant.fix(), 'quiet')),
      ...list.map(issue => button(node('span', {}, node('strong', { class: issue.severity }, issue.severity),
        ` ${issue.path}:${issue.line} · ${issue.message}`),
      () => this.openFile(issue.path, issue.line), 'diagnostic')),
      node('pre', { class: 'raw-log' }, build.log));
    if (!build.success) this.logDrawer.open = true;
  }

  async downloadPdf() {
    if (!this.build?.lastPdf) return notice('Compile a PDF first.');
    try { download(await loadBlob(this.build.lastPdf), `${this.project.title}.pdf`, 'application/pdf'); }
    catch (error) { this.showError(error); }
  }

  async downloadSync() {
    if (!this.build?.lastSync) return notice('SyncTeX was unavailable for this build.');
    try { download(await loadBlob(this.build.lastSync), 'document.synctex.gz', 'application/gzip'); }
    catch (error) { this.showError(error); }
  }

  forward() {
    if (!this.preview.pdf) return notice('Compile the document first.');
    const { line } = this.editor.selection();
    const locations = this.points.filter(point => point.path === this.active || point.path.endsWith('/' + this.active));
    locations.sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line));
    if (!locations.length) return notice('No SyncTeX location for this source.');
    this.selectPanel('pdf');
    this.preview.target(locations[0]).catch(error => this.showError(error));
  }

  inverse(location) {
    const distance = point => Math.abs(point.y - location.y) + .25 * Math.abs(point.x - location.x);
    const paths = Object.keys(this.project.files);
    const locations = this.points.filter(point => point.page === location.page)
      .map(point => ({ ...point, path: paths.find(path => point.path === path || point.path.endsWith('/' + path)) }))
      .filter(point => point.path);
    locations.sort((a, b) => distance(a) - distance(b));
    if (locations.length) this.openFile(locations[0].path, locations[0].line);
  }

  async checkpoint() {
    const title = await ask('Create checkpoint', 'Revision message', '', 'Save checkpoint');
    if (title) this.mutate(() => {}, title);
  }

  async export() {
    if (!await this.flush()) return;
    try { download(await makeZip(this.project), this.project.title + '.zip'); }
    catch (error) { this.showError(error); }
  }
}
