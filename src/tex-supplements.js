import packages from './vendor/tex-supplements.json';

const groups = {
  dsfont: 'doublestroke',
  algorithm: 'algorithms', algorithmic: 'algorithms',
  algorithmicx: 'algorithmicx', algc: 'algorithmicx', algcompatible: 'algorithmicx',
  algmatlab: 'algorithmicx', algpascal: 'algorithmicx', algpseudocode: 'algorithmicx'
};

export function supplementTex(main, files, engine) {
  const requested = new Set();
  for (const { path, content } of files) {
    if (!/\.(?:tex|sty|cls)$/i.test(path) || typeof content !== 'string') continue;
    const source = content.replace(/(?<!\\)%[^\n]*/g, '');
    for (const [, list] of source.matchAll(/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{([^}]+)\}/g)) {
      for (const name of list.split(',')) {
        const group = Object.hasOwn(groups, name.trim()) && groups[name.trim()];
        if (group) requested.add(group);
      }
    }
  }
  const directory = main.path.slice(0, main.path.lastIndexOf('/') + 1);
  const paths = new Set(files.map(file => file.path));
  const bundled = [];
  for (const group of requested) {
    for (const [name, encoded] of Object.entries(packages[group])) {
      const path = directory + name;
      if (!paths.has(path)) bundled.push({ path, content: Uint8Array.from(atob(encoded), character => character.charCodeAt(0)) });
    }
  }
  let input = main.content;
  if (engine === 'pdflatex' && bundled.some(file => file.path === directory + 'dstroke.map') &&
    !files.some(file => typeof file.content === 'string' && /\\pdfmapfile\s*\{\+?dstroke\.map\}/.test(file.content.replace(/(?<!\\)%[^\n]*/g, '')))) {
    input = '\\ifdefined\\pdfmapfile\\pdfmapfile{+dstroke.map}\\fi ' + input;
  }
  return { input, additionalFiles: [...files.filter(file => file !== main), ...bundled] };
}
