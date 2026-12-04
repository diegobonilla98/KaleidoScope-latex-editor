import { importProject, pool, upload } from './client.js';
import { inferMain } from './shared.js';
import ieeeClass from './vendor/ieeetran/IEEEtran.cls';
import ieeeBibliography from './vendor/ieeetran/IEEEtran.bst';
import ieeeLicense from './vendor/ieeetran/LPPL.txt';

export const choices = [
  ['article', 'Research article'],
  ['ieee', 'IEEE conference'],
  ['cvpr', 'CVPR 2027 author kit'],
  ['neurips', 'NeurIPS 2026 author kit'],
  ['arxiv', 'arXiv preprint'],
  ['blank', 'Blank project']
];

export async function makeTemplate(choice, onProgress) {
  if (choice === 'blank') return { files: {}, directories: [], main: '' };
  if (['cvpr', 'neurips'].includes(choice)) {
    const download = await fetch('/api/templates/' + choice);
    if (!download.ok) throw new Error('The official author kit is unavailable.');
    const { files, directories } = await importProject(await download.blob(), onProgress);
    const root = Object.keys(files)[0]?.split('/')[0];
    if (root && Object.keys(files).every(path => path.startsWith(root + '/'))) {
      const strip = path => path.slice(root.length + 1);
      const normalized = Object.fromEntries(Object.entries(files).map(([path, value]) => [strip(path), value]));
      return { files: normalized, directories: directories.filter(path => path.startsWith(root + '/')).map(strip),
        main: choice === 'neurips' && normalized['neurips_2026.tex'] ? 'neurips_2026.tex' : inferMain(normalized) };
    }
    return { files, directories, main: choice === 'neurips' && files['neurips_2026.tex'] ? 'neurips_2026.tex' : inferMain(files) };
  }
  const classCommand = choice === 'ieee' ? String.raw`\documentclass[conference]{IEEEtran}` : String.raw`\documentclass[11pt]{article}`;
  const sources = {
    'main.tex': String.raw`${classCommand}
\usepackage{amsmath,amssymb,graphicx,booktabs}
\title{Research manuscript}
\author{Your Name}
\date{}
\begin{document}
\maketitle
\begin{abstract}
State the research question and contribution.
\end{abstract}
\input{sections/method}
\input{sections/results}
\bibliographystyle{${choice === 'ieee' ? 'IEEEtran' : 'plain'}}
\bibliography{references}
\appendix
\input{sections/appendix}
\end{document}
`,
    'sections/method.tex': String.raw`\section{Method}
\label{sec:method}
Describe the assumptions, design, and mathematical formulation.
\begin{equation}
\label{eq:objective}
\theta^\star = \arg\min_\theta \mathcal{L}(\theta).
\end{equation}
`,
    'sections/results.tex': String.raw`\section{Results}
Report measured results and their uncertainties. Equation~\ref{eq:objective} describes the objective.
`,
    'sections/appendix.tex': String.raw`\section{Supplementary details}
Record additional experimental settings and derivations.
`,
    'references.bib': ''
  };
  if (choice === 'ieee') {
    Object.assign(sources, {
      'IEEEtran.cls': ieeeClass, 'IEEEtran.bst': ieeeBibliography, 'IEEEtran-LPPL.txt': ieeeLicense,
      'references.bib': '@book{lamport1994latex, author={Leslie Lamport}, title={LaTeX: A Document Preparation System}, edition={2}, publisher={Addison-Wesley}, year={1994}}\n'
    });
    sources['sections/method.tex'] += String.raw`The manuscript uses LaTeX for typesetting~\cite{lamport1994latex}.` + '\n';
  }
  const entries = Object.entries(sources);
  const files = Object.fromEntries(await pool(entries, async ([path, value]) => [path, await upload(value, true)]));
  return { files, directories: ['sections'], main: 'main.tex' };
}
