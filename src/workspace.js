import { icon } from './icons.js';
import { ask, button, confirmAction, download, listDrafts, loadBlob, loadText, makeZip, menu, modal, node, notice,
  pool, removeDraft, request, timestamp, upload, writeDraft } from './client.js';
import { compileProject, diagnostics, stopCompiler, syncIndex, syncLocations } from './compile.js';
import { buildEditor, PdfPreview, renderDiff } from './editor.js';
import { showSymbols } from './symbols.js';
import { engines, inferMain, textFile, validPath } from './shared.js';
import { showHistory, showProposal } from './review.js';
import { Assistant } from './assistant.js';

const pdfTypes = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  svg: 'image/svg+xml', gif: 'image/gif', pdf: 'application/pdf' };
const engineLabels = ['pdfLaTeX', 'XeLaTeX', 'LuaLaTeX'];
const baseName = path => path.split('/').at(-1);
const generatedFile = path => /\.(?:aux|log|toc|lof|lot|fls|fdb_latexmk|blg|synctex(?:\.gz)?)(?:\s+\d+)?$/i.test(path);
const empty = text => node('div', { class: 'pane-empty' }, text);
const panel = (label, ...actions) => node('div', { class: 'panel-head' },
  node('h2', {}, label), node('div', { class: 'row' }, actions));
const texSource = path => /\.(?:tex|bib|cls|sty|bst|tikz|ltx|bbx|cbx)$/i.test(path);
const dirname = path => path.slice(0, path.lastIndexOf('/') + 1);
const sectionDepth = ['part', 'chapter', 'section', 'subsection', 'subsubsection', 'subsubsubsection'];

function relativePath(from, target) {
  const left = dirname(from).split('/').filter(Boolean), right = target.split('/');
  while (left.length && right.length > 1 && left[0] === right[0]) { left.shift(); right.shift(); }
  return '../'.repeat(left.length) + right.join('/');
}

function sourcePath(path) {
  const parts = [];
  for (const part of path.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

export class Workspace {
  constructor(root, project, settings, hooks) {
    this.root = root;
    this.project = project;
    this.settings = settings;
    this.hooks = hooks;
    this.tabs = [];
    this.sources = new Map();
    this.dirty = new Map();
    this.expandedFolders = new Set();
    this.conflicted = false;
    this.links = { labels: new Map(), citations: new Map() };
    this.build = null;
    this.sync = syncIndex([], project);
    this.sections = [];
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
    this.sectionSearch = node('input', { type: 'search', placeholder: 'Filter sections', 'aria-label': 'Filter sections' });
    this.sectionSearch.addEventListener('input', () => this.paintOutline());
    this.tabBar = node('div', { class: 'source-tabs', role: 'tablist', 'aria-label': 'Open files' });
    this.editorHost = node('div', { class: 'editor-host', hidden: true });
    this.assetHost = node('div', { class: 'asset-host' }, empty('Choose or create a source file.'));
    this.editorFoot = node('div', { class: 'editor-footer' }, node('span', {}, 'Select a source file'));
    this.inline = node('div', { class: 'inline-tools', hidden: true });
    this.pdfArea = node('div', { class: 'pdf-area' }, node('div', { class: 'preview-placeholder' },
      icon('pdf', 40), node('h3', {}, 'PDF preview'), node('p', {}, 'Compile your manuscript to read it here.'),
      button('Compile manuscript', () => this.compile())));
    this.pageLabel = node('input', { class: 'pdf-page-number', type: 'number', min: 1, disabled: true, 'aria-label': 'PDF page' });
    this.pdfNav = node('div', { class: 'pdf-nav row', hidden: true });
    this.pageTotal = node('span', { class: 'page-count' }, '—');
    this.pageLabel.addEventListener('change', () => this.preview.jump(Number(this.pageLabel.value)));
    this.pageLabel.addEventListener('keydown', event => { if (event.key === 'Enter') this.pageLabel.blur(); });
    this.log = node('div', { class: 'log-content' }, empty('Compilation diagnostics appear here.'));
    this.logDrawer = node('details', { class: 'log-drawer' }, node('summary', {}, 'Compilation log'), this.log);
    this.saveStatus = node('button', { type: 'button', class: 'save-status', onclick: () =>
      this.conflicted ? this.recover() : this.flush() }, 'Saved');
    this.buildStatus = node('span', { class: 'build-status', role: 'status' });
    this.compileButton = button('Compile', () => this.building ? stopCompiler() : this.compile(), 'primary');
    this.preview = new PdfPreview(this.pdfArea, this.pageLabel, point => this.inverse(point));
    this.pickSource = button('Jump to source', () => {
      if (!this.sync.byPage.size) return notice('Compile a document with SyncTeX to use source links.');
      this.preview.pickSource = !this.preview.pickSource;
      this.pickSource.setAttribute('aria-pressed', String(this.preview.pickSource));
      this.pdfArea.classList.toggle('pick-source', this.preview.pickSource);
    }, 'quiet pdf-source-link', { title: 'Select a location on the PDF. You can also double-click text.', 'aria-pressed': 'false' });
    this.sectionTitle = button('Go to section', () => this.navigateSections(), 'quiet current-section', { 'aria-label': 'Go to section' });
    const bold = button('B', () => this.editor.format('textbf'), 'editor-format bold', { title: 'Bold (Ctrl+B)', 'aria-label': 'Bold' });
    const italic = button('I', () => this.editor.format('textit'), 'editor-format italic', { title: 'Italic (Ctrl+I)', 'aria-label': 'Italic' });
    this.suggestButton = button('Suggest', () => this.suggestionRequest ? this.suggestionRequest.abort() : this.suggest(),
      'copilot-button', { title: 'Inline AI suggestion (Ctrl+Shift+Space)' });
    this.suggestionStatus = node('span', { class: 'subtle', role: 'status' });
    this.suggestionTray = node('div', { class: 'suggestion-tray', hidden: true },
      this.suggestionStatus, node('span', { class: 'spacer' }),
      button('Accept · Tab', () => this.editor.accept(), 'quiet'),
      button('Dismiss · Esc', () => this.editor.dismiss(), 'quiet'));
    this.writerTools = node('div', { class: 'writer-toolbar', hidden: true, 'aria-label': 'Writing tools' },
      node('div', { class: 'writer-format' }, bold, italic,
        button('Symbols', () => showSymbols(item => this.insertSymbol(item)), 'quiet'),
        button('Complete', () => this.editor.autocomplete(), 'quiet', { title: 'LaTeX autocomplete (Ctrl+Space)' })),
      this.suggestButton);
    this.assistant = new Assistant(this);
    const fileActions = menu('Add', [
      ['New file', () => this.newFile()], ['New folder', () => this.newFolder()],
      ['Upload files', () => this.pickFiles()], ['Upload folder', () => this.pickFiles(true)]
    ]);
    this.generatedToggle = button('', () => {
      this.showGenerated = !this.showGenerated;
      this.renderTree();
    }, 'generated-toggle');
    this.left = node('aside', { class: 'work-panel files-panel' },
      panel('Files', fileActions, button('Search', () => this.search(), 'quiet')), this.fileTree, this.generatedToggle,
      node('details', { class: 'outline-drawer', open: true }, node('summary', {}, 'Outline'),
        node('div', { class: 'outline-filter' }, this.sectionSearch), this.outline));
    this.source = node('section', { class: 'work-panel source-panel', 'aria-label': 'Source editor' },
      this.tabBar, this.writerTools, this.editorHost, this.assetHost, this.inline, this.suggestionTray, this.editorFoot);
    this.pdfNav.append(button('‹', () => this.preview.turn(-1), 'icon', { 'aria-label': 'Previous page' }),
      this.pageLabel, this.pageTotal, button('›', () => this.preview.turn(1), 'icon', { 'aria-label': 'Next page' }),
      node('span', { class: 'spacer' }), this.pickSource, button('−', () => this.preview.scale(-.15), 'icon', { 'aria-label': 'Zoom out' }),
      button('+', () => this.preview.scale(.15), 'icon', { 'aria-label': 'Zoom in' }));
    this.pdf = node('section', { class: 'work-panel pdf-panel', 'aria-label': 'Compiled PDF' },
      panel('PDF preview', button(this.project.engine, () => this.compileSettings(), 'engine-label', { title: 'Compilation settings' }), this.buildStatus, menu('PDF', [['Download PDF', () => this.downloadPdf()],
        ['Download SyncTeX', () => this.downloadSync()], ['Locate source in PDF', () => this.forward()]])),
      this.pdfArea,
      this.pdfNav,
      this.logDrawer);
    this.panes = {
      files: this.left, source: this.source, pdf: this.pdf, assistant: this.assistant.root
    };
    this.grid = node('div', { class: 'work-grid', 'data-mobile': 'source' });
    this.activePane = 'source';
    const collapsed = this.settings.hiddenPanels ?? ['assistant'];
    this.hidden = new Set(collapsed);
    const panelButtons = node('nav', { class: 'panel-tabs', 'aria-label': 'Workspace panels' });
    const panels = [['files', 'Files'], ['source', 'Editor'], ['pdf', 'PDF'], ['assistant', 'Assistant']];
    for (const [key, label] of panels) panelButtons.append(button(node('span', { class: 'rail-item' }, icon(key), label), () => this.selectPanel(key, true), '', { 'data-pane': key }));
    this.panelButtons = panelButtons;
    this.desktop = matchMedia('(min-width: 1050px)');
    this.onBreakpoint = () => this.layout();
    this.desktop.addEventListener('change', this.onBreakpoint);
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
        node('div', { class: 'work-title row' }, button(icon('mark', 25), this.hooks.back, 'home-icon', { 'aria-label': 'All projects' }),
          node('h1', { title: this.project.title }, this.project.title), this.saveStatus),
        node('div', { class: 'row work-actions' }, button('History', () => showHistory(this), 'desktop-only'), projectMenu, this.compileButton)),
      node('div', { class: 'work-body' }, node('div', { class: 'work-tools' }, panelButtons,
        button(icon('settings'), this.hooks.settings, 'rail-settings', { 'aria-label': 'Workspace settings', title: 'Workspace settings' })), this.grid)));
    this.editor = buildEditor(this.editorHost, {
      dark: this.settings.theme === 'dark', shortcut: this.settings.compileShortcut,
      compile: () => this.compile(), save: () => this.flush(), changed: value => this.changed(value),
      selection: state => this.updateStatus(state), complete: kind => this.complete(kind),
      assist: () => this.selectedAction('Rewrite the selected passage for clarity and academic tone.', true),
      definition: () => this.definition(), outline: () => this.navigateSections(),
      suggest: () => this.suggest(), suggestionCleared: () => { this.suggestionTray.hidden = true; }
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
    const sizes = { files: 205, pdf: 39, assistant: 280, ...this.settings.panelSizes };
    if (!this.hidden.has('assistant') && !this.hidden.has('files')) sizes.pdf = Math.min(sizes.pdf, 34);
    const columns = { files: `min(${sizes.files}px, 19%)`, source: 'minmax(0,1fr)',
      pdf: `minmax(200px,${sizes.pdf}%)`, assistant: `min(${sizes.assistant}px, 22%)` };
    const visible = Object.keys(this.panes).filter(name => this.focusMode ? name === 'source' : !this.hidden.has(name));
    const desktop = this.desktop.matches;
    this.grid.replaceChildren();
    const widths = [];
    for (const key of visible) {
      if (widths.length) {
        const sizingPane = key === 'source' ? visible[0] : key;
        const separator = node('div', { class: 'splitter', role: 'separator', tabindex: 0,
          'aria-label': `Resize ${sizingPane} panel`, 'aria-orientation': 'vertical' });
        const resize = delta => {
          if (sizingPane === 'pdf') sizes.pdf = Math.max(23, Math.min(visible.length === 4 ? 34 : 60, sizes.pdf - delta * 100 / this.grid.clientWidth));
          else sizes[sizingPane] = Math.max(160, Math.min(435, sizes[sizingPane] + delta * (sizingPane === 'files' ? 1 : -1)));
          this.settings.panelSizes = sizes;
          const index = visible.indexOf(sizingPane) * 2;
          widths[index] = sizingPane === 'pdf' ? `minmax(200px,${sizes.pdf}%)` :
            `min(${sizes[sizingPane]}px, ${sizingPane === 'files' ? 19 : 22}%)`;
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
            if (this.preview.pdf) this.preview.fit();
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
      for (const key of Object.keys(this.panes)) if (!visible.includes(key)) this.grid.append(this.panes[key]);
    }
    this.grid.style.gridTemplateColumns = widths.join(' ');
    this.grid.dataset.mobile = this.activePane;
    for (const item of this.panelButtons.children) {
      const state = desktop ? (item.dataset.pane === 'source' ? Boolean(this.focusMode) : visible.includes(item.dataset.pane)) : this.activePane === item.dataset.pane;
      item.title = desktop ? item.dataset.pane === 'source' ? (state ? 'Restore split view' : 'Focus the editor') :
        (state ? 'Hide ' : 'Show ') + item.textContent : item.textContent;
      item.classList.toggle('selected', state);
      item.setAttribute('aria-pressed', String(state));
    }
  }

  selectPanel(key, toggle = false) {
    const previousPane = this.activePane;
    this.activePane = key;
    const desktop = this.desktop.matches;
    if (!toggle && (desktop ? !this.hidden.has(key) && (!this.focusMode || key === 'source') : previousPane === key)) return;
    if (desktop && toggle && key === 'source') this.focusMode = !this.focusMode;
    else if (desktop && this.focusMode && key !== 'source') {
      this.focusMode = false;
      this.hidden.delete(key);
    } else if (desktop && toggle && key !== 'source') {
      if (this.hidden.has(key)) this.hidden.delete(key);
      else this.hidden.add(key);
      this.settings.hiddenPanels = [...this.hidden];
      this.saveLayout();
    } else if (desktop && this.hidden.has(key)) this.hidden.delete(key);
    this.layout();
    if (key === 'pdf' && this.preview.pdf) this.preview.fit();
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
    this.saveStatus.dataset.saved = String(message === 'Saved');
    this.saveStatus.classList.toggle('alert', alert);
  }

  changed(content) {
    const path = this.activeEdit;
    if (!path) return;
    const draft = { project: this.project.id, path, base: this.dirty.get(path)?.base ?? this.project.files[path]?.hash, content };
    this.dirty.set(path, draft);
    this.markPreviewStale();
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
    this.suggestionRequest?.abort();
    this.preview.close();
    this.desktop.removeEventListener('change', this.onBreakpoint);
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
    this.markPreviewStale();
    this.sources.clear();
    for (const path of this.tabs) this.editor.forget(path);
    this.active = '';
    this.activeEdit = '';
    this.tabs = this.tabs.filter(path => Object.hasOwn(project.files, path));
    this.renderTree();
    this.renderTabs();
    this.pdf.querySelector('.engine-label').textContent = this.project.engine;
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
    const paths = Object.keys(this.project.files);
    const generated = paths.filter(generatedFile).length;
    this.generatedToggle.hidden = generated === 0;
    this.generatedToggle.textContent = (this.showGenerated ? 'Hide' : 'Show') + ' generated files (' + generated + ')';
    this.generatedToggle.setAttribute('aria-pressed', String(Boolean(this.showGenerated)));
    for (const path of paths) {
      if (this.showGenerated || path === this.active || !generatedFile(path)) add(path, false);
    }
    const display = (directory, level) => [...directory.children.values()]
      .sort((a, b) => Number(b.folders) - Number(a.folders) || a.name.localeCompare(b.name)).flatMap(entry => {
        const row = node('div', { class: 'file-row' + (this.active === entry.path ? ' active' : '') });
        row.style.setProperty('--level', level);
        const collapsed = !this.expandedFolders.has(entry.path);
        const toggle = () => {
          if (collapsed) this.expandedFolders.add(entry.path);
          else this.expandedFolders.delete(entry.path);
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
          icon(entry.folders ? collapsed ? 'files' : 'folderOpen' : 'file', 15)), entry.name),
        entry.folders ? toggle : () => this.openFile(entry.path), 'tree-button', {
          title: entry.path, 'aria-expanded': entry.folders ? String(!collapsed) : null
        }), menu('···', actions, 'Actions for ' + entry.path));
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
    if (path !== this.active) this.suggestionRequest?.abort();
    try {
      if (textFile(path) && !/\.svg$/i.test(path)) {
        const text = await this.sourceText(path);
        if (generation !== this.openGeneration) return;
        if (path !== this.active) this.editor.open(path, text, this.activeEdit, texSource(path));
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
      this.writerTools.hidden = this.editorHost.hidden;
      const folders = path.split('/');
      folders.pop();
      while (folders.length) {
        this.expandedFolders.add(folders.join('/'));
        folders.pop();
      }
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
    this.writerTools.hidden = true;
    this.suggestionTray.hidden = true;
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
    this.activeSection = this.sectionByFile?.get(this.active)?.findLast(entry => entry.line <= line.number);
    this.sectionTitle.textContent = this.activeSection?.label || 'Go to section';
    this.sectionTitle.title = this.activeSection?.label || 'Browse document sections';
    if (this.outlineSelection !== this.activeSection) {
      this.outlineSelection = this.activeSection;
      this.outline.querySelector('[aria-current]')?.removeAttribute('aria-current');
      this.outlineRows?.get(this.activeSection)?.setAttribute('aria-current', 'location');
    }
    if (this.sectionTitle.parentNode !== this.editorFoot) {
      this.cursorPosition = node('span');
      this.editorFoot.replaceChildren(this.cursorPosition, this.sectionTitle,
        button('Find in PDF', () => this.forward(), 'quiet', { title: 'Find the current source line in the PDF' }));
    }
    this.cursorPosition.textContent = `Ln ${line.number}, Col ${selection.head - line.from + 1}`;
    if (selection.empty && this.inline.hidden) return;
    this.inline.hidden = selection.empty;
    if (!selection.empty && !this.inline.childNodes.length) {
      this.inline.append(button('Rewrite', () => this.selectedAction('Rewrite the selected passage for clarity and academic tone.', true)),
        button('Explain', () => this.selectedAction('Explain the selected mathematics or passage. Do not edit the project.')),
        menu('AI actions', [
          ['Shorten', () => this.selectedAction('Shorten the selected passage while preserving scientific meaning.', true)],
          ['Expand', () => this.selectedAction('Expand the selected passage without inventing results.', true)],
          ['Correct LaTeX', () => this.selectedAction('Correct LaTeX syntax in the selection.', true)],
          ['Check derivation', () => this.selectedAction('Review the selected derivation and point out any missing assumptions.')],
          ['Ask about selection', () => this.askSelection()]
        ]));
    }
  }

  insertSymbol(item) {
    const selection = this.editor.selection();
    const body = item.tex.replace('{}', '{' + selection.text + '}');
    const code = item.display ? body : '\\ensuremath{' + body + '}';
    const hole = code.indexOf('{}');
    if (item.requires) notice('This command requires ' + item.requires + ' in the preamble.');
    this.editor.insert(code, hole < 0 ? undefined : hole + 1);
  }

  async suggest() {
    if (!this.active || this.active !== this.activeEdit || this.suggestionRequest) return;
    this.editor.dismiss();
    const path = this.active;
    const state = this.editor.view.state;
    const selection = state.selection.main;
    if (!selection.empty || state.selection.ranges.length > 1) {
      notice('Place one cursor where you want the suggestion, or use Rewrite on the selected text.');
      return;
    }
    const pos = selection.head;
    const before = state.sliceDoc(Math.max(0, pos - 4800), pos);
    const after = state.sliceDoc(pos, pos + 1200);
    if (!before.trim() && !after.trim()) { notice('Add some text before requesting a suggestion.'); return; }
    const controller = new AbortController();
    this.suggestionRequest = controller;
    this.suggestButton.textContent = 'Stop suggestion';
    this.suggestButton.setAttribute('aria-busy', 'true');
    try {
      const { insertion } = await this.api('/completion', 'POST', { path, before, after }, { signal: controller.signal });
      const current = this.editor.view.state;
      if (this.active !== path || current.doc !== state.doc || !current.selection.eq(state.selection)) return;
      if (!insertion.trim()) { notice('No continuation was suggested here.'); return; }
      this.editor.suggest(insertion, pos);
      this.inline.hidden = true;
      this.suggestionStatus.textContent = 'AI suggestion';
      this.suggestionTray.hidden = false;
    } catch (error) {
      if (error.name !== 'AbortError') this.showError(error);
    } finally {
      this.suggestionRequest = null;
      this.suggestButton.textContent = 'Suggest';
      this.suggestButton.removeAttribute('aria-busy');
    }
  }

  async askSelection() {
    const text = await ask('Ask about your manuscript', 'Question');
    if (text) await this.selectedAction(text);
  }

  selectedAction(instruction, edit = false) {
    const selected = this.editor.selection();
    const doc = this.editor.view.state.doc;
    const line = doc.lineAt(selected.from);
    const { from, to, text } = selected.text ? selected : line;
    if (edit && (!text.trim() || text.length > 13000)) return notice('Select a passage of up to 13,000 characters.');
    const path = this.activeEdit;
    let prompt = `${instruction}\n\nSource: ${path} at line ${selected.line}.\nSelected LaTeX:\n${text.slice(0, 13000)}`;
    if (edit) prompt += '\n\nRead-only context before the selection:\n' + doc.sliceString(Math.max(0, from - 400), from) +
      '\n\nRead-only context after the selection:\n' + doc.sliceString(to, Math.min(doc.length, to + 400));
    return this.assistant.send(prompt, { inline: edit ? { path, from, to, text } : undefined });
  }

  async indexSources() {
    const paths = Object.keys(this.project.files).filter(path => /\.(tex|bib)$/i.test(path));
    const files = await pool(paths, async path => [path, await this.sourceText(path).catch(() => '')]);
    this.scanSources(files);
  }

  scanSources(files) {
    const labels = new Map(), citations = new Map(), hierarchy = new Map();
    for (const [path, text] of files) {
      const lines = text.replace(/(?<!\\)%[^\n]*/g, '').split('\n');
      const items = [];
      lines.forEach((line, index) => {
        const location = { path, line: index + 1 };
        for (const m of line.matchAll(/\\label\{([^}]+)\}/g)) if (!labels.has(m[1])) labels.set(m[1], location);
        const cite = line.match(/^\s*@\w+\s*\{\s*([^,]+),/);
        if (cite && !citations.has(cite[1])) citations.set(cite[1], location);
        const section = line.match(/\\(part|chapter|(?:sub){0,3}section)\*?\s*(?:\[[^\]]*\]\s*)?\{((?:[^{}]|\{[^{}]*\})+)\}/);
        if (section) items.push({ ...location, label: section[2].replace(/\\[a-zA-Z]+\s*|[{}]/g, ''), type: section[1] });
        for (const [, include] of line.matchAll(/\\(?:input|include)\s*\{([^}]+)\}/g)) items.push({ include });
      });
      if (/\.tex$/i.test(path)) hierarchy.set(path, items);
    }
    this.links = { labels, citations };
    const visited = new Set(), sections = [];
    const walk = path => {
      if (visited.has(path)) return;
      visited.add(path);
      for (const item of hierarchy.get(path) || []) {
        if (!item.include) sections.push(item);
        else {
          const include = item.include.endsWith('.tex') ? item.include : item.include + '.tex';
          const choices = [dirname(this.project.main) + include, dirname(path) + include, include];
          const target = choices.map(sourcePath).find(candidate => hierarchy.has(candidate));
          if (target) walk(target);
        }
      }
    };
    walk(this.project.main);
    for (const path of hierarchy.keys()) walk(path);
    this.sections = sections;
    this.sectionByFile = new Map();
    for (const entry of sections) {
      if (!this.sectionByFile.has(entry.path)) this.sectionByFile.set(entry.path, []);
      this.sectionByFile.get(entry.path).push(entry);
    }
    this.paintOutline();
    if (this.active === this.activeEdit && this.active) this.updateStatus(this.editor.view.state);
  }

  sectionHits(query) {
    const terms = query.toLowerCase().trim().split(/\s+/);
    return this.sections.filter(entry => terms.every(term =>
      (entry.label + ' ' + entry.path + ' ' + entry.type).toLowerCase().includes(term)));
  }

  sectionRow(entry, close, showPath = false) {
    const choose = action => () => { close?.(); action(); };
    const title = entry.path + ':' + entry.line;
    const source = button(showPath ? node('span', {}, entry.label, node('small', {}, title)) : entry.label,
      choose(() => this.openFile(entry.path, entry.line)), 'outline-link ' + entry.type, { title });
    const row = node('div', { class: 'outline-row', style: '--depth:' + Math.max(0, sectionDepth.indexOf(entry.type) - 1) },
      source, button('↗', choose(() => this.forward(entry.path, entry.line)), 'outline-pdf', {
        'aria-label': 'Show ' + entry.label + ' in PDF', title: 'Show section in PDF'
      }));
    return row;
  }

  paintOutline() {
    const matches = this.sectionHits(this.sectionSearch.value);
    this.outlineRows = new Map(matches.map(entry => [entry, this.sectionRow(entry)]));
    this.outline.replaceChildren(...(matches.length ? this.outlineRows.values() : [empty('No sections found.')]));
    this.outlineRows.get(this.activeSection)?.setAttribute('aria-current', 'location');
  }

  navigateSections() {
    const input = node('input', { type: 'search', placeholder: 'Find a chapter, section, or file',
      'aria-label': 'Find a section', autofocus: true });
    const results = node('div', { class: 'outline section-results' });
    const dialog = modal('Go to section', node('div', { class: 'stack' }, input, results));
    const render = () => {
      const hits = this.sectionHits(input.value);
      results.replaceChildren(...(hits.length ? hits.map(entry => this.sectionRow(entry, () => dialog.close(), true)) :
        [empty('No sections found.')]));
    };
    input.addEventListener('input', render);
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); results.querySelector('button')?.click(); }
      if (event.key === 'ArrowDown') { event.preventDefault(); results.querySelector('button')?.focus(); }
    });
    render();
  }

  renderOutline() {
    this.scanSources([...this.sources].filter(([path]) => /\.(tex|bib)$/i.test(path)).map(([path, value]) => [path, value.content]));
  }

  complete(kind) {
    if (kind === 'label' || kind === 'citation') {
      const entries = kind === 'label' ? this.links.labels : this.links.citations;
      return [...entries].map(([label, location]) => ({ label, type: 'variable', detail: baseName(location.path) }));
    }
    const pattern = kind === 'includegraphics' ? /\.(?:pdf|png|jpe?g|eps|svg)$/i :
      /^(?:bibliography|addbibresource)$/.test(kind) ? /\.bib$/i : /\.tex$/i;
    const trim = /^(?:bibliography|include)$/.test(kind);
    return Object.keys(this.project.files).filter(path => pattern.test(path) && path !== this.active).map(path => {
      const label = relativePath(this.project.main || this.active, path);
      return { label: trim ? label.replace(pattern, '') : label, type: 'text', detail: baseName(path) };
    });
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
      this.compileButton.dataset.busy = '';
      this.compileButton.textContent = 'Cancel';
      this.selectPanel('pdf');
      this.build = await this.performBuild(this.project, 'current', [], clean, message => { this.buildStatus.textContent = message; });
      await this.showBuild(this.build);
    } catch (error) {
      this.buildStatus.dataset.result = 'error';
      this.buildStatus.textContent = error.name === 'AbortError' ? 'Canceled' :
        error.name === 'TimeoutError' ? 'Build timed out' : 'Build unavailable';
      if (error.name !== 'AbortError') this.showError(error);
    } finally {
      this.building = false;
      delete this.compileButton.dataset.busy;
      this.compileButton.textContent = 'Compile';
    }
  }

  markPreviewStale() {
    if (!this.displayedPdf || this.building || this.buildStatus.dataset.result !== 'success') return;
    this.buildStatus.dataset.result = 'stale';
    this.buildStatus.textContent = 'Source changed';
    this.buildStatus.title = 'Compile to update the PDF';
  }

  async showBuild(build) {
    this.buildStatus.textContent = build.success ? `Compiled · ${(build.ms / 1000).toFixed(1)}s` :
      build.lastPdf ? 'Failed · Last good PDF' : 'Compilation failed';
    this.buildStatus.title = this.buildStatus.textContent;
    this.buildStatus.dataset.result = build.success ? 'success' : 'error';
    const hash = build.lastPdf;
    if (hash && hash !== this.displayedPdf) {
      const [bytes, points] = await Promise.all([build.bytes || loadBlob(hash),
        build.lastSync ? loadBlob(build.lastSync).then(syncLocations).catch(() => []) : []]);
      await this.preview.load(bytes);
      this.pdfNav.hidden = false;
      this.displayedPdf = hash;
      this.sync = syncIndex(points, this.project);
    }
    const list = diagnostics(build.log, this.project.files, this.project.main);
    this.logDrawer.querySelector('summary').textContent = build.success ?
      'Build log · ' + list.filter(issue => issue.severity === 'warning').length + ' warnings' :
      'Compilation issues · ' + list.filter(issue => issue.severity === 'error').length;
    const issues = [...list.filter(issue => issue.severity === 'error'), ...list.filter(issue => issue.severity !== 'error')];
    this.log.replaceChildren(node('div', { class: 'row log-actions' },
      !build.success ? button('Fix compilation errors', () => this.assistant.fix()) : null,
      button('Download log', () => download(build.log, 'compile.log', 'text/plain'), 'quiet')),
      ...issues.slice(0, 12).map(issue => button(node('span', {}, node('strong', { class: issue.severity }, issue.severity),
        ` ${baseName(issue.path)}:${issue.line} · ${issue.message}`),
      () => this.openFile(issue.path, issue.line), 'diagnostic', { title: issue.path + ':' + issue.line })),
      node('details', { class: 'full-log' }, node('summary', {}, 'Full compiler output'),
        node('pre', { class: 'raw-log' }, build.log)));
    this.logDrawer.open = !build.success;
    if (build.success && (this.dirty.size || (build.rev != null && build.rev !== this.project.rev))) {
      this.buildStatus.dataset.result = 'stale';
      this.buildStatus.textContent = 'Source changed';
      this.buildStatus.title = 'Compile to update the PDF';
    }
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

  forward(path = this.active, line = this.editor.selection().line) {
    if (!this.preview.pdf) return notice('Compile the document first.');
    const locations = this.sync.byFile.get(path);
    if (!locations?.length) return notice('No SyncTeX location for this file in the PDF.');
    const score = point => Math.abs(point.line - line) * 2 + Number(point.line < line);
    const target = locations.reduce((best, point) => score(point) < score(best) ? point : best);
    this.selectPanel('pdf');
    this.preview.target(target).catch(error => this.showError(error));
  }

  inverse(location) {
    this.preview.pickSource = false;
    this.pickSource.setAttribute('aria-pressed', 'false');
    this.pdfArea.classList.remove('pick-source');
    const locations = this.sync.byPage.get(location.page);
    if (!locations?.length) return notice('No SyncTeX location for this page.');
    const score = point => Math.abs(point.y - location.y) + .35 * Math.abs(point.x - location.x);
    const target = locations.reduce((best, point) => score(point) < score(best) ? point : best);
    this.openFile(target.path, target.line);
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
