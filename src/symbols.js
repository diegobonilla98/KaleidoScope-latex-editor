import { snippetCompletion } from '@codemirror/autocomplete';
import { button, modal, node } from './client.js';

const groups = {
  Greek: 'α:alpha β:beta γ:gamma δ:delta ε:epsilon ϵ:varepsilon ζ:zeta η:eta θ:theta ϑ:vartheta ι:iota κ:kappa λ:lambda μ:mu ν:nu ξ:xi π:pi ϖ:varpi ρ:rho ϱ:varrho σ:sigma ς:varsigma τ:tau υ:upsilon φ:phi ϕ:varphi χ:chi ψ:psi ω:omega Γ:Gamma Δ:Delta Θ:Theta Λ:Lambda Ξ:Xi Π:Pi Σ:Sigma Υ:Upsilon Φ:Phi Ψ:Psi Ω:Omega',
  Relations: '≠:neq ≤:leq ≥:geq ≈:approx ≡:equiv ∼:sim ≃:simeq ∝:propto ≪:ll ≫:gg ⊥:perp ∥:parallel ∣:mid ≅:cong ≍:asymp ≺:prec ≻:succ',
  Arrows: '←:leftarrow →:rightarrow ↔:leftrightarrow ⇐:Leftarrow ⇒:Rightarrow ⇔:Leftrightarrow ↦:mapsto ⟶:longrightarrow ⟷:longleftrightarrow ↑:uparrow ↓:downarrow ↪:hookrightarrow ↗:nearrow ↘:searrow',
  Operators: '∑:sum ∏:prod ∫:int ∮:oint ∂:partial ∇:nabla ±:pm ∓:mp ×:times ÷:div ⋅:cdot ∘:circ ∗:ast ⊕:oplus ⊗:otimes ⊙:odot ⋆:star √:sqrt{}',
  'Sets and logic': '∈:in ∉:notin ∋:ni ⊂:subset ⊆:subseteq ⊃:supset ⊇:supseteq ∪:cup ∩:cap ∅:emptyset ∀:forall ∃:exists ¬:neg ∧:land ∨:lor ⋃:bigcup ⋂:bigcap',
  'Other symbols': '∞:infty ℏ:hbar ℓ:ell ℘:wp ℜ:Re ℑ:Im ℵ:aleph ∠:angle △:triangle ◇:diamond □:Box ♯:sharp ♭:flat ♮:natural …:ldots ⋯:cdots ⋮:vdots ⋱:ddots',
  Accents: 'x̂:hat{} x̃:tilde{} x̄:bar{} x⃗:vec{} ẋ:dot{} ẍ:ddot{} x̌:check{} x̆:breve{}'
};
const extra = [
  { glyph: 'a⁄b', tex: '\\frac{}{}', name: 'fraction' },
  { glyph: 'xᵀ', tex: '\\mathrm{T}', name: 'upright math text' },
  { glyph: 'a̅', tex: '\\overline{}', name: 'overline' },
  { glyph: 'n√x', tex: '\\sqrt[]{}', name: 'nth root' },
  { glyph: '‖x‖', tex: '\\left\\lVert \\right\\rVert', name: 'norm', requires: 'amsmath' },
  { glyph: 'ℝ', tex: '\\mathbb{R}', name: 'real numbers blackboard bold', requires: 'amsfonts' },
  { glyph: 'ℕ', tex: '\\mathbb{N}', name: 'natural numbers blackboard bold', requires: 'amsfonts' },
  { glyph: '…', tex: '\\begin{align}\n  \n\\end{align}', name: 'aligned equations', requires: 'amsmath', display: true },
  { glyph: '▦', tex: '\\begin{pmatrix}\n   &  \\\\ \n   &  \n\\end{pmatrix}', name: 'matrix', requires: 'amsmath' },
  { glyph: '{', tex: '\\begin{cases}\n   & \\\\\n   & \n\\end{cases}', name: 'piecewise cases', requires: 'amsmath' }
];
const symbols = Object.entries(groups).flatMap(([group, entries]) => entries.split(' ').map(item => {
  const [glyph, cmd] = item.split(':');
  return { glyph, tex: '\\' + cmd, group, name: cmd, requires: cmd === 'Box' ? 'latexsym' : undefined };
})).concat(extra.map(entry => ({ ...entry, group: 'Structures' })));

const snippetOptions = [
  ['fraction', '\\frac{#{numerator}}{#{denominator}}'],
  ['square root', '\\sqrt{#{expression}}'],
  ['equation', '\\begin{equation}\n\t#{expression}\n\\end{equation}'],
  ['align', '\\begin{align}\n\t#{expression}\n\\end{align}'],
  ['matrix', '\\begin{pmatrix}\n\t#{element} & #{element} \\\\\n\t#{element} & #{element}\n\\end{pmatrix}'],
  ['cases', '\\begin{cases}\n\t#{value} & #{condition} \\\\\n\t#{value} & #{condition}\n\\end{cases}'],
  ['figure', '\\begin{figure}\n\t\\centering\n\t\\includegraphics[width=\\linewidth]{#{path}}\n\t\\caption{#{caption}}\n\t\\label{fig:#{key}}\n\\end{figure}'],
  ['section', '\\section{#{title}}']
].map(([label, code]) => snippetCompletion(code, { label: '\\' + label, type: 'keyword', detail: 'snippet', boost: 12 }));

export function completeCommand(context) {
  const query = context.matchBefore(/\\[a-zA-Z]*/);
  if (!query && !context.explicit) return null;
  return {
    from: query?.from ?? context.pos,
    options: [...snippetOptions, ...symbols.filter(item => /^\\[a-z]+$/i.test(item.tex)).map(item => ({
      label: item.tex, detail: item.glyph, type: 'keyword', boost: 8
    }))],
    validFor: /^\\?[a-zA-Z]*$/
  };
}

export function showSymbols(insert) {
  const query = node('input', { type: 'search', placeholder: 'Search symbols, names, or LaTeX commands',
    'aria-label': 'Search symbols', autofocus: true });
  const categories = node('div', { class: 'symbol-categories', 'aria-label': 'Symbol categories' });
  const grid = node('div', { class: 'symbol-grid' });
  const dialog = modal('LaTeX symbols and commands', node('div', { class: 'stack symbol-picker' }, query, categories, grid), true);
  let group = 'All';
  const buttons = new Map();
  const render = () => {
    const terms = query.value.toLowerCase().trim().split(/\s+/);
    for (const [name, element] of buttons) element.setAttribute('aria-pressed', String(group === name));
    const hits = symbols.filter(symbol => (group === 'All' || symbol.group === group) &&
      terms.every(term => [symbol.tex, symbol.name, symbol.glyph, symbol.group].join(' ').toLowerCase().includes(term)));
    grid.replaceChildren(...hits.map(item => button(node('span', { class: 'symbol-tile-content' },
      node('span', { class: 'symbol-glyph', 'aria-hidden': 'true' }, item.glyph),
      node('code', {}, item.tex.split('\n')[0])), () => { dialog.close(); insert(item); }, 'symbol-tile', {
      title: item.name + (item.requires ? ' · requires ' + item.requires : ''), 'aria-label': item.name + ' ' + item.tex
    })));
    if (!hits.length) grid.append(node('p', { class: 'subtle' }, 'No symbols match your search.'));
  };
  for (const name of ['All', ...Object.keys(groups), 'Structures']) {
    const tab = button(name, () => { group = name; render(); }, 'symbol-category');
    buttons.set(name, tab);
    categories.append(tab);
  }
  query.addEventListener('input', render);
  query.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); grid.querySelector('button')?.click(); }
  });
  render();
}
