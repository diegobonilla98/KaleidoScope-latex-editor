import { build } from 'esbuild';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { BlobWriter, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';

await mkdir('dist/client', { recursive: true });
await mkdir('dist/.openai', { recursive: true });
const entries = ['.gitignore', '.openai/hosting.json', 'LICENSE', 'README.md', 'FOUNDATION.md', 'THIRD_PARTY.md',
  'package.json', 'package-lock.json', 'build.mjs', 'dev.mjs'];
for (const directory of ['src', 'tests', 'drizzle']) {
  for (const entry of (await readdir(directory, { recursive: true, withFileTypes: true })).filter(file => file.isFile())) {
    entries.push(resolve(entry.parentPath, entry.name).slice(resolve('.').length + 1).replaceAll('\\', '/'));
  }
}
const writer = new ZipWriter(new BlobWriter('application/zip'));
for (const path of entries.sort()) {
  await writer.add(path, new Uint8ArrayReader(await readFile(path)), { lastModDate: new Date('2026-12-04T00:00:00Z') });
}
const source = Buffer.from(await (await writer.close()).arrayBuffer()).toString('base64');
await writeFile('dist/client/source.txt', source);
await build({
  entryPoints: ['src/app.js'], outfile: 'dist/client/app.js', bundle: true, format: 'esm',
  target: ['es2022'], minify: true, legalComments: 'inline',
  loader: { '.cls': 'text', '.bst': 'text', '.txt': 'text' }
});
await build({
  entryPoints: ['src/worker.js'], outfile: 'dist/server/index.js', bundle: true,
  format: 'esm', target: 'es2022', minify: true, legalComments: 'inline',
  plugins: [{
    name: 'serve-files-as-text',
    setup(builder) {
      builder.onResolve({ filter: /pdfjs-dist\/build\/pdf\.worker\.min\.mjs$/ }, () => ({
        path: resolve('node_modules/pdfjs-dist/build/pdf.worker.min.mjs'), namespace: 'file'
      }));
      builder.onLoad({ filter: /(?:dist[\\/]client[\\/]app\.js|pdf\.worker\.min\.mjs)$/ }, async args => {
        return { contents: await readFile(args.path), loader: 'text' };
      });
    }
  }],
  loader: { '.html': 'text', '.css': 'text', '.txt': 'text', '': 'text' }
});
await cp('.openai/hosting.json', 'dist/.openai/hosting.json');
await cp('drizzle', 'dist/.openai/drizzle', { recursive: true });
