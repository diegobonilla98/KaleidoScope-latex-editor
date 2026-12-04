import { getDocument, GlobalWorkerOptions, TextLayer } from 'pdfjs-dist';
import { node } from './client.js';

GlobalWorkerOptions.workerSrc = '/pdf-worker.mjs';

export class PdfPreview {
  constructor(shell, pageLabel, onPoint) {
    this.shell = shell;
    this.pageLabel = pageLabel;
    this.onPoint = onPoint;
    this.page = 1;
    this.zoom = 1;
    this.slots = [];
    this.visible = new Map();
    this.scroll = () => this.schedule();
    this.resize = new ResizeObserver(() => this.fit());
  }

  async load(bytes) {
    const pending = getDocument({ data: bytes.slice(), isEvalSupported: false, useSystemFonts: true });
    const previousPending = this.pending;
    this.pending = pending;
    previousPending?.destroy().catch(() => {});
    try {
      const pdf = await pending.promise;
      const first = await pdf.getPage(1);
      if (this.pending !== pending) return;
      const page = Math.min(this.page, pdf.numPages);
      this.reset();
      this.task = pending;
      this.pdf = pdf;
      const shape = first.getViewport({ scale: 1 });
      this.stack = node('div', { class: 'pdf-pages' });
      const slots = document.createDocumentFragment();
      this.slots = Array.from({ length: pdf.numPages }, (_, index) => {
        const element = node('div', { class: 'paper-page', role: 'group', 'aria-label': 'Page ' + (index + 1) });
        slots.append(element);
        return { element, ratio: shape.height / shape.width, scale: 0 };
      });
      this.stack.append(slots);
      this.shell.replaceChildren(this.stack);
      this.shell.addEventListener('scroll', this.scroll, { passive: true });
      this.resize.observe(this.shell);
      this.fit();
      this.jump(page);
      await this.refresh(page);
    } catch (error) {
      await pending.destroy().catch(() => {});
      if (this.pending === pending) throw error;
    } finally {
      if (this.pending === pending) this.pending = null;
    }
  }

  schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.refresh().catch(() => {});
    });
  }

  offset(slot) { return this.stack.offsetTop + slot.element.offsetTop; }

  pageAt(y) {
    let left = 0, right = this.slots.length - 1;
    while (left < right) {
      const middle = (left + right) >> 1;
      const slot = this.slots[middle];
      if (this.offset(slot) + slot.element.offsetHeight < y) left = middle + 1;
      else right = middle;
    }
    return left + 1;
  }

  size(slot) {
    slot.element.style.width = this.width + 'px';
    slot.element.style.height = Math.round(this.width * slot.ratio) + 'px';
  }

  fit() {
    if (!this.slots.length || !this.shell.clientWidth) return;
    const width = Math.min(2800, Math.round(Math.max(160, this.shell.clientWidth - 28) * this.zoom));
    if (width === this.width) return;
    const anchor = this.slots[this.page - 1] || this.slots[0];
    const relative = this.width ? (this.shell.scrollTop - this.offset(anchor)) / this.width : 0;
    this.width = width;
    this.stack.style.minWidth = width + 'px';
    for (const page of this.visible.keys()) this.evict(page);
    this.slots.forEach(slot => this.size(slot));
    this.shell.scrollTop = this.offset(anchor) + relative * width;
    this.schedule();
  }

  async refresh(focus) {
    if (!this.pdf || !this.width) return;
    const top = this.shell.scrollTop;
    const height = this.shell.clientHeight;
    const first = this.pageAt(top);
    const last = this.pageAt(top + height);
    this.page = focus ?? this.pageAt(top + height * .32);
    if (this.pageLabel) {
      if (this.pageLabel instanceof HTMLInputElement) {
        if (document.activeElement !== this.pageLabel) this.pageLabel.value = this.page;
        this.pageLabel.max = this.pdf.numPages;
        this.pageLabel.disabled = false;
        this.pageLabel.nextElementSibling.textContent = '/ ' + this.pdf.numPages;
      } else this.pageLabel.textContent = this.page + ' / ' + this.pdf.numPages;
    }
    const start = Math.max(1, Math.min(this.page, first) - 1);
    const end = Math.min(this.slots.length, Math.max(this.page, last) + 1);
    for (const page of this.visible.keys()) if (page < start || page > end) this.evict(page);
    const pending = this.render(this.page);
    for (let page = start; page <= end; page++) if (page !== this.page) this.render(page).catch(() => {});
    await pending;
  }

  render(number) {
    const previous = this.visible.get(number);
    if (previous) return previous.promise;
    const job = {};
    this.visible.set(number, job);
    job.promise = this.paintPage(number, job).catch(error => {
      if (this.visible.get(number) !== job) return;
      this.evict(number);
      this.slots[number - 1].element.textContent = 'Could not render this page.';
      throw error;
    });
    return job.promise;
  }

  async paintPage(number, job) {
    const page = await this.pdf.getPage(number);
    if (this.visible.get(number) !== job) return;
    const slot = this.slots[number - 1];
    const viewport = page.getViewport({ scale: this.width / page.getViewport({ scale: 1 }).width });
    const { element } = slot;
    const previousHeight = element.offsetHeight;
    const before = this.offset(slot) + previousHeight <= this.shell.scrollTop;
    slot.ratio = viewport.height / viewport.width;
    slot.scale = viewport.scale;
    this.size(slot);
    if (before) this.shell.scrollTop += element.offsetHeight - previousHeight;
    const density = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(4000000 / (viewport.width * viewport.height)));
    const canvas = node('canvas', { 'aria-label': 'PDF page ' + number });
    canvas.height = Math.ceil(viewport.height * density);
    canvas.width = Math.ceil(viewport.width * density);
    canvas.style.width = viewport.width + 'px';
    canvas.style.height = viewport.height + 'px';
    const text = node('div', { class: 'textLayer' });
    element.style.setProperty('--scale-factor', viewport.scale);
    element.style.setProperty('--total-scale-factor', viewport.scale);
    element.replaceChildren(canvas, text);
    const locate = event => {
      const bounds = element.getBoundingClientRect();
      this.onPoint({ page: number, x: (event.clientX - bounds.left) / slot.scale, y: (event.clientY - bounds.top) / slot.scale });
    };
    if (this.onPoint) {
      element.ondblclick = event => { if (!this.pickSource) locate(event); };
      element.onclick = event => { if (this.pickSource) locate(event); };
    }
    job.task = page.render({ canvas, viewport, transform: [density, 0, 0, density, 0, 0] });
    await job.task.promise;
    if (this.visible.get(number) !== job) return;
    job.layer = new TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport });
    job.layer.render().catch(() => {});
    if (this.marker?.page === number) this.mark(slot, this.marker);
  }

  evict(number) {
    const job = this.visible.get(number);
    this.visible.delete(number);
    job?.task?.cancel();
    job?.layer?.cancel();
    const slot = this.slots[number - 1];
    if (!slot) return;
    slot.element.ondblclick = null;
    slot.element.onclick = null;
    slot.element.replaceChildren();
    slot.scale = 0;
  }

  jump(number) {
    if (!this.pdf) return;
    this.page = Math.max(1, Math.min(Math.trunc(number) || 1, this.pdf.numPages));
    this.fit();
    this.shell.scrollTop = this.offset(this.slots[this.page - 1]);
    this.schedule();
  }

  turn(by) { this.jump(this.page + by); }

  scale(by) {
    this.zoom = Math.max(.45, Math.min(3, this.zoom + by));
    this.fit();
  }

  mark(slot, point) {
    slot.element.querySelector('.pdf-marker')?.remove();
    const dot = node('div', { class: 'pdf-marker' });
    dot.style.left = point.x * slot.scale + 'px';
    dot.style.top = point.y * slot.scale + 'px';
    slot.element.append(dot);
  }

  async target(point) {
    if (!this.slots[point.page - 1]) return;
    this.stack.querySelector('.pdf-marker')?.remove();
    this.marker = point;
    this.jump(point.page);
    await this.refresh(point.page);
    const slot = this.slots[point.page - 1];
    if (this.marker !== point || !slot?.scale) return;
    this.mark(slot, point);
    this.shell.scrollTop = this.offset(slot) + point.y * slot.scale - this.shell.clientHeight / 2;
  }

  reset() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.resize.disconnect();
    this.shell.removeEventListener('scroll', this.scroll);
    for (const page of this.visible.keys()) this.evict(page);
    this.slots = [];
    this.width = 0;
    this.marker = null;
    this.task?.destroy().catch(() => {});
    this.task = null;
    this.pdf = null;
  }

  close() {
    this.pending?.destroy().catch(() => {});
    this.pending = null;
    this.reset();
  }
}
