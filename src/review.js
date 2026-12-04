import { button, confirmAction, loadBlob, loadText, modal, node, notice, timestamp } from './client.js';
import { PdfPreview, renderDiff } from './editor.js';
import { inferMain, textFile } from './shared.js';

async function showDiff(parent, before, after, path, inline, dark) {
  const hashes = [before.files[path]?.hash, after.files[path]?.hash];
  if (!textFile(path)) {
    parent.replaceChildren(node('p', { class: 'pane-empty' }, hashes[0] && hashes[1] ?
      'Binary content changed.' : hashes[0] ? 'Binary file removed.' : 'Binary file added.'));
    return null;
  }
  const [original, revised] = await Promise.all(hashes.map(hash => hash ? loadText(hash) : ''));
  parent.replaceChildren();
  return renderDiff(parent, original, revised, inline, dark);
}

function trackedFiles(before, after) {
  return [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])]
    .filter(path => before.files[path]?.hash !== after.files[path]?.hash).sort();
}

export async function showHistory(workspace) {
  try {
    if (!await workspace.flush()) return;
    const revisions = await workspace.api('/history');
    const work = workspace.project;
    const option = item => node('option', { value: item.rev }, `${item.message} · ${timestamp(item.created)}`);
    const base = node('select', { 'aria-label': 'Older revision' }, revisions.map(option));
    const target = node('select', { 'aria-label': 'Newer revision' }, node('option', { value: 'current' }, 'Current working project'),
      revisions.map(option));
    const files = node('select', { 'aria-label': 'Changed file' });
    const mode = node('select', { 'aria-label': 'Diff layout' }, node('option', { value: 'split' }, 'Side by side'),
      node('option', { value: 'inline' }, 'Inline'));
    const diff = node('div', { class: 'diff-view' });
    const status = node('p', { class: 'subtle', role: 'status' });
    const snapshot = rev => rev === 'current' ? Promise.resolve(work) : workspace.api('/history/' + rev);
    let before, after, view, generation = 0;
    const paint = async () => {
      view?.destroy();
      if (!files.value) { diff.replaceChildren(node('p', { class: 'pane-empty' }, 'No file differences between these revisions.')); return; }
      view = await showDiff(diff, before, after, files.value, mode.value === 'inline', workspace.settings.theme === 'dark');
    };
    const compare = async () => {
      const current = ++generation;
      try {
        const result = await Promise.all([snapshot(base.value), snapshot(target.value)]);
        if (current !== generation) return;
        [before, after] = result;
        const paths = trackedFiles(before, after);
        files.replaceChildren(...paths.map(path => node('option', { value: path }, path)));
        status.textContent = `${paths.length} changed files`;
        await paint();
      } catch (error) { status.textContent = error.message; }
    };
    const restore = async (single) => {
      if (!before || (single && !files.value)) return;
      const path = files.value;
      dialog.close();
      const yes = await confirmAction(single ? 'Restore file from older revision?' : 'Restore older project revision?',
        'The current project will remain available in version history.', 'Restore');
      if (!yes) return;
      await workspace.mutate(project => {
        if (!single) {
          Object.assign(project, { ...before, rev: project.rev, deleted: false });
        } else {
          if (before.files[path]) project.files[path] = before.files[path];
          else delete project.files[path];
          if (!project.files[project.main]) project.main = inferMain(project.files);
        }
      }, single ? 'Restored file from history' : 'Restored project revision', single ? path : before.main);
    };
    const dialog = modal('Version history', node('div', { class: 'stack' },
      node('div', { class: 'settings-grid' }, node('label', {}, 'Older revision', base), node('label', {}, 'Compare with', target)),
      node('div', { class: 'row' }, files, mode), status, diff, node('footer', {},
        button('Restore file', () => restore(true)), button('Restore project version', () => restore(false), 'primary'))), true);
    for (const input of [base, target]) input.addEventListener('change', compare);
    for (const input of [mode, files]) input.addEventListener('change', () => paint().catch(error => { status.textContent = error.message; }));
    dialog.addEventListener('close', () => { view?.destroy(); }, { once: true });
    if (revisions.length > 1 && base.value === work.rev) base.value = revisions[1].rev;
    await compare();
  } catch (error) { workspace.showError(error); }
}

export async function showProposal(workspace, id) {
  try {
    const proposal = await workspace.api('/proposals/' + id);
    const before = proposal.base === workspace.project.rev ? workspace.project : await workspace.api('/history/' + proposal.base);
    const paths = Object.keys(proposal.changes).sort();
    const checked = new Set(paths);
    const stale = proposal.base !== workspace.project.rev;
    const available = !stale && proposal.status === 'pending';
    const list = node('div', { class: 'proposal-files' });
    const content = node('div', { class: 'diff-view' });
    const status = node('p', { class: 'subtle', role: 'status' }, stale ?
      'This proposal was based on an older project revision.' : `Proposal ${proposal.status} · ${paths.length} changed files`);
    const pdfArea = node('div', { class: 'pdf-area proposal-preview', hidden: true });
    const pages = node('span', { class: 'page-count' }, '');
    const viewer = new PdfPreview(pdfArea, pages);
    const navigation = node('div', { class: 'row', hidden: true }, button('Previous page', () => viewer.turn(-1)), pages,
      button('Next page', () => viewer.turn(1)));
    const mode = node('select', { 'aria-label': 'Diff layout' }, node('option', { value: 'split' }, 'Side by side'),
      node('option', { value: 'inline' }, 'Inline'));
    let current = paths[0];
    let view;
    let validation;
    let building = false;
    const activeProject = () => {
      const files = Object.assign(Object.create(null), before.files);
      for (const path of paths) {
        if (!checked.has(path)) continue;
        const entry = proposal.changes[path];
        if (entry) files[path] = entry;
        else delete files[path];
      }
      return { ...before, files };
    };
    const paint = async () => {
      view?.destroy();
      view = await showDiff(content, before, activeProject(), current, mode.value === 'inline', workspace.settings.theme === 'dark');
    };
    const approve = button('Approve selected', async () => {
      if (!validation?.success) return;
      try {
        if (!await workspace.flush()) return;
        const updated = await workspace.api('/proposals/' + id, 'PUT', {
          paths: [...checked], validation: validation.pdf
        });
        dialog.close();
        await workspace.replaceProject(updated);
        notice('AI changes applied. You can undo them in Version history.');
      } catch (error) { status.textContent = error.message; }
    }, 'primary', { disabled: true });
    const clear = () => {
      validation = null;
      approve.disabled = true;
      pdfArea.hidden = true;
      navigation.hidden = true;
    };
    for (const path of paths) {
      const added = !before.files[path];
      const removed = !proposal.changes[path];
      const toggle = node('input', { type: 'checkbox', checked: true, disabled: !available, 'aria-label': 'Include ' + path });
      toggle.addEventListener('change', () => {
        if (toggle.checked) checked.add(path);
        else checked.delete(path);
        clear();
        paint().catch(error => { status.textContent = error.message; });
      });
      list.append(node('div', { class: 'row' }, toggle, button(`${added ? 'Added' : removed ? 'Deleted' : 'Modified'} · ${path}`, () => {
        current = path;
        paint().catch(error => { status.textContent = error.message; });
      }, 'link-button')));
    }
    const compileButton = button('Compile selected changes', async () => {
      if (!available || !checked.size || building) return;
      const selection = [...checked];
      const project = activeProject();
      building = true;
      compileButton.disabled = true;
      approve.disabled = true;
      try {
        if (!await workspace.flush() || workspace.project.rev !== before.rev) throw new Error('The active project changed before validation.');
        const result = await workspace.performBuild(project, id, selection, false, message => { status.textContent = message; });
        if (selection.sort().join('\n') !== [...checked].sort().join('\n')) return;
        validation = result;
        if (validation.success) {
          status.textContent = `Proposal compiled · ${(validation.ms / 1000).toFixed(1)}s`;
          pdfArea.hidden = false;
          navigation.hidden = false;
          await viewer.load(validation.bytes);
          approve.disabled = false;
        } else {
          status.textContent = 'Compilation failed.';
          pdfArea.hidden = false;
          pdfArea.replaceChildren(node('pre', { class: 'raw-log' }, result.log));
        }
      } catch (error) { status.textContent = error.message; }
      finally { building = false; compileButton.disabled = false; }
    }, '', { disabled: !available });
    const dialog = modal('Review proposed changes', node('div', { class: 'stack' }, status, list,
      node('div', { class: 'row' }, mode, available ? button('Select all', () => {
        for (const input of list.querySelectorAll('input')) { input.checked = true; input.dispatchEvent(new Event('change')); }
      }) : null),
      content, navigation, pdfArea, node('footer', {},
        button('Reject all', async () => {
          try { await workspace.api('/proposals/' + id, 'PUT', { reject: true }); dialog.close(); notice('Proposal rejected.'); }
          catch (error) { status.textContent = error.message; }
        }, 'danger', { disabled: proposal.status !== 'pending' }), compileButton, approve)), true);
    mode.addEventListener('change', () => paint().catch(error => { status.textContent = error.message; }));
    dialog.addEventListener('close', () => { view?.destroy(); viewer.close(); }, { once: true });
    await paint();
    const cached = available && await workspace.api('/builds/' + id);
    if (cached?.success && cached.rev === before.rev && JSON.stringify(cached.selection) === JSON.stringify(paths)) {
      validation = cached;
      status.textContent = `Proposal compiled · ${(validation.ms / 1000).toFixed(1)}s`;
      pdfArea.hidden = false;
      navigation.hidden = false;
      await viewer.load(await loadBlob(cached.pdf));
      approve.disabled = false;
    }
  } catch (error) { workspace.showError(error); }
}
