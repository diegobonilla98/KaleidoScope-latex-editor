import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { BlobReader, BlobWriter, TextReader, Uint8ArrayReader, ZipReader, ZipWriter } from '@zip.js/zip.js';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const origin = process.env.KALEIDOSCOPE_TEST_URL || 'http://127.0.0.1:3876';
const executablePath = process.env.KALEIDOSCOPE_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const directory = await mkdtemp(join(tmpdir(), 'kaleidoscope-browser-'));
const browser = await chromium.launch({ executablePath });
const options = { acceptDownloads: true, storageState: process.env.KALEIDOSCOPE_BROWSER_STATE || undefined };
const context = await browser.newContext({ ...options, viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const output = [];
const problems = [];
page.on('pageerror', error => problems.push(error.message));
page.on('requestfailed', request => {
  if (new URL(request.url()).pathname.startsWith('/compiler/')) console.log('Compiler request failed', request.url(), request.failure()?.errorText);
});
page.on('response', response => {
  if (response.status() >= 400 && new URL(response.url()).pathname.startsWith('/compiler/')) {
    console.log('Compiler response', response.status(), response.url());
  }
});

async function begin(name, template) {
  await page.goto(origin);
  await page.getByRole('heading', { name: 'Projects', exact: true }).waitFor();
  await page.getByRole('button', { name: 'New project', exact: true }).first().click();
  await page.getByLabel('Project name').fill(name);
  await page.getByLabel('Template', { exact: true }).selectOption(template);
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await page.getByRole('heading', { name, exact: true }).waitFor({ timeout: 50000 });
  await page.locator('.cm-content').waitFor();
}

async function compile(label, succeed = true) {
  const started = Date.now();
  await page.getByRole('button', { name: 'Compile', exact: true }).click();
  await page.getByRole('button', { name: 'Compile', exact: true }).waitFor({ timeout: 245000 });
  const status = await page.locator('.build-status').innerText();
  const log = await page.locator('.raw-log').first().textContent({ timeout: 1000 }).catch(() => '');
  const toast = await page.locator('#notifications').innerText();
  output.push({ label, status, wallSeconds: (Date.now() - started) / 1000,
    diagnostics: succeed && status.startsWith('Compiled') ? undefined : (toast + '\n' + log.slice(-1600)).trim() });
  console.log(JSON.stringify(output.at(-1)));
  if (succeed) {
    assert.match(status, /^Compiled/);
    await page.locator('.paper-page canvas').first().waitFor();
  } else assert.match(status, /^Failed/);
}

async function importZip(name, bytes) {
  await page.goto(origin);
  await page.getByText('Import', { exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Project ZIP', exact: true }).click();
  await (await chooser).setFiles({ name: name + '.zip', mimeType: 'application/zip', buffer: Buffer.from(bytes) });
  await page.getByRole('heading', { name, exact: true }).waitFor({ timeout: 50000 });
  await page.locator('.cm-content').waitFor();
}

async function fixture() {
  const zip = new ZipWriter(new BlobWriter());
  const image = new Uint8Array(await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 300;
    canvas.height = 140;
    const rendering = canvas.getContext('2d');
    rendering.fillStyle = '#224fc8';
    rendering.fillRect(20, 20, 260, 100);
    const blob = await new Promise(resolve => canvas.toBlob(resolve));
    return [...new Uint8Array(await blob.arrayBuffer())];
  }));
  const files = {
    'main.tex': String.raw`\documentclass{article}
\usepackage{amsmath,graphicx,booktabs,tikz,pgfplots}
\pgfplotsset{compat=1.18}
\title{Compiler regression manuscript}\author{QA}
\begin{document}
\maketitle
\input{sections/method}
\begin{figure}[h]\centering\includegraphics[width=.4\linewidth]{figures/sample.png}\caption{Uploaded figure}\end{figure}
\begin{tikzpicture}\begin{axis}\addplot {x^2};\end{axis}\end{tikzpicture}
\bibliographystyle{plain}\bibliography{references}
\appendix\section{Supplementary derivation}\label{sec:app}
\end{document}`,
    'sections/method.tex': String.raw`\section{Method}
Equation~\ref{eq:1} is explained in Appendix~\ref{sec:app}. See \cite{lamport1994latex}.
\begin{equation}\label{eq:1}f(x)=x^2\end{equation}
\begin{tabular}{lr}\toprule Quantity & Value\\\midrule Variable & 1\\\bottomrule\end{tabular}`,
    'references.bib': '@book{lamport1994latex,title={LaTeX: A Document Preparation System},author={Lamport, Leslie},year={1994},publisher={Addison-Wesley}}'
  };
  for (const [path, content] of Object.entries(files)) await zip.add(path, new TextReader(content));
  await zip.add('figures/sample.png', new Uint8ArrayReader(image));
  await zip.add('supplement', null, { directory: true });
  return new Uint8Array(await (await zip.close()).arrayBuffer());
}

async function change(text, end = false) {
  const editor = page.locator('.cm-content').first();
  await editor.click();
  await editor.press(end ? 'Control+End' : 'Control+Home');
  await page.keyboard.insertText(text);
}

try {
  const templatesOnly = Boolean(process.env.KALEIDOSCOPE_TEST_TEMPLATES_ONLY);
  if (!templatesOnly && !process.env.KALEIDOSCOPE_TEST_MULTIFILE_ONLY) {
    await begin('Acceptance · Article', 'article');
    await compile('Article first build');
    await compile('Article warm build');
  } else await page.goto(origin);
  if (!templatesOnly) {
  const archive = await fixture();
  await importZip('Acceptance · Multi-file regression', archive);
  await compile('Multi-file PNG, equations, table, BibTeX, TikZ, PGFPlots, appendix');
  const address = page.url();
  const other = await browser.newContext({ ...options, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mobile = await other.newPage();
  await mobile.goto(address);
  await mobile.getByRole('heading', { name: 'Acceptance · Multi-file regression' }).waitFor();
  await mobile.getByRole('button', { name: 'Files', exact: true }).click();
  await mobile.getByRole('button', { name: 'main.tex', exact: false }).first().waitFor();
  await mobile.getByRole('button', { name: 'PDF', exact: true }).click();
  await mobile.locator('.paper-page canvas').first().waitFor();
  await mobile.getByRole('button', { name: 'Editor', exact: true }).click();
  await mobile.locator('.cm-content').waitFor();
  await change('% browser-autosave\n');
  await page.getByRole('button', { name: 'Saved', exact: true }).waitFor();
  await mobile.locator('.cm-content').click();
  await mobile.locator('.cm-content').press('Control+Home');
  await mobile.keyboard.insertText('% second session\n');
  await mobile.getByRole('button', { name: 'Draft conflict', exact: true }).waitFor();
  await page.reload();
  await page.locator('.cm-content').getByText('% browser-autosave', { exact: true }).waitFor();
  assert.match(await page.locator('.cm-content').textContent(), /browser-autosave/);
  await change('\\UnrecognizedCompilerCheck\n');
  await page.getByRole('button', { name: 'Saved', exact: true }).waitFor();
  await compile('Invalid TeX preserves last good PDF', false);
  await page.locator('.paper-page canvas').first().waitFor();
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await page.getByRole('button', { name: 'Restore project version' }).click();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await page.getByText('Restored project revision.', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Saved', exact: true }).waitFor();
  await compile('Restored version');
  await page.getByText('Project', { exact: true }).click();
  const save = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export source ZIP' }).click();
  const downloaded = await save;
  const zipData = await readFile(await downloaded.path());
  const zipReader = new ZipReader(new BlobReader(new Blob([zipData])));
  assert.ok((await zipReader.getEntries()).some(entry => entry.filename === 'figures/sample.png'));
  await zipReader.close();
  await importZip('Acceptance · Reimport', zipData);
  await compile('Reimported source ZIP');
  await page.screenshot({ path: join(directory, 'desktop.png') });
  await mobile.screenshot({ path: join(directory, 'mobile.png') });
  }
  const templates = [['ieee', 'IEEE'], ['cvpr', 'CVPR'], ['neurips', 'NeurIPS']];
  for (const [choice, name] of templates.filter(([id]) => !process.env.KALEIDOSCOPE_TEST_TEMPLATE || process.env.KALEIDOSCOPE_TEST_TEMPLATE === id)) {
    try {
      await begin('Acceptance · ' + name, choice);
      await compile(name + ' author template');
    } catch (error) {
      const dialog = await page.locator('#dialog').innerText().catch(() => '');
      output.push({ label: name, failure: error.message, dialog });
      console.log(JSON.stringify(output.at(-1)));
    }
  }
  console.log(JSON.stringify({ screenshots: directory, problems, results: output }));
  if (problems.length || output.some(result => result.failure)) process.exitCode = 1;
} finally {
  await browser.close();
}
