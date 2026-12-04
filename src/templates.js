import { importProject, pool, upload } from './client.js';
import { inferMain } from './shared.js';

export const choices = [
  ['article', 'Research article'],
  ['ieee', 'IEEE conference'],
  ['cvpr', 'CVPR 2027 author kit'],
  ['neurips', 'NeurIPS 2026 author kit'],
  ['acm', 'ACM proceedings'],
  ['springer', 'Springer LNCS'],
  ['elsevier', 'Elsevier article'],
  ['arxiv', 'arXiv preprint'],
  ['blank', 'Blank project']
];

const classes = {
  ieee: String.raw`\documentclass[conference]{IEEEtran}`,
  acm: String.raw`\documentclass[sigconf,nonacm]{acmart}`,
  springer: String.raw`\documentclass[runningheads]{llncs}`,
  elsevier: String.raw`\documentclass[preprint]{elsarticle}`
};
const bibStyles = { ieee: 'IEEEtran', acm: 'ACM-Reference-Format', springer: 'splncs04', elsevier: 'elsarticle-num' };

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
  const classCommand = classes[choice] || String.raw`\documentclass[11pt]{article}`;
  const sources = {
    'main.tex': String.raw`${classCommand}
\usepackage{amsmath,amssymb,graphicx,booktabs}
\title{Research manuscript}
\author{${choice === 'acm' ? 'Author' : 'Your Name'}}
\date{}
\begin{document}
${choice === 'elsevier' ? '\\begin{frontmatter}\n\\title{Research manuscript}\n\\author{Your Name}\n\\begin{abstract}\nState the research question and contribution.\n\\end{abstract}\n\\end{frontmatter}' :
    choice === 'acm' ? '\\begin{abstract}\nState the research question and contribution.\n\\end{abstract}\n\\maketitle' :
      '\\maketitle\n\\begin{abstract}\nState the research question and contribution.\n\\end{abstract}'}
\input{sections/method}
\input{sections/results}
\bibliographystyle{${bibStyles[choice] || 'plain'}}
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
  const entries = Object.entries(sources);
  const files = Object.fromEntries(await pool(entries, async ([path, value]) => [path, await upload(value, true)]));
  return { files, directories: ['sections'], main: 'main.tex' };
}
