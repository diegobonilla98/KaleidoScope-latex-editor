export const MiB = 1024 * 1024;
export const maxFile = 24 * MiB;
export const maxProject = 120 * MiB;
export const maxFiles = 1500;
export const idPattern = /^[a-f0-9-]{36}$/;
export const hashPattern = /^[a-f0-9]{64}$/;
export const engines = ['pdflatex', 'xelatex', 'lualatex'];
export const textFile = path => /\.(tex|bib|cls|sty|bst|txt|md|tikz|csv|tsv|json|xml|yaml|yml|svg|dat|lua|cfg|def|fd|bbl|ltx|clo|ist|bbx|cbx|lbx|py|r|gitignore)$/i.test(path);
export const validPath = path => typeof path === 'string' && path.length <= 384 &&
  !/[\\:\x00-\x1f\x7f]/.test(path) &&
  path.split('/').every(part => part && part !== '.' && part !== '..' && part.length <= 160);
export const sleep = delay => new Promise(resolve => setTimeout(resolve, delay));

export async function digest(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

export function inferMain(files) {
  const candidates = Object.keys(files).filter(path => /\.tex$/i.test(path));
  return candidates.find(path => path === 'main.tex') ??
    candidates.find(path => /^(manuscript|paper|article|main|template)\.tex$/i.test(path)) ??
    candidates.sort((a, b) => a.split('/').length - b.split('/').length)[0] ?? '';
}

export const defaults = {
  theme: 'light', autoCompile: false, delay: 3000, model: 'gpt-6.1-terra', effort: 'low',
  monthlyBudget: 10, maxTurns: 5, maxOutput: 4000, compileShortcut: 'Mod-Enter'
};
export const models = {
  'gpt-6-luna': [0.05, 0.25], 'gpt-6.1-terra': [0.5, 2.5],
  'gpt-6.2-sol': [2, 10], 'gpt-6.2-astra': [8, 40]
};
