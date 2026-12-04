const paths = {
  mark: 'M12 2 22 12 12 22 2 12Z M12 2v20 M2 12h20 M7 7l10 10 M17 7 7 17',
  files: 'M3 7V5h7l2 3h9v12H3Z',
  folderOpen: 'M3 17V5h7l2 3h7v3 M3 20l3-9h16l-3 9Z',
  source: 'm8 7-5 5 5 5 M16 7l5 5-5 5 M14 4l-4 16',
  pdf: 'M5 3h9l5 5v13H5Z M14 3v6h5 M8 13h8 M8 17h6',
  assistant: 'M3 4h18v13H9l-6 4Z M7 9h10 M7 12h6',
  file: 'M6 3h8l4 4v14H6Z M14 3v5h4',
  settings: 'M3 7h8m4 0h6M3 17h3m4 0h11 M11 4v6h4V4Z M6 14v6h4v-6Z'
};

export function icon(name, size = 18) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size,
    fill: 'none', stroke: 'currentColor', 'stroke-width': 1.65, 'stroke-linecap': 'round',
    'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' })) svg.setAttribute(key, value);
  const path = document.createElementNS(namespace, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}
