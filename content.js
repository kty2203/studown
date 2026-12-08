(() => {
  if (window.__scribdNativePrinterInstalled) return;
  window.__scribdNativePrinterInstalled = true;

  const ROOT_SELECTOR = '.outer_page_container';
  const PAGE_SELECTOR = '.outer_page[id^="outer_page_"]';
  const STATE_KEY = '__scribdNativePrinterStateV1';
  const PRINT_STYLE_ID = 'scribd-native-printer-style';
  const PAGE_PAD = 4;

  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const pagesIn = root => Array.from(root.querySelectorAll(PAGE_SELECTOR))
    .map(el => ({ el, index: Number((el.id.match(/^outer_page_(\d+)$/) || [])[1]) }))
    .filter(item => Number.isFinite(item.index))
    .sort((a, b) => a.index - b.index);

  function findViewer() {
    const roots = Array.from(document.querySelectorAll(ROOT_SELECTOR));
    return roots.map(root => ({ root, pages: pagesIn(root) }))
      .filter(item => item.pages.length)
      .sort((a, b) => b.pages.length - a.pages.length)[0] || null;
  }

  function pageSize(page) {
    const parse = value => {
      const n = Number.parseFloat(value || '');
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const computed = getComputedStyle(page);
    let width = parse(computed.width) || page.offsetWidth || parse(page.style.width);
    let height = parse(computed.height) || page.offsetHeight || parse(page.style.height);
    if (!width || !height) {
      const inner = page.querySelector('.newpage');
      if (inner) {
        const scaleMatch = (inner.style.transform || '').match(/scale\(([^)]+)\)/);
        const scale = scaleMatch ? parse(scaleMatch[1]) : 1;
        width ||= parse(inner.style.width) * scale;
        height ||= parse(inner.style.height) * scale;
      }
    }
    return { width: Math.round(width * 100) / 100, height: Math.round(height * 100) / 100 };
  }

  function addClass(state, element, className) {
    if (!element || element.classList.contains(className)) return;
    if (!element.hasAttribute('class')) state.classless.add(element);
    if (!state.addedClasses.has(element)) state.addedClasses.set(element, new Set());
    state.addedClasses.get(element).add(className);
    element.classList.add(className);
  }

  function setAttr(state, element, name, value) {
    if (!state.attrSnapshots.has(element)) state.attrSnapshots.set(element, new Map());
    const attrs = state.attrSnapshots.get(element);
    if (!attrs.has(name)) attrs.set(name, { original: element.getAttribute(name), value });
    element.setAttribute(name, value);
  }

  function normalizeContainer(state, element) {
    setStyle(state, element, 'zoom', '1');
    for (const property of ['break-before', 'break-after']) {
      setStyle(state, element, property, 'auto');
    }
  }

  function setStyle(state, element, property, value) {
    const { style } = element;
    const original = style.getPropertyValue(property);
    const priority = style.getPropertyPriority(property);
    if (original === value && priority === 'important') return;
    if (!state.styleSnapshots.has(element)) {
      state.styleSnapshots.set(element, new Map());
      if (!element.hasAttribute('style')) state.styleless.add(element);
    }
    style.setProperty(property, value, 'important');
    const props = state.styleSnapshots.get(element);
    const applied = style.getPropertyValue(property);
    if (!props.has(property)) props.set(property, { original, priority, applied });
    else props.get(property).applied = applied;
  }

  function findScroller(root) {
    for (let el = root.parentElement; el && el !== document.documentElement && el !== document.body; el = el.parentElement) {
      const { overflowY } = getComputedStyle(el);
      if ((overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 1) return el;
    }
    return null;
  }

  function scrollToPage(page, scroller, block = 'start') {
    const beforeY = scroller ? scroller.scrollTop : window.scrollY;
    page.scrollIntoView({ block, behavior: 'instant' });
    const afterY = scroller ? scroller.scrollTop : window.scrollY;
    if (afterY === beforeY) {
      const delta = afterY > 0 ? -1 : 1;
      if (scroller) { scroller.scrollTop = afterY + delta; scroller.scrollTop = afterY; }
      else { window.scrollBy(0, delta); window.scrollBy(0, -delta); }
    }
    scroller?.dispatchEvent(new Event('scroll'));
    window.dispatchEvent(new Event('scroll'));
  }

  function promoteImages(state, root) {
    for (const img of root.querySelectorAll('.image_layer img, img.absimg')) {
      if (img.loading === 'lazy') setAttr(state, img, 'loading', 'eager');
      const lazySrc = img.getAttribute('orig') || img.dataset.src || img.getAttribute('data-lazy-src');
      const currentSrc = img.getAttribute('src');
      if (lazySrc && currentSrc !== lazySrc && (!currentSrc || currentSrc.startsWith('data:'))) {
        setAttr(state, img, 'src', lazySrc);
      }
    }
  }

  function canvasHasContent(canvas) {
    if (!canvas.width || !canvas.height) return false;
    const size = 64;
    const context = new OffscreenCanvas(size, size).getContext('2d');
    if (!context) return false;
    try {
      context.drawImage(canvas, 0, 0, size, size);
      const { data } = context.getImageData(0, 0, size, size);
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] && (data[i] < 255 || data[i + 1] < 255 || data[i + 2] < 255)) return true;
      }
    } catch (error) {
      if (error.name === 'SecurityError') return true;
      throw error;
    }
    return false;
  }

  function pageLoaded(page) {
    const text = page.querySelector('.text_layer')?.textContent?.trim();
    const images = Array.from(page.querySelectorAll('.image_layer img, img.absimg'));
    if (!images.every(img => img.complete && img.naturalWidth > 0)) return false;
    return Boolean(text || images.length) ||
      Array.from(page.querySelectorAll('.image_layer canvas')).some(canvasHasContent);
  }

  async function waitForPage(page, state, signal, scroller) {
    const start = Date.now();
    const deadline = start + 4500;
    const nudges = [[500, 'center'], [1300, 'end'], [2400, 'start'], [3500, 'center']];
    let nextNudge = 0;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      promoteImages(state, page);
      if (pageLoaded(page)) return true;
      const elapsed = Date.now() - start;
      if (nextNudge < nudges.length && elapsed >= nudges[nextNudge][0]) {
        scrollToPage(page, scroller, nudges[nextNudge++][1]);
      }
      await pause(100);
    }
    return false;
  }

  async function hydrate(viewer, state, speedFactor = 1) {
    const { signal } = state.controller;
    const scroller = findScroller(viewer.root);
    const { scrollX, scrollY } = window;
    state.scroll = {
      x: scrollX,
      y: scrollY,
      el: scroller,
      elX: scroller?.scrollLeft ?? 0,
      elY: scroller?.scrollTop ?? 0
    };
    const hydrationStyle = document.createElement('style');
    hydrationStyle.textContent = '.snp-hydrate-page{display:block!important;visibility:visible!important;opacity:1!important}';
    document.head.appendChild(hydrationStyle);
    state.hydrationStyle = hydrationStyle;
    for (const { el: page, index } of viewer.pages) {
      signal.throwIfAborted();
      addClass(state, page, 'snp-hydrate-page');
      scrollToPage(page, scroller, 'start');
      const loaded = await waitForPage(page, state, signal, scroller);
      signal.throwIfAborted();
      if (!loaded) throw new Error(`Scribd page ${index} did not load. Try printing again.`);
      state.loadedPages++;
      await pause(Math.round(80 * speedFactor));
    }
    signal.throwIfAborted();
    promoteImages(state, viewer.root);
    await Promise.race([document.fonts?.ready || Promise.resolve(), pause(2500)]);
    signal.throwIfAborted();
    await pause(250);
    signal.throwIfAborted();
    const currentPages = pagesIn(viewer.root);
    if (!viewer.root.isConnected || currentPages.length !== viewer.pages.length ||
        currentPages.some(({ el, index }, i) => el !== viewer.pages[i].el || index !== viewer.pages[i].index)) {
      throw new Error('Scribd pages changed while loading. Try printing again.');
    }
    const missing = viewer.pages.find(({ el }) => !pageLoaded(el));
    if (missing) throw new Error(`Scribd page ${missing.index} did not load. Try printing again.`);
    window.scrollTo(scrollX, scrollY);
    if (scroller?.isConnected) scroller.scrollTo(state.scroll.elX, state.scroll.elY);
    hydrationStyle.remove();
  }

  function isolateContainer(state, root) {
    const moved = root.closest('.document_container') || root;
    state.moved = { node: moved, parent: moved.parentNode, next: moved.nextSibling };
    addClass(state, moved, 'snp-printwrap');
    normalizeContainer(state, moved);
    if (moved !== root) {
      for (const child of moved.children) {
        if (!child.contains(root)) {
          addClass(state, child, 'snp-hide');
          setStyle(state, child, 'display', 'none');
        }
      }
    }
    document.body.appendChild(moved);

    const hideBodyChild = el => {
      if (el === moved || el.nodeType !== 1) return;
      setStyle(state, el, 'display', 'none');
      state.bodyObserver.observe(el, { attributes: true, attributeFilter: ['style'] });
    };
    state.bodyObserver = new MutationObserver(mutations => {
      for (const m of mutations) {
        if (m.type === 'childList') m.addedNodes.forEach(hideBodyChild);
        else hideBodyChild(m.target);
      }
    });
    state.bodyObserver.observe(document.body, { childList: true });
    Array.from(document.body.children).forEach(hideBodyChild);
  }

  function cleanRoot(state, root, pages) {
    addClass(state, root, 'snp-root');
    normalizeContainer(state, root);

    const wrappers = new Set();
    for (const { el } of pages) {
      for (let n = el.parentElement; n && n !== root; n = n.parentElement) wrappers.add(n);
    }
    for (const wrapper of wrappers) {
      addClass(state, wrapper, 'snp-wrap');
      normalizeContainer(state, wrapper);
    }
    for (const el of root.querySelectorAll('*')) {
      if (wrappers.has(el) || el.closest(PAGE_SELECTOR)) continue;
      if (el.parentElement?.classList.contains('snp-hide')) continue;
      addClass(state, el, 'snp-hide');
      setStyle(state, el, 'display', 'none');
    }
  }

  function preparePages(state, pages) {
    for (const [position, { el: page, index }] of pages.entries()) {
      const size = pageSize(page);
      if (!size.width || !size.height) throw new Error(`Could not measure page ${index}.`);
      const width = Math.floor(size.width);
      const height = Math.floor(size.height);
      const isLast = position === pages.length - 1;

      addClass(state, page, 'snp-page');
      if (isLast) addClass(state, page, 'snp-last-page');
      const set = (property, value) => setStyle(state, page, property, value);
      set('width', `${width}px`);
      set('height', `${height}px`);
      set('min-width', '0px');
      set('min-height', '0px');
      set('max-width', 'none');
      set('max-height', 'none');
      set('zoom', 'var(--snp-zoom, 1)');
      set('transform', 'none');
      set('overflow-x', 'hidden');
      set('overflow-y', 'hidden');
      set('break-before', 'auto');
      set('break-inside', 'avoid');
      set('break-after', isLast ? 'auto' : 'page');
      state.pageSizes.set(index, { width, height });
    }
  }

  function injectPrintStyle(state, pages) {
    const sizes = new Map();
    for (const { index } of pages) {
      const { width, height } = state.pageSizes.get(index);
      const key = `${width}x${height}`;
      if (!sizes.has(key)) sizes.set(key, { width, height, name: `snp_size_${key.replace(/[^a-zA-Z0-9_-]/g, '_')}` });
    }
    const list = Array.from(sizes.values());
    const [first] = list;
    const fitToSheet = (width, height) =>
      `min(1,tan(atan2(100vh,${height + 2}px)),tan(atan2(100vw,${width + 2}px)))`;
    let atPages = `@page{size:${first.width + PAGE_PAD}px ${first.height + PAGE_PAD}px;margin:0}`;
    let pageRules;
    if (list.length > 1) {
      const fitActive = `min(1,tan(atan2(max(0px,100vw - ${first.width + PAGE_PAD + 2}px,${first.width + PAGE_PAD - 2}px - 100vw,100vh - ${first.height + PAGE_PAD + 2}px,${first.height + PAGE_PAD - 2}px - 100vh),1px)))`;
      for (const { el: page, index } of pages) {
        const { width, height } = state.pageSizes.get(index);
        setAttr(state, page, 'data-snp-page-type', sizes.get(`${width}x${height}`).name);
      }
      atPages += '\n' + list.map(({ name, width, height }) =>
        `@page ${name}{size:${width + PAGE_PAD}px ${height + PAGE_PAD}px;margin:0}`
      ).join('\n');
      pageRules =
        `:root{--snp-fit:${fitActive}}\n` +
        list.map(({ name, width, height }) =>
          `.snp-page[data-snp-page-type="${name}"]{page:${name}!important;width:${width}px!important;height:${height}px!important;--snp-zoom:max(calc(1 - var(--snp-fit)),${fitToSheet(width, height)})}`
        ).join('\n');
    } else {
      pageRules = `.snp-page{--snp-zoom:${fitToSheet(first.width, first.height)}}`;
    }

    const style = document.createElement('style');
    style.id = PRINT_STYLE_ID;
    style.textContent = `
      ${atPages}
      @media print {
        ${pageRules}
        html, body { margin:0!important; padding:0!important; width:auto!important; height:auto!important; min-height:0!important; overflow:visible!important; background:#fff!important; }
        html, body, .snp-printwrap, .snp-wrap, .snp-root { break-before:auto!important; page-break-before:auto!important; break-after:auto!important; page-break-after:auto!important; }
        html::before, html::after, body::before, body::after,
        .snp-printwrap::before, .snp-printwrap::after, .snp-wrap::before, .snp-wrap::after,
        .snp-root::before, .snp-root::after, .snp-page::before, .snp-page::after { display:none!important; content:none!important; }
        html > body > :not(.snp-printwrap) { display:none!important; }
        .snp-printwrap, .snp-root, .snp-wrap { display:block!important; visibility:visible!important; position:static!important; inset:auto!important; width:auto!important; height:auto!important; min-width:0!important; min-height:0!important; max-width:none!important; max-height:none!important; margin:0!important; padding:0!important; border:0!important; overflow:visible!important; transform:none!important; filter:none!important; }
        .snp-root * { visibility:visible!important; }
        body .snp-root .snp-page { display:block!important; position:relative!important; box-sizing:border-box!important; margin:0!important; padding:0!important; border:0!important; overflow:hidden!important; transform:none!important; opacity:1!important; visibility:visible!important; break-before:auto!important; page-break-before:auto!important; break-inside:avoid-page!important; page-break-inside:avoid!important; break-after:page!important; page-break-after:always!important; }
        body .snp-root .snp-last-page { break-after:auto!important; page-break-after:auto!important; }
        .snp-hide, .snp-page :is(.b_tl,.b_tr,.b_br,.b_bl,.b_t,.b_r,.b_b,.b_l,.highlighter_canvas) { display:none!important; }
      }
    `;
    document.head.appendChild(style);
    state.style = style;
  }

  function guardClasses(state) {
    state.observer = new MutationObserver(mutations => {
      for (const { target } of mutations) {
        for (const name of state.addedClasses.get(target) || []) {
          if (!target.classList.contains(name)) target.classList.add(name);
        }
      }
    });
    for (const element of state.addedClasses.keys()) {
      state.observer.observe(element, { attributes: true, attributeFilter: ['class'] });
    }
  }

  function installPrintMode(viewer, state) {
    const { root, pages } = viewer;
    setStyle(state, document.documentElement, 'zoom', '1');
    setStyle(state, document.body, 'zoom', '1');
    isolateContainer(state, root);
    cleanRoot(state, root, pages);
    preparePages(state, pages);
    injectPrintStyle(state, pages);
    guardClasses(state);
  }

  function restore({ keepScroll = false } = {}) {
    const state = window[STATE_KEY];
    if (!state) return { restored: false };
    const scroll = keepScroll
      ? { x: window.scrollX, y: window.scrollY, el: state.scroll?.el, elX: state.scroll?.el?.scrollLeft ?? 0, elY: state.scroll?.el?.scrollTop ?? 0 }
      : state.scroll;
    state.controller.abort();
    state.observer?.disconnect();
    state.bodyObserver?.disconnect();
    state.style?.remove();
    state.hydrationStyle?.remove();
    if (state.moved) {
      const { node, parent, next } = state.moved;
      if (parent?.isConnected) {
        if (next && next.parentNode === parent) parent.insertBefore(node, next);
        else parent.appendChild(node);
      }
    }
    for (const [element, names] of state.addedClasses) {
      element.classList.remove(...names);
      if (state.classless.has(element) && !element.classList.length) element.removeAttribute('class');
    }
    for (const [element, properties] of state.styleSnapshots) {
      for (const [property, { original, priority, applied }] of properties) {
        if (element.style.getPropertyValue(property) !== applied || element.style.getPropertyPriority(property) !== 'important') continue;
        element.style.setProperty(property, original, priority);
      }
      if (state.styleless.has(element) && !element.style.length) element.removeAttribute('style');
    }
    for (const [element, attrs] of state.attrSnapshots) {
      for (const [name, { original, value }] of attrs) {
        if (element.getAttribute(name) !== value) continue;
        if (original === null) element.removeAttribute(name);
        else element.setAttribute(name, original);
      }
    }
    if (scroll) {
      window.scrollTo({ left: scroll.x, top: scroll.y, behavior: keepScroll ? 'instant' : 'auto' });
      if (scroll.el?.isConnected) scroll.el.scrollTo({ left: scroll.elX, top: scroll.elY, behavior: 'instant' });
    }
    delete window[STATE_KEY];
    return { restored: true };
  }

  async function start(options = {}) {
    const viewer = findViewer();
    if (!viewer) return { ok: false, error: 'Could not find the Scribd document viewer.' };
    const existing = window[STATE_KEY];
    if (existing) return { ok: false, error: 'A print job is already running.' };

    const state = {
      phase: 'preparing',
      controller: new AbortController(),
      pageCount: viewer.pages.length,
      loadedPages: 0,
      classless: new Set(),
      addedClasses: new Map(),
      attrSnapshots: new Map(),
      styleSnapshots: new Map(),
      styleless: new Set(),
      pageSizes: new Map(),
      observer: null,
      bodyObserver: null,
      moved: null,
      scroll: null,
      style: null,
      hydrationStyle: null
    };
    window[STATE_KEY] = state;
    try {
      const speedFactor = Number.isFinite(options.speedFactor) ? options.speedFactor : 1;
      await hydrate(viewer, state, Math.min(2.5, Math.max(0.35, speedFactor)));
      state.controller.signal.throwIfAborted();
      installPrintMode(viewer, state);
      state.phase = 'printing';
      window.print();
      return { ok: true, pageCount: state.pageCount };
    } catch (error) {
      if (window[STATE_KEY] === state) restore();
      return { ok: false, error: error.message || String(error) };
    }
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'SNP_PING') {
      const state = window[STATE_KEY];
      sendResponse({ pageCount: state?.pageCount ?? findViewer()?.pages.length ?? 0,
        loadedPages: state?.loadedPages, phase: state?.phase });
      return;
    }
    if (message?.type === 'SNP_START') {
      start(message.options || {}).then(sendResponse).catch(error => sendResponse({ ok: false, error: error.message }));
      return true;
    }
    if (message?.type === 'SNP_RESTORE') {
      sendResponse(restore({ keepScroll: true }));
    }
  });

  window.addEventListener('afterprint', () => {
    if (window[STATE_KEY]?.phase === 'printing') restore();
  });
})();
