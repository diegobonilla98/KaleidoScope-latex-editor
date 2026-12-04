import { basicSetup, EditorView } from 'codemirror';
import { Compartment, EditorSelection, EditorState } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { indentWithTab } from '@codemirror/commands';
import { latex, latexLanguage } from 'codemirror-lang-latex';
import { oneDark } from '@codemirror/theme-one-dark';
import { MergeView, unifiedMergeView } from '@codemirror/merge';
import { GlobalWorkerOptions, getDocument, TextLayer } from 'pdfjs-dist';
import { node } from './client.js';

GlobalWorkerOptions.workerSrc = '/pdf-worker.mjs';

export function buildEditor(parent, hooks) {
  const theme = new Compartment();
  const language = new Compartment();
  const shortcuts = new Compartment();
  const bindings = shortcut => keymap.of([
    { key: shortcut, run: () => { hooks.compile(); return true; } },
    { key: 'Mod-s', run: () => { hooks.save(); return true; } },
    { key: 'Mod-Shift-a', run: () => { hooks.assist(); return true; } },
    { key: 'F12', run: () => { hooks.definition(); return true; } }, indentWithTab
  ]);
  const extension = [basicSetup, theme.of(hooks.dark ? oneDark : []), shortcuts.of(bindings(hooks.shortcut)), language.of([]), EditorView.lineWrapping,
  EditorView.updateListener.of(update => {
    if (update.docChanged) hooks.changed(update.state.doc.toString());
    if (update.docChanged || update.selectionSet) hooks.selection(update.state);
  })];
  const view = new EditorView({ parent, state: EditorState.create({ extensions: extension }) });
  const states = new Map();
  const assistCompletion = context => {
    const word = context.matchBefore(/(?:\\[A-Za-z]+\*?(?:\[[^\]]*\])?\{)[^{}\n]*/);
    if (!word) return null;
    const match = word.text.match(/^\\(cite\w*|(?:eq|auto|page|C|c)?ref|input|include|includegraphics)(?:\[[^\]]*\])?\{(.*)$/);
    if (!match) return null;
    const kind = match[1].startsWith('cite') ? 'citation' : match[1].endsWith('ref') ? 'label' : 'path';
    const query = match[2].split(',').at(-1).trimStart();
    return { from: word.to - query.length, options: hooks.complete(kind), validFor: /^[^{}\n,]*$/ };
  };
  return {
    view,
    configure(dark, shortcut) {
      view.dispatch({ effects: [theme.reconfigure(dark ? oneDark : []), shortcuts.reconfigure(bindings(shortcut))] });
    },
    open(path, content, previous, latexMode) {
      if (previous) states.set(previous, view.state);
      const old = states.get(path);
      const state = old?.doc.toString() === content ? old : EditorState.create({
        doc: content, extensions: extension
      }).update({ effects: language.reconfigure(latexMode ? [
        latex({ enableLinting: false, enableAutocomplete: true, autoCloseTags: true }),
        latexLanguage.data.of({ autocomplete: assistCompletion })
      ] : []) }).state;
      view.setState(state);
    },
    forget(path) { states.delete(path); },
    line(number) {
      const line = view.state.doc.line(Math.min(Math.max(1, number), view.state.doc.lines));
      view.dispatch({ selection: EditorSelection.cursor(line.from), effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
      view.focus();
    },
    selection() {
      const { from, to } = view.state.selection.main;
      return { from, to, text: view.state.sliceDoc(from, to), line: view.state.doc.lineAt(from).number };
    },
    insert(text) { view.dispatch(view.state.replaceSelection(text)); view.focus(); }
  };
}

export function renderDiff(parent, before, after, inline, dark) {
  const extensions = [EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.lineWrapping,
    latex({ enableLinting: false }), ...(dark ? [oneDark] : [])];
  if (inline) return new EditorView({
    parent, doc: after, extensions: [...extensions, unifiedMergeView({ original: before, mergeControls: false })]
  });
  return new MergeView({ parent, a: { doc: before, extensions }, b: { doc: after, extensions } });
}

export class PdfPreview {
  constructor(shell, pageLabel, onPoint) {
    this.shell = shell;
    this.pageLabel = pageLabel;
    this.page = 1;
    this.zoom = 1;
    this.onPoint = onPoint;
    this.generation = 0;
  }

  async load(bytes) {
    const pending = getDocument({ data: bytes.slice(), isEvalSupported: false, useSystemFonts: true });
    let pdf;
    try { pdf = await pending.promise; }
    catch (error) { await pending.destroy().catch(() => {}); throw error; }
    if (this.task) await this.task.destroy();
    this.task = pending;
    this.pdf = pdf;
    this.page = Math.min(this.page, pdf.numPages);
    await this.render();
  }

  async turn(by) {
    if (!this.pdf) return;
    this.page = Math.max(1, Math.min(this.page + by, this.pdf.numPages));
    await this.render();
  }

  async scale(by) {
    this.zoom = Math.max(.45, Math.min(3, this.zoom + by));
    if (this.pdf) await this.render();
  }

  async target(point) {
    if (!this.pdf) return;
    this.page = Math.min(point.page, this.pdf.numPages);
    await this.render(point);
  }

  async render(marker) {
    const current = ++this.generation;
    const page = await this.pdf.getPage(this.page);
    if (current !== this.generation) return;
    const width = Math.max(265, this.shell.clientWidth - 36);
    const scale = width / page.getViewport({ scale: 1 }).width * this.zoom;
    const viewport = page.getViewport({ scale });
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const canvas = node('canvas', { 'aria-label': `PDF page ${this.page}` });
    canvas.height = Math.floor(viewport.height * ratio);
    canvas.width = Math.floor(viewport.width * ratio);
    canvas.style.width = viewport.width + 'px';
    canvas.style.height = viewport.height + 'px';
    const text = node('div', { class: 'textLayer' });
    const wrapper = node('div', { class: 'paper-page' }, canvas, text);
    wrapper.style.setProperty('--scale-factor', scale);
    wrapper.style.setProperty('--total-scale-factor', scale);
    wrapper.style.width = viewport.width + 'px';
    wrapper.style.height = viewport.height + 'px';
    wrapper.addEventListener('dblclick', event => {
      const bounds = wrapper.getBoundingClientRect();
      this.onPoint?.({ page: this.page, x: (event.clientX - bounds.left) / scale, y: (event.clientY - bounds.top) / scale });
    });
    await page.render({
      canvas, viewport, transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0]
    }).promise;
    if (current !== this.generation) return;
    this.shell.replaceChildren(wrapper);
    this.shell.scrollTop = 0;
    this.pageLabel.textContent = `${this.page} / ${this.pdf.numPages}`;
    const layer = new TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport });
    layer.render().catch(() => {});
    if (marker) {
      const dot = node('div', { class: 'pdf-marker' });
      dot.style.left = marker.x * scale + 'px';
      dot.style.top = marker.y * scale + 'px';
      wrapper.append(dot);
      dot.scrollIntoView({ block: 'center', inline: 'nearest' });
    }
  }

  close() {
    this.generation++;
    this.task?.destroy().catch(() => {});
    this.task = null;
    this.pdf = null;
  }
}
