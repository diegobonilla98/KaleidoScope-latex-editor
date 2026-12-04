import { BusyTexRunner, LuaLatex, PdfLatex, XeLatex } from 'texlyre-busytex';
import { loadBlob, pool } from './client.js';
import { textFile } from './shared.js';
import { supplementTex } from './tex-supplements.js';

const engine = { pdflatex: PdfLatex, xelatex: XeLatex, lualatex: LuaLatex };
const base = '/compiler';
let runner;
let current;
let reportProgress;
let lastProgress;
let collection;

function prepare(collectionName) {
  if (runner && collection === collectionName) return runner;
  runner?.terminate();
  collection = collectionName;
  const bundle = `${base}/texlive-${collection}.js`;
  runner = new BusyTexRunner({
    busytexBasePath: base, initRetries: 0,
    preloadDataPackages: [bundle],
    catalogDataPackages: [],
    onDownloadProgress: ({ percent }) => {
      const progress = Math.round(percent);
      if (progress === lastProgress) return;
      lastProgress = progress;
      reportProgress?.(`Preparing TeX Live · ${progress}%`);
    }
  });
  return runner;
}

export function stopCompiler(reason = new DOMException('Compilation canceled.', 'AbortError')) {
  const active = current;
  if (!active) return;
  current = null;
  runner?.terminate();
  runner = null;
  active.abort(reason);
}

export async function compileProject(project, onProgress, clean = false) {
  if (current) throw new Error('A compilation is already running.');
  if (!project.main || !Object.hasOwn(project.files, project.main)) throw new Error('Choose a main .tex document.');
  const abort = new AbortController();
  current = abort;
  reportProgress = onProgress;
  lastProgress = null;
  if (clean && runner) {
    runner.terminate();
    runner = null;
  }
  const start = performance.now();
  const cancelled = new Promise((_, reject) => {
    abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true });
  });
  const timer = setTimeout(() => {
    if (current === abort) stopCompiler(new DOMException('Compilation timed out after four minutes.', 'TimeoutError'));
  }, 240000);
  const job = async () => {
    onProgress?.('Loading project and TeX Live…');
    const entries = Object.entries(project.files).filter(([path]) => !/\.(?:log|fls|fdb_latexmk|synctex(?:\.gz)?)$/i.test(path));
    const files = await pool(entries, async ([path, entry]) => {
      const content = await loadBlob(entry.hash, abort.signal);
      return { path, content: path === project.main || textFile(path) ? new TextDecoder().decode(content) : content };
    });
    const main = files.find(file => file.path === project.main);
    const input = supplementTex(main, files, project.engine);
    const heavy = files.some(file => typeof file.content === 'string' &&
      /\\(?:documentclass|usepackage)(?:\[[^\]]*\])?\{[^}]*\b(?:acmart|llncs|elsarticle|pgfplots|biblatex)\b/.test(file.content));
    const selected = heavy || collection === 'extra' && runner ? 'extra' : 'recommended';
    const run = async collectionName => {
      abort.signal.throwIfAborted();
      const active = prepare(collectionName);
      await active.initialize();
      abort.signal.throwIfAborted();
      onProgress?.('Running LaTeX and bibliography passes…');
      const compiler = new engine[project.engine](active);
      const result = await compiler.compile({
        ...input, mainTexPath: main.path,
        shellEscape: false, verbose: 'info'
      });
      const log = result.logs?.flatMap(entry => [entry.cmd, entry.log || entry.stdout, entry.stderr, entry.missfontlog])
        .filter(Boolean).join('\n\n') || result.log || '';
      return { ...result, log, ms: performance.now() - start };
    };
    const first = await run(selected);
    if (selected === 'recommended' && !first.success && /(?:File|can.t find).{0,180}\.(?:sty|cls|bst|def|fd|tfm).{0,12}(?:not found|\n)/i.test(first.log)) {
      onProgress?.('Loading additional TeX Live packages…');
      return run('extra');
    }
    return first;
  };
  try {
    return await Promise.race([job(), cancelled]);
  } catch (error) {
    if (current === abort && runner) {
      runner.terminate();
      runner = null;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (current === abort) current = null;
  }
}

export function diagnostics(log, files, main) {
  const errors = [];
  const paths = Object.keys(files);
  const seen = new Set();
  function add(severity, path, line, message) {
    const key = `${severity}-${path}-${line}-${message}`;
    if (!seen.has(key)) errors.push({ severity, path, line, message });
    seen.add(key);
  }
  const lines = log.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const match = line.match(/^(.+\.(?:tex|sty|cls|bib)):(\d+):\s*(.+)$/);
    if (match) {
      const path = paths.find(path => match[1] === path || match[1].endsWith('/' + path)) || main;
      add('error', path, +match[2], match[3]);
    } else if (line.startsWith('! ')) {
      const near = lines.slice(index + 1, index + 10).join('\n').match(/^l\.(\d+)/m);
      add('error', main, +(near?.[1] || 1), line.slice(2));
    } else if (/Warning:|[OU]verfull \\hbox|Underfull \\hbox/i.test(line)) {
      add('warning', main, +(line.match(/(?:line|lines) (\d+)/i)?.[1] || 1), line.trim());
    }
    if (errors.length >= 200) break;
  }
  return errors;
}

export async function syncLocations(bytes) {
  const source = new Blob([bytes]);
  const stream = bytes[0] === 31 && bytes[1] === 139 ? source.stream().pipeThrough(new DecompressionStream('gzip')) : source.stream();
  const text = await new Response(stream).text();
  const files = Object.create(null);
  const points = [];
  let page = 1;
  const magnification = +(text.match(/^Magnification:(\d+)/m)?.[1] || 1000) / 1000;
  const unit = +(text.match(/^Unit:(\d+)/m)?.[1] || 1);
  const offsetX = +(text.match(/^X Offset:(-?\d+)/m)?.[1] || 0);
  const offsetY = +(text.match(/^Y Offset:(-?\d+)/m)?.[1] || 0);
  const scale = unit * magnification * 72 / 72.27 / 65536;
  for (const line of text.split('\n')) {
    const file = line.match(/^Input:(\d+):(.+)$/);
    const sheet = line.match(/^\{(\d+)/);
    const point = line.match(/^[xhvk([](\d+),(\d+)(?:,\d+)?:([-\d]+),([-\d]+)/);
    if (file) files[file[1]] = file[2].trimEnd().replaceAll('\\', '/').replace(/^\.\//, '');
    if (sheet) page = +sheet[1];
    if (point && page && +point[2] && files[point[1]]) points.push({
      path: files[point[1]], line: +point[2], page, x: (+point[3] + offsetX) * scale, y: (+point[4] + offsetY) * scale
    });
  }
  return points;
}

export function syncIndex(points, project) {
  const paths = new Set(Object.keys(project.files));
  const directory = project.main.slice(0, project.main.lastIndexOf('/') + 1);
  const mapped = new Map(), byFile = new Map(), byPage = new Map();
  for (const point of points) {
    if (!mapped.has(point.path)) {
      const raw = point.path.replace(/\/\.\//g, '/');
      const absolute = raw.startsWith('/');
      const exact = raw.replace(/^\/+/, '');
      const relative = directory + exact;
      const suffix = absolute ? [...paths].filter(path => raw.endsWith('/' + path)).sort((a, b) => b.length - a.length) : [];
      mapped.set(point.path, paths.has(exact) ? exact : paths.has(relative) ? relative : suffix[0]);
    }
    const path = mapped.get(point.path);
    if (!path) continue;
    const location = { ...point, path };
    if (!byFile.has(path)) byFile.set(path, []);
    if (!byPage.has(point.page)) byPage.set(point.page, []);
    byFile.get(path).push(location);
    byPage.get(point.page).push(location);
  }
  return { byFile, byPage };
}
