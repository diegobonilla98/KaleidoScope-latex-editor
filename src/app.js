import { icon } from './icons.js';
import { ask, backup, button, confirmAction, download, importProject, makeZip, menu, modal, node, notice, request, restoreBackup, timestamp } from './client.js';
import { defaults, inferMain } from './shared.js';
import { choices, makeTemplate } from './templates.js';
import { Workspace } from './workspace.js';

const app = document.querySelector('#app');
const brand = 'KaleidoScope';
let settings = { ...defaults };
let workspace;
let listFilter = 'active';
let listSort = 'recent';
let query = '';
let routeToken = 0;

const logo = (open = home) => button(node('span', { class: 'brand' }, node('span', { class: 'brand-mark', 'aria-hidden': 'true' }, icon('mark', 25)), brand),
  open, 'logo-button', { 'aria-label': 'KaleidoScope projects' });

async function loadSettings() {
  settings = await request('settings');
  document.documentElement.dataset.theme = settings.theme;
  return settings;
}

function openPicker(accept, action) {
  const file = node('input', { type: 'file', accept });
  file.addEventListener('change', () => { if (file.files.length) action(file.files[0]); });
  file.click();
}

async function create() {
  const title = node('input', { required: true, maxlength: 160, placeholder: 'Research manuscript', autofocus: true });
  const choice = node('select', { 'aria-label': 'Template' }, choices.map(([value, name]) => node('option', { value }, name)));
  const status = node('div', { class: 'subtle', role: 'status' });
  const submit = node('button', { type: 'submit', class: 'primary' }, 'Create project');
  const form = node('form', { class: 'stack' }, node('label', {}, 'Project name', title),
    node('label', {}, 'Template', choice), status, node('footer', {}, submit));
  const dialog = modal('New project', form);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    submit.disabled = true;
    status.textContent = 'Preparing template…';
    try {
      const source = await makeTemplate(choice.value, (done, total) => { status.textContent = `Importing ${done} / ${total} files…`; });
      const project = await request('projects', 'POST', { title: title.value, engine: 'pdflatex', ...source });
      dialog.close();
      await open(project.id);
    } catch (error) {
      status.textContent = error.message;
      submit.disabled = false;
    }
  });
}

async function importFile(file, prism) {
  const status = node('p', { role: 'status' }, 'Checking ZIP structure…');
  const dialog = modal(prism ? 'Import Prism archive' : 'Import project ZIP', status);
  try {
    const data = await importProject(file, (done, total) => { status.textContent = `Uploading ${done} / ${total} files…`; });
    const title = file.name.replace(/\.zip$/i, '').slice(0, 160);
    const roots = [...new Set(Object.keys(data.files).filter(path => path.includes('/')).map(path => path.split('/')[0]))];
    const manuscripts = roots.filter(root => Object.keys(data.files).some(path => path.startsWith(root + '/') && /\.tex$/i.test(path)));
    if (prism && manuscripts.length > 1 && !Object.keys(data.files).some(path => !path.includes('/') && /\.tex$/i.test(path))) {
      for (const root of manuscripts) {
        const files = Object.fromEntries(Object.entries(data.files).filter(([path]) => path.startsWith(root + '/'))
          .map(([path, entry]) => [path.slice(root.length + 1), entry]));
        const directories = data.directories.filter(path => path.startsWith(root + '/')).map(path => path.slice(root.length + 1));
        await request('projects', 'POST', { title: root.slice(0, 160), files, directories, main: inferMain(files), engine: 'pdflatex' });
      }
      const unassigned = Object.fromEntries(Object.entries(data.files).filter(([path]) => !manuscripts.includes(path.split('/')[0])));
      if (Object.keys(unassigned).length) await request('projects', 'POST', {
        title: (title + ' metadata').slice(0, 160), files: unassigned, main: '', engine: 'pdflatex', archived: true
      });
      dialog.close();
      notice(`Imported ${manuscripts.length} Prism projects.`);
      await home();
      return;
    }
    const project = await request('projects', 'POST', { title, ...data, main: inferMain(data.files), engine: 'pdflatex' });
    dialog.close();
    await open(project.id);
  } catch (error) {
    status.textContent = error.message;
  }
}

async function saveBackup() {
  const status = node('p', { role: 'status' }, 'Preparing your backup…');
  const dialog = modal('Download workspace backup', status);
  try {
    const file = await backup(message => { status.textContent = message; });
    download(file, `kaleidoscope-${new Date().toISOString().slice(0, 10)}.zip`);
    dialog.close();
    notice('Workspace backup downloaded.');
  } catch (error) { status.textContent = error.message; }
}

function chooseBackup() {
  openPicker('.zip', async file => {
    const status = node('p', { role: 'status' }, 'Validating your backup…');
    const dialog = modal('Restore workspace backup', status);
    try {
      const count = await restoreBackup(file, message => { status.textContent = message; });
      await loadSettings();
      dialog.close();
      notice(`Restored ${count} projects.`);
      await home();
    } catch (error) { status.textContent = error.message; }
  });
}

async function manage(project, operation) {
  try {
    if (operation === 'duplicate') {
      const result = await request(`projects/${project.id}/duplicate`, 'POST', {});
      await open(result.id);
      return;
    }
    if (operation === 'delete' && !await confirmAction('Move project to Trash?',
      `You can restore “${project.title}” from Trash.`, 'Move to Trash')) return;
    if (operation === 'export') {
      const loaded = await request(`projects/${project.id}`);
      download(await makeZip(loaded), project.title + '.zip');
      return;
    }
    const loaded = await request(`projects/${project.id}`);
    if (operation === 'rename') {
      loaded.title = await ask('Rename project', 'Project name', loaded.title, 'Rename');
      if (!loaded.title) return;
    }
    if (operation === 'archive') loaded.archived = !loaded.archived;
    if (operation === 'delete' || operation === 'recover') loaded.deleted = operation === 'delete';
    loaded.message = ({ rename: 'Renamed project', archive: 'Changed archive status', delete: 'Moved to Trash', recover: 'Recovered project' })[operation];
    await request(`projects/${project.id}`, 'PUT', loaded);
    await home();
  } catch (error) { notice(error.message, true); }
}

function projectList(projects, container) {
  const filtered = projects.filter(project => (listFilter === 'trash' ? project.deleted :
    !project.deleted && Boolean(project.archived) === (listFilter === 'archived')) &&
    project.title.toLowerCase().includes(query.toLowerCase()));
  filtered.sort((a, b) => listSort === 'name' ? a.title.localeCompare(b.title) :
    listSort === 'updated' ? b.updated - a.updated : b.opened - a.opened);
  if (!filtered.length) {
    container.replaceChildren(node('div', { class: 'empty-projects' },
      node('span', { class: 'empty-icon', 'aria-hidden': 'true' }, icon('pdf', 32)),
      node('h2', {}, query ? 'No matching projects' : listFilter === 'active' ? 'Start a manuscript' : 'No projects here'),
      node('p', { class: 'subtle' }, query ? 'Try another search.' : listFilter === 'active' ?
        'Create a project from a scientific template or import an existing LaTeX ZIP.' : ''),
      listFilter === 'active' && !query ? button('New project', create, 'primary') : null
    ));
    return;
  }
  container.replaceChildren(...filtered.map(project => node('article', { class: 'project-row' },
    node('span', { class: 'file-glyph', 'aria-hidden': 'true' }, 'TₑX'),
    node('div', { class: 'project-name' }, project.deleted ? node('strong', {}, project.title) :
      button(project.title, () => open(project.id), 'link-button'), node('small', { class: 'subtle' }, project.main || 'Empty project')),
    node('time', { datetime: new Date(project.updated).toISOString(), title: 'Last modified' }, timestamp(project.updated)),
    menu('More', project.deleted ? [['Restore', () => manage(project, 'recover')], ['Export ZIP', () => manage(project, 'export')]] :
      [['Rename', () => manage(project, 'rename')], ['Duplicate', () => manage(project, 'duplicate')],
        ['Export ZIP', () => manage(project, 'export')], [project.archived ? 'Unarchive' : 'Archive', () => manage(project, 'archive')],
        ['Move to Trash', () => manage(project, 'delete')]])
  )));
}

async function renderHome() {
  const token = ++routeToken;
  document.title = 'Projects · KaleidoScope';
  app.replaceChildren(node('div', { class: 'loading' }, 'Loading projects…'));
  try {
    const projects = await request('projects');
    if (token !== routeToken) return;
    const list = node('section', { class: 'project-list', 'aria-label': 'Projects' });
    const refresh = () => projectList(projects, list);
    const tabs = node('nav', { class: 'home-tabs', 'aria-label': 'Project status' });
    const renderTabs = () => tabs.replaceChildren(...[['active', 'Active'], ['archived', 'Archived'], ['trash', 'Trash']]
      .map(([value, label]) => button(label, () => { listFilter = value; renderTabs(); refresh(); },
        value === listFilter ? 'selected' : '', { 'aria-pressed': value === listFilter ? 'true' : 'false' })));
    renderTabs();
    const search = node('input', { type: 'search', placeholder: 'Search projects', 'aria-label': 'Search projects', value: query,
      oninput: event => { query = event.target.value; refresh(); } });
    const sort = node('select', { 'aria-label': 'Sort projects', onchange: event => { listSort = event.target.value; refresh(); } },
      node('option', { value: 'recent' }, 'Recently opened'), node('option', { value: 'updated' }, 'Last modified'), node('option', { value: 'name' }, 'Name'));
    sort.value = listSort;
    app.replaceChildren(node('header', { class: 'home-header' }, logo(),
      node('div', { class: 'row' }, button('Settings', showSettings), menu('Workspace', [
        ['Download backup', saveBackup], ['Restore backup', chooseBackup],
        ['Download application source', () => { location.href = '/source.zip'; }],
        ['License', () => window.open('/license', '_blank', 'noopener')],
        ['Sign out', () => { location.href = '/signout-with-chatgpt?return_to=%2F'; }]
      ]))),
      node('div', { class: 'library' }, node('div', { class: 'page-heading' },
        node('div', {}, node('h1', {}, 'Projects'), node('p', { class: 'subtle' }, 'Your private LaTeX research workspace')),
        node('div', { class: 'row' }, menu('Import', [['Project ZIP', () => openPicker('.zip', file => importFile(file, false))],
          ['Prism project export', () => openPicker('.zip', file => importFile(file, true))]]), button('New project', create, 'primary'))),
        node('div', { class: 'project-tools' }, tabs, node('div', { class: 'row' }, search, sort)),
        list));
    refresh();
  } catch (error) {
    app.replaceChildren(node('div', { class: 'loading' }, node('p', {}, error.message), button('Retry', renderHome)));
  }
}

async function home() {
  if (workspace && !await workspace.leave()) return;
  workspace = null;
  if (location.pathname !== '/') history.pushState({}, '', '/');
  await renderHome();
}

async function open(id, push = true) {
  if (workspace && workspace.project.id !== id && !await workspace.leave()) return;
  const token = ++routeToken;
  try {
    const project = await request(`projects/${id}/open`, 'POST', {});
    if (token !== routeToken) return;
    if (push && location.pathname !== `/project/${id}`) history.pushState({}, '', `/project/${id}`);
    document.title = project.title + ' · KaleidoScope';
    workspace = new Workspace(app, project, settings, { back: home, settings: showSettings });
    await workspace.start();
  } catch (error) {
    notice(error.message, true);
    await home();
  }
}

function numberField(name, min, max, value) {
  return node('input', { name, type: 'number', min, max, value, required: true });
}

async function showSettings() {
  try { await loadSettings(); } catch (error) { notice(error.message, true); return; }
  const select = (name, pairs) => {
    const item = node('select', { name }, pairs.map(([key, label]) => node('option', { value: key }, label)));
    item.value = settings[name];
    return item;
  };
  const status = node('p', { class: 'subtle', role: 'status' }, settings.keyConfigured ? 'OpenAI API key configured.' : 'Add your OpenAI API key to activate the assistant.');
  const key = node('input', { type: 'password', autocomplete: 'off', placeholder: 'OpenAI API key', 'aria-label': 'OpenAI API key' });
  const saveKey = async () => {
    try {
      await request('settings/key', 'PUT', { key: key.value.trim() });
      key.value = '';
      status.textContent = 'OpenAI API key saved.';
    } catch (error) { status.textContent = error.message; }
  };
  const form = node('form', { class: 'stack settings-form' },
    node('div', { class: 'settings-grid' },
      node('label', {}, 'Theme', select('theme', [['light', 'Light'], ['dark', 'Dark']])),
      node('label', {}, 'Compile shortcut', select('compileShortcut', [['Mod-Enter', 'Ctrl/⌘ + Enter'], ['Mod-Shift-Enter', 'Ctrl/⌘ + Shift + Enter']])),
      node('label', {}, 'Automatic compilation delay (ms)', numberField('delay', 1000, 30000, settings.delay)),
      node('label', { class: 'check' }, node('input', { name: 'autoCompile', type: 'checkbox', checked: settings.autoCompile }), 'Compile automatically'),
      node('label', {}, 'OpenAI model', select('model', Object.keys(settings.models).map(model => [model, model]))),
      node('label', {}, 'Reasoning effort', select('effort', ['low', 'medium', 'high'].map(level => [level, level]))),
      node('label', {}, 'Monthly inference budget (USD)', numberField('monthlyBudget', 1, 1000, settings.monthlyBudget)),
      node('label', {}, 'Tool and repair iteration limit', numberField('maxTurns', 1, 10, settings.maxTurns)),
      node('label', {}, 'Maximum output tokens per call', numberField('maxOutput', 500, 12000, settings.maxOutput))),
    node('div', { class: 'stack' }, node('h3', {}, 'OpenAI credentials'), status,
      node('div', { class: 'row' }, key, button('Save key', saveKey)),
      node('div', { class: 'row' }, button('Test saved connection', async () => {
        status.textContent = 'Checking access to the saved model…';
        try { const result = await request('settings/test', 'POST', {}); status.textContent = `Connected to ${result.model}.`; }
        catch (error) { status.textContent = error.message; }
      }), button('Remove key', async () => {
        try { await request('settings/key', 'PUT', { key: null }); status.textContent = 'Stored key removed.'; }
        catch (error) { status.textContent = error.message; }
      })),
      node('p', { class: 'subtle' }, `This month · ${settings.usage.input.toLocaleString()} input tokens · ${settings.usage.output.toLocaleString()} output tokens · estimated $${settings.usage.dollars.toFixed(3)}`)),
    node('footer', {}, node('button', { type: 'submit', class: 'primary' }, 'Save settings')));
  const dialog = modal('Workspace settings', form);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const values = { ...settings, ...Object.fromEntries(new FormData(form)) };
    for (const field of ['delay', 'monthlyBudget', 'maxTurns', 'maxOutput']) values[field] = Number(values[field]);
    values.autoCompile = values.autoCompile === 'on';
    try {
      await request('settings', 'PUT', values);
      await loadSettings();
      workspace?.configure(settings);
      dialog.close();
      notice('Settings saved.');
    } catch (error) { status.textContent = error.message; }
  });
}

window.addEventListener('popstate', async () => {
  if (workspace && !await workspace.leave()) {
    history.pushState({}, '', '/project/' + workspace.project.id);
    return;
  }
  workspace = null;
  const id = location.pathname.split('/')[2];
  if (id) await open(id, false);
  else await renderHome();
});

try {
  await loadSettings();
  const id = location.pathname.split('/')[2];
  if (id) await open(id, false);
  else await renderHome();
} catch (error) {
  app.replaceChildren(node('div', { class: 'loading' }, node('p', {}, error.message),
    button('Reload', () => location.reload())));
}
