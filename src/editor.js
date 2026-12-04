import { basicSetup, EditorView } from 'codemirror';
import { Compartment, EditorSelection, EditorState, Prec, StateEffect, StateField } from '@codemirror/state';
import { Decoration, keymap, WidgetType } from '@codemirror/view';
import { closeCompletion, startCompletion } from '@codemirror/autocomplete';
import { indentWithTab } from '@codemirror/commands';
import { latex, latexLanguage } from 'codemirror-lang-latex';
import { oneDark } from '@codemirror/theme-one-dark';
import { MergeView, unifiedMergeView } from '@codemirror/merge';
import { completeCommand } from './symbols.js';

const setSuggestion = StateEffect.define();

class Suggestion extends WidgetType {
  constructor(text) { super(); this.text = text; }
  eq(other) { return this.text === other.text; }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'cm-ai-suggestion';
    span.textContent = this.text.replaceAll('\n', ' ⏎ ');
    span.setAttribute('aria-hidden', 'true');
    return span;
  }
}

const suggestionState = StateField.define({
  create: () => null,
  update(value, transaction) {
    const effect = transaction.effects.find(effect => effect.is(setSuggestion));
    if (effect) return effect.value;
    return transaction.docChanged || transaction.selection ? null : value;
  },
  provide: field => EditorView.decorations.from(field, value => value ? Decoration.set([
    Decoration.widget({ side: 1, widget: new Suggestion(value.text) }).range(value.pos)
  ]) : Decoration.none)
});

export function buildEditor(parent, hooks) {
  const theme = new Compartment();
  const language = new Compartment();
  const shortcuts = new Compartment();
  const format = (view, command) => {
    if (view.state.readOnly) return false;
    view.dispatch(view.state.changeByRange(range => {
      const selected = view.state.sliceDoc(range.from, range.to);
      const prefix = '\\' + command + '{';
      const start = range.from + prefix.length;
      return {
        changes: { from: range.from, to: range.to, insert: prefix + selected + '}' },
        range: EditorSelection.range(start, start + selected.length)
      };
    }));
    return true;
  };
  const dismiss = view => {
    if (!view.state.field(suggestionState)) return false;
    view.dispatch({ effects: setSuggestion.of(null) });
    hooks.suggestionCleared();
    return true;
  };
  const accept = view => {
    const suggestion = view.state.field(suggestionState);
    if (!suggestion) return false;
    view.dispatch(view.state.replaceSelection(suggestion.text));
    return true;
  };
  const bindings = shortcut => Prec.high(keymap.of([
    { key: shortcut, run: () => { hooks.compile(); return true; } },
    { key: 'Mod-s', run: () => { hooks.save(); return true; } },
    { key: 'Mod-Shift-a', run: () => { hooks.assist(); return true; } },
    { key: 'Mod-Alt-o', run: () => { hooks.outline(); return true; } },
    { key: 'Mod-Shift-Space', run: () => { hooks.suggest(); return true; } },
    { key: 'Mod-b', run: view => format(view, 'textbf') },
    { key: 'Mod-i', run: view => format(view, 'textit') },
    { key: 'Alt-ArrowRight', run: accept },
    { key: 'Tab', run: accept },
    { key: 'Escape', run: dismiss },
    { key: 'F12', run: () => { hooks.definition(); return true; } }
  ]));
  const extension = [basicSetup, suggestionState, keymap.of([indentWithTab]), theme.of(hooks.dark ? oneDark : []),
    shortcuts.of(bindings(hooks.shortcut)), language.of([]), EditorView.lineWrapping,
  EditorView.updateListener.of(update => {
    if (update.startState.field(suggestionState) && !update.state.field(suggestionState)) hooks.suggestionCleared();
    if (update.docChanged) hooks.changed(update.state.doc.toString());
    if (update.docChanged || update.selectionSet) hooks.selection(update.state);
  })];
  const view = new EditorView({ parent, state: EditorState.create({ extensions: extension }) });
  const states = new Map();
  const assistCompletion = context => {
    const word = context.matchBefore(/(?:\\[A-Za-z]+\*?(?:\[[^\]]*\])*\{)[^{}\n]*/);
    if (!word) return null;
    const match = word.text.match(/^\\([\w]+)\*?(?:\[[^\]]*\])*\{(.*)$/);
    if (!match) return null;
    const command = match[1];
    const kind = /cite/i.test(command) ? 'citation' : /^(?:(?:eq|auto|page|c|name|v)?ref|Cref)$/i.test(command) ? 'label' :
      /^(?:input|include|includegraphics|bibliography|addbibresource)$/.test(command) ? command : null;
    if (!kind) return null;
    const query = match[2].split(',').at(-1).trimStart();
    return { from: word.to - query.length, options: hooks.complete(kind), validFor: /^[^{}\n,]*$/ };
  };
  return {
    view,
    configure(dark, shortcut) {
      hooks.dark = dark;
      hooks.shortcut = shortcut;
      view.dispatch({ effects: [theme.reconfigure(dark ? oneDark : []), shortcuts.reconfigure(bindings(shortcut))] });
    },
    open(path, content, previous, latexMode) {
      if (previous) {
        dismiss(view);
        states.set(previous, view.state);
      }
      const old = states.get(path);
      const state = old?.doc.toString() === content ? old : EditorState.create({
        doc: content, extensions: extension
      }).update({ effects: language.reconfigure(latexMode ? [
        latex({ enableLinting: false, enableAutocomplete: true, autoCloseTags: true }),
        latexLanguage.data.of({ autocomplete: assistCompletion }),
        latexLanguage.data.of({ autocomplete: completeCommand })
      ] : []) }).state;
      view.setState(state.update({ effects: [
        theme.reconfigure(hooks.dark ? oneDark : []), shortcuts.reconfigure(bindings(hooks.shortcut))
      ] }).state);
    },
    forget(path) { states.delete(path); },
    format(command) { format(view, command); view.focus(); },
    autocomplete() { view.focus(); startCompletion(view); },
    suggest(text, pos) {
      closeCompletion(view);
      view.dispatch({ effects: setSuggestion.of({ text, pos }) });
      view.focus();
    },
    accept() { accept(view); view.focus(); },
    dismiss() { dismiss(view); view.focus(); },
    line(number) {
      const line = view.state.doc.line(Math.min(Math.max(1, number), view.state.doc.lines));
      view.dispatch({ selection: EditorSelection.cursor(line.from), effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
      view.focus();
    },
    selection() {
      const { from, to } = view.state.selection.main;
      return { from, to, text: view.state.sliceDoc(from, to), line: view.state.doc.lineAt(from).number };
    },
    insert(text, cursor) {
      if (cursor === undefined) view.dispatch(view.state.replaceSelection(text));
      else view.dispatch(view.state.changeByRange(range => ({
        changes: { from: range.from, to: range.to, insert: text },
        range: EditorSelection.cursor(range.from + cursor)
      })));
      view.focus();
    }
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

export { PdfPreview } from './pdf-preview.js';
