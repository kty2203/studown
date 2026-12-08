import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const popupSrc = fs.readFileSync(new URL('./popup.js', import.meta.url), 'utf8');
const backgroundSrc = fs.readFileSync(new URL('./background.js', import.meta.url), 'utf8');
const contentSrc = fs.readFileSync(new URL('./content.js', import.meta.url), 'utf8');
const nativePrintSrc = fs.readFileSync(new URL('./native-print.js', import.meta.url), 'utf8');
const jspdfSrc = fs.readFileSync(new URL('./jspdf.umd.min.js', import.meta.url), 'utf8');

function extractDriveRunner() {
  const startIdx = popupSrc.indexOf('async function runDrivePdfDownloader(');
  const endIdx = popupSrc.indexOf('\nasync function runDriveDownload(');
  assert(startIdx !== -1 && endIdx > startIdx, 'Could not locate runDrivePdfDownloader in popup.js');
  return popupSrc.slice(startIdx, endIdx);
}

function createDriveRunner(env) {
  const ctx = vm.createContext({
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    Array,
    Math,
    Error,
    XPathResult: { FIRST_ORDERED_NODE_TYPE: 9 },
    alert: (msg) => env.alerts.push(msg),
    window: env.window,
    document: env.document,
    ...env.extra
  });
  env.window.window = env.window;
  env.window.document = env.document;
  if (!env.window.getComputedStyle && env.getComputedStyle) {
    env.window.getComputedStyle = env.getComputedStyle;
  }
  vm.runInContext(`${extractDriveRunner()}\nthis.__runner = runDrivePdfDownloader;`, ctx);
  return ctx.__runner;
}

function makeImg({ complete = true, naturalWidth = 800, naturalHeight = 1200, width = 800, height = 1200, throwToDataUrl = false } = {}) {
  const listeners = { load: new Set(), error: new Set() };
  return {
    complete,
    naturalWidth,
    naturalHeight,
    width,
    height,
    _throwToDataUrl: throwToDataUrl,
    addEventListener(type, fn) { listeners[type]?.add(fn); },
    removeEventListener(type, fn) { listeners[type]?.delete(fn); },
    trigger(type) {
      for (const fn of [...(listeners[type] || [])]) {
        listeners[type].delete(fn);
        fn();
      }
    }
  };
}

function makeCanvasDoc(baseDoc = {}) {
  return {
    title: '',
    documentElement: { scrollHeight: 1000, scrollTop: 0 },
    createElement(tag) {
      assert.equal(tag, 'canvas');
      return {
        width: 0,
        height: 0,
        _img: null,
        getContext(type) {
          assert.equal(type, '2d');
          return {
            fillStyle: '',
            fillRect() {},
            drawImage: (img) => { this._img = img; }
          };
        },
        toDataURL(mime, quality) {
          assert.equal(mime, 'image/jpeg');
          assert.equal(quality, 0.95);
          if (this._img?._throwToDataUrl) throw new Error('Tainted canvas');
          return `data:image/jpeg;base64,MOCK_${this._img.naturalWidth}x${this._img.naturalHeight}`;
        }
      };
    },
    evaluate() { return { singleNodeValue: null }; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    ...baseDoc
  };
}

function makeStyle(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, { value: v, priority: '' }]));
  return {
    get length() { return map.size; },
    get width() { return map.get('width')?.value || ''; },
    get height() { return map.get('height')?.value || ''; },
    get transform() { return map.get('transform')?.value || ''; },
    getPropertyValue(prop) { return map.get(prop)?.value || ''; },
    getPropertyPriority(prop) { return map.get(prop)?.priority || ''; },
    setProperty(prop, value, priority = '') {
      if (value === '' || value == null) map.delete(prop);
      else map.set(prop, { value: String(value), priority: priority || '' });
    },
    removeProperty(prop) { map.delete(prop); }
  };
}

function makeClassList(el, initial = []) {
  const set = new Set(initial);
  return {
    contains: (c) => set.has(c),
    add: (...cs) => { cs.forEach(c => set.add(c)); el._attrs.set('class', [...set].join(' ')); },
    remove: (...cs) => {
      cs.forEach(c => set.delete(c));
      if (set.size) el._attrs.set('class', [...set].join(' '));
      else el._attrs.delete('class');
    },
    get length() { return set.size; }
  };
}

function makeEl(tag, { id = '', classes = [], attrs = {}, style = {}, textContent = '' } = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    id,
    children: [],
    parentElement: null,
    parentNode: null,
    nextSibling: null,
    isConnected: true,
    offsetWidth: 0,
    offsetHeight: 0,
    scrollWidth: 0,
    scrollHeight: 0,
    clientHeight: 0,
    scrollTop: 0,
    scrollLeft: 0,
    textContent,
    _attrs: new Map(Object.entries(attrs)),
    style: makeStyle(style),
    getAttribute(name) { return this._attrs.has(name) ? this._attrs.get(name) : null; },
    setAttribute(name, val) { this._attrs.set(name, String(val)); },
    removeAttribute(name) { this._attrs.delete(name); },
    hasAttribute(name) { return this._attrs.has(name); },
    appendChild(child) {
      if (child.parentNode && child.parentNode !== this) {
        const idx = child.parentNode.children.indexOf(child);
        if (idx >= 0) child.parentNode.children.splice(idx, 1);
      }
      child.parentNode = this;
      child.parentElement = this;
      if (this.children.length) this.children.at(-1).nextSibling = child;
      child.nextSibling = null;
      this.children.push(child);
      return child;
    },
    insertBefore(node, next) {
      const curIdx = this.children.indexOf(node);
      if (curIdx >= 0) this.children.splice(curIdx, 1);
      const targetIdx = next ? this.children.indexOf(next) : -1;
      if (targetIdx >= 0) this.children.splice(targetIdx, 0, node);
      else this.children.push(node);
      node.parentNode = this;
      node.parentElement = this;
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
      this.parentElement = null;
    },
    scrollIntoView() {},
    scrollTo() {},
    dispatchEvent() {},
    contains(target) {
      for (let cur = target; cur; cur = cur.parentNode) {
        if (cur === this) return true;
      }
      return false;
    },
    closest(sel) {
      let cur = this;
      while (cur) {
        if (matches(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const out = [];
      const visit = (node) => {
        for (const ch of node.children) {
          if (matches(ch, sel)) out.push(ch);
          visit(ch);
        }
      };
      visit(this);
      return out;
    },
    getBoundingClientRect() {
      return { left: 0, right: this.offsetWidth || 600, width: this.offsetWidth || 600, height: this.offsetHeight || 800 };
    }
  };
  el.classList = makeClassList(el, classes);
  if (classes.length) el._attrs.set('class', classes.join(' '));
  return el;
}

function matches(el, selector) {
  return selector.split(',').some(part => {
    const s = part.trim();
    if (!s) return false;
    if (s === '*') return true;
    if (s === '.outer_page_container') return el.classList.contains('outer_page_container');
    if (s === '.outer_page[id^="outer_page_"]') return el.classList.contains('outer_page') && el.id.startsWith('outer_page_');
    if (s === '.document_container') return el.classList.contains('document_container');
    if (s === '.text_layer') return el.classList.contains('text_layer');
    if (s === '.page-content') return el.classList.contains('page-content');
    if (s === '[data-page-index]') return el.hasAttribute('data-page-index');
    if (s.startsWith('.')) return el.classList.contains(s.slice(1));
    return el.tagName.toLowerCase() === s.toLowerCase();
  });
}

test('jsPDF UMD exposes window.jspdf.jsPDF and creates multi-page A4 document', () => {
  const g = { window: null, self: null, atob, btoa, navigator: { userAgent: 'node' }, document: {}, location: { origin: 'https://drive.google.com' } };
  g.window = g;
  g.self = g;
  vm.runInNewContext(jspdfSrc, g);
  assert.equal(typeof g.jspdf?.jsPDF, 'function');
  const doc = new g.jspdf.jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' });
  doc.addPage('a4', 'landscape');
  assert.equal(doc.getNumberOfPages(), 2);
});

test('Drive runner: re-entrancy lock, stalled image timeout, broken page 0, and A4 orientation geometry', async () => {
  const alerts = [];
  const p0Broken = makeImg({ complete: true, naturalWidth: 0, naturalHeight: 0 });
  const p1Stalled = makeImg({ complete: false, naturalWidth: 0, naturalHeight: 0 });
  const p2Landscape = makeImg({ complete: true, naturalWidth: 1600, naturalHeight: 800 });
  const p3Tainted = makeImg({ complete: true, naturalWidth: 500, naturalHeight: 500, throwToDataUrl: true });
  const p4Portrait = makeImg({ complete: true, naturalWidth: 600, naturalHeight: 1200 });
  let images = [p0Broken, p1Stalled, p2Landscape, p3Tainted, p4Portrait];

  const pdfOps = [];
  class FakeJsPDF {
    constructor(opts) { pdfOps.push({ op: 'init', opts }); }
    addPage(fmt, orient) { pdfOps.push({ op: 'addPage', fmt, orient }); }
    addImage(src, fmt, x, y, w, h, _alias, comp) { pdfOps.push({ op: 'addImage', src, fmt, x, y, w, h, comp }); }
    save(name) { pdfOps.push({ op: 'save', name }); }
  }

  const scrollEl = { scrollHeight: 900, scrollTop: 300, clientHeight: 400, _style: { overflowY: 'auto' }, parentElement: null };
  const viewerEl = { parentElement: scrollEl, _style: { overflow: 'visible' } };

  const win = {
    innerHeight: 400,
    jspdf: { jsPDF: FakeJsPDF },
    getComputedStyle: (el) => el._style,
    scrollTo() { throw new Error('Should not scroll window when container matches'); }
  };
  const doc = makeCanvasDoc({
    title: 'Report:Q1*.PDF - Google Drive',
    querySelector(sel) { return sel === '.a-b-Xa-La-kg' ? viewerEl : null; },
    querySelectorAll(sel) { return sel === '.a-b-Xa-La-kg img' ? images : []; }
  });

  const run = createDriveRunner({ window: win, document: doc, alerts });

  // Busy guard
  win.__drivePdfRunning = true;
  const busyRes = await run(2);
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.reason, 'busy');

  // Run with scrollDelay=2 -> imgTimeout=120ms so stalled p1 times out instead of hanging forever
  win.__drivePdfRunning = false;
  const partial = await run(2);
  assert.equal(partial.ok, false);
  assert.match(partial.message, /pages 1, 2, 4\b/);
  assert.equal(pdfOps.some(op => op.op === 'save'), false);
  assert.equal(win.__drivePdfRunning, false);

  images = [p2Landscape, p4Portrait];
  pdfOps.length = 0;
  const res = await run(2);
  assert.equal(res.ok, true);
  assert.equal(res.pages, 2);
  assert.equal(res.title, 'Report_Q1_');
  assert.equal(win.__drivePdfRunning, false);

  assert.deepEqual(structuredClone(pdfOps[0]), { op: 'init', opts: { orientation: 'landscape', unit: 'pt', format: 'a4' } });
  assert.equal(Math.abs(pdfOps[1].w - 841.89) < 1e-6, true);
  assert.equal(Math.abs(pdfOps[1].h - 420.945) < 1e-6, true);
  assert.equal(pdfOps[1].comp, 'FAST');
  assert.deepEqual(structuredClone(pdfOps[2]), { op: 'addPage', fmt: 'a4', orient: 'portrait' });
  assert.equal(Math.abs(pdfOps[3].h - 841.89) < 1e-6, true);
  assert.equal(Math.abs(pdfOps[3].w - 420.945) < 1e-6, true);
  assert.equal(pdfOps[4].name, 'Report_Q1_.pdf');
});

test('Drive runner: cross-origin iframe skip, stalled scroll exit, and empty title fallback', async () => {
  const iframeScroll = { scrollHeight: 5000, clientHeight: 400, _style: { overflow: 'scroll' }, parentElement: null };
  Object.defineProperty(iframeScroll, 'scrollTop', { get() { return 0; }, set() {} });
  const iframeViewer = { parentElement: iframeScroll, _style: { overflow: 'visible' } };
  const iframeImg = makeImg({ complete: true, naturalWidth: 600, naturalHeight: 800 });

  let savedName = '';
  class FakeJsPDF {
    addImage() {}
    save(name) { savedName = name; }
  }

  const win = { innerHeight: 400, jspdf: { jsPDF: FakeJsPDF }, getComputedStyle: (el) => el._style };
  const doc = makeCanvasDoc({
    title: '  - Google Viewer ',
    querySelectorAll(sel) {
      if (sel === 'iframe') {
        return [
          { get contentDocument() { throw new Error('SecurityError'); } },
          {
            contentDocument: {
              defaultView: { getComputedStyle: (el) => el._style },
              querySelector: (s) => (s === '.a-b-Xa-La-kg' ? iframeViewer : null),
              querySelectorAll: (s) => (s.includes('img') ? [iframeImg] : []),
              evaluate: () => ({ singleNodeValue: null })
            }
          }
        ];
      }
      return [];
    }
  });

  const run = createDriveRunner({ window: win, document: doc, alerts: [] });
  const stalled = await run(2);
  assert.equal(stalled.reason, 'scroll-stalled');
  assert.equal(savedName, '');
  assert.equal(win.__drivePdfRunning, false);
  iframeScroll.scrollHeight = iframeScroll.clientHeight;
  const res = await run(2);
  assert.equal(res.ok, true);
  assert.equal(res.title, 'Tai_lieu_Drive_PDF');
  assert.equal(savedName, 'Tai_lieu_Drive_PDF.pdf');
  assert.equal(win.__drivePdfRunning, false);
});

test('background.js: clearCookiesOldLogic uses storeId or resolves Chrome Incognito store via tabId', async () => {
  let listener;
  const getAllCalls = [];
  const removedCalls = [];

  const ctx = vm.createContext({
    console,
    Promise,
    chrome: {
      cookies: {
        async getAllCookieStores() {
          return [
            { id: '0', tabIds: [1, 2] },
            { id: '1', tabIds: [99] }
          ];
        },
        async getAll(query) {
          getAllCalls.push(query);
          if (query.domain === 'studocu.com') {
            return [{ name: 'sid', domain: '.studocu.com', path: '/', secure: true, storeId: query.storeId || '0' }];
          }
          return [];
        },
        async remove(details) {
          removedCalls.push(details);
          return details;
        }
      },
      runtime: {
        onMessage: { addListener(fn) { listener = fn; } }
      }
    }
  });

  vm.runInContext(backgroundSrc, ctx);
  assert.equal(typeof listener, 'function');

  // Firefox explicit storeId
  await new Promise((resolve) => {
    listener({ type: 'CLEAR_COOKIES_OLD_LOGIC', storeId: 'firefox-container-1', tabId: 99 }, {}, resolve);
  });
  assert.equal(getAllCalls[0].storeId, 'firefox-container-1');
  assert.equal(removedCalls[0].storeId, 'firefox-container-1');

  // Chrome Incognito: storeId is undefined, resolves store '1' via tabId=99
  getAllCalls.length = 0;
  removedCalls.length = 0;
  const res = await new Promise((resolve) => {
    listener({ type: 'CLEAR_COOKIES_OLD_LOGIC', storeId: undefined, tabId: 99 }, {}, resolve);
  });
  assert.deepEqual(structuredClone(res), { ok: true, count: 1, failed: 0 });
  assert.equal(getAllCalls[0].storeId, '1');
  assert.equal(removedCalls[0].storeId, '1');

  getAllCalls.length = 0;
  removedCalls.length = 0;
  const unknown = await new Promise(resolve => {
    listener({ type: 'CLEAR_COOKIES_OLD_LOGIC', tabId: 404 }, {}, resolve);
  });
  assert.equal(unknown.ok, false);
  assert.equal(getAllCalls.length, 0);
  assert.equal(removedCalls.length, 0);
});

test('content.js: setStyle keeps original style across re-hide mutations and allows 0.35..2.5 speedFactor', async () => {
  const observers = [];
  const timeouts = [];
  let messageListener;

  const html = makeEl('html');
  const head = makeEl('head');
  const body = makeEl('body');
  html.appendChild(head);
  html.appendChild(body);

  const siblingBanner = makeEl('div', { id: 'banner', style: { display: 'flex' } });
  const root = makeEl('div', { classes: ['outer_page_container'] });
  const page = makeEl('div', { id: 'outer_page_1', classes: ['outer_page'] });
  page.offsetWidth = 600;
  page.offsetHeight = 800;
  page.appendChild(makeEl('div', { classes: ['text_layer'], textContent: 'hello' }));
  root.appendChild(page);
  body.appendChild(siblingBanner);
  body.appendChild(root);

  const ctx = vm.createContext({
    console,
    Promise,
    Set,
    Map,
    Array,
    Number,
    Math,
    Date,
    Error,
    AbortController,
    Event: class { constructor(t) { this.type = t; } },
    MutationObserver: class {
      constructor(cb) { this.cb = cb; observers.push(this); }
      observe() {}
      disconnect() {}
    },
    getComputedStyle: (el) => ({ width: el.offsetWidth ? `${el.offsetWidth}px` : '', height: el.offsetHeight ? `${el.offsetHeight}px` : '', overflowY: 'visible' }),
    setTimeout: (fn, ms) => { timeouts.push(ms); return setTimeout(fn, 0); },
    clearTimeout,
    document: {
      documentElement: html,
      head,
      body,
      fonts: { ready: Promise.resolve() },
      createElement: (tag) => makeEl(tag),
      querySelectorAll: (sel) => html.querySelectorAll(sel)
    },
    window: null,
    chrome: { runtime: { onMessage: { addListener(fn) { messageListener = fn; } } } }
  });
  ctx.window = ctx;
  ctx.scrollX = 0;
  ctx.scrollY = 0;
  ctx.scrollTo = () => {};
  ctx.scrollBy = () => {};
  ctx.dispatchEvent = () => {};
  ctx.addEventListener = () => {};
  ctx.print = () => {
    assert.notEqual(page.style.getPropertyValue('display'), 'none');
    assert.equal(page.classList.contains('snp-hide'), false);
    // Simulate Scribd mutating siblingBanner back to 'block', triggering bodyObserver -> hideBodyChild -> setStyle again
    siblingBanner.style.setProperty('display', 'block');
    for (const obs of observers) {
      obs.cb([{ type: 'attributes', target: siblingBanner }]);
    }
  };

  vm.runInContext(contentSrc, ctx);
  assert.equal(typeof messageListener, 'function');

  // Test speedFactor = 0.35 (80 * 0.35 = 28ms, not clamped to 32ms)
  const startRes = await new Promise((resolve) => {
    messageListener({ type: 'SNP_START', options: { speedFactor: 0.35 } }, {}, resolve);
  });
  assert.equal(startRes.ok, true, startRes.error);
  assert.equal(timeouts.includes(28), true, '0.35 speedFactor should produce 28ms pause');
  assert.equal(siblingBanner.style.getPropertyValue('display'), 'none');

  // Restore must return siblingBanner to its original 'flex', not 'block'
  const restoreRes = await new Promise((resolve) => {
    messageListener({ type: 'SNP_RESTORE' }, {}, resolve);
  });
  assert.equal(restoreRes.restored, true);
  assert.equal(siblingBanner.style.getPropertyValue('display'), 'flex');

  // Test speedFactor = 2.5 (80 * 2.5 = 200ms, not clamped to 160ms)
  timeouts.length = 0;
  const startSlow = await new Promise((resolve) => {
    messageListener({ type: 'SNP_START', options: { speedFactor: 2.5 } }, {}, resolve);
  });
  assert.equal(startSlow.ok, true);
  assert.equal(timeouts.includes(200), true, '2.5 speedFactor should produce 200ms pause');
});

test('native-print.js: collectPages deduplicates indexes and detects missing interior pages', async () => {
  let listener;
  const html = makeEl('html');
  const head = makeEl('head');
  const body = makeEl('body');
  html.appendChild(head);
  html.appendChild(body);

  // Page 0 duplicate (empty + text), Page 2 (missing Page 1)
  body.appendChild(makeEl('div', { classes: ['page-content'], attrs: { 'data-page-index': '0' }, textContent: '' }));
  body.appendChild(makeEl('div', { classes: ['page-content'], attrs: { 'data-page-index': '0' }, textContent: 'page 0 text' }));
  body.appendChild(makeEl('div', { classes: ['page-content'], attrs: { 'data-page-index': '2' }, textContent: 'page 2 text' }));

  const ctx = vm.createContext({
    console,
    Promise,
    Set,
    Map,
    Array,
    Number,
    Math,
    Error,
    AbortController,
    performance: (() => { let t = 0; return { now: () => (t += 200) }; })(),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    setTimeout: (fn) => setTimeout(fn, 0),
    clearTimeout,
    AbortSignal: { any: () => new AbortController().signal, timeout: () => new AbortController().signal },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    document: {
      documentElement: html,
      scrollingElement: html,
      head,
      body,
      createElement: (tag) => makeEl(tag),
      querySelectorAll: (sel) => html.querySelectorAll(sel)
    },
    chrome: { runtime: { onMessage: { addListener(fn) { listener = fn; } } } }
  });
  ctx.globalThis = ctx;
  ctx.window = ctx;
  ctx.scrollX = 0;
  ctx.scrollY = 0;
  ctx.innerHeight = 800;
  ctx.scrollTo = () => {};
  ctx.addEventListener = () => {};

  vm.runInContext(nativePrintSrc, ctx);
  const res = await new Promise((resolve) => {
    listener({ namespace: 'studocu-native-print', command: 'start', options: { scrollStep: 1 } }, {}, resolve);
  });
  assert.equal(res.phase, 'error');
  assert.equal(res.message, 'Missing 1 Studocu page(s) (page indexes: 1). Try printing again.');
});
