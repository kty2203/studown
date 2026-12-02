(() => {
  if (globalThis.StudocuNativePrint) return;

  const state = {
    phase: 'idle',
    message: 'Ready',
    pageCount: 0,
    textPageCount: 0
  };

  const frame = () =>
    new Promise(resolve =>
      requestAnimationFrame(() => resolve())
    );

  const sleep = ms =>
    new Promise(resolve => setTimeout(resolve, ms));

  let pageStyle = null;
  let pageEls = [];
  let touched = [];
  let savedScroll = null;
  let printController;
  let preparation;
  const originalPageStyles = new Map();
  const originalImageAttrs = new Map();

  const PAGE_PAD = 4;

  const hasText = p =>
    Boolean(p.textContent.trim());

  function restore(message = 'Original page restored.', { keepScroll = false } = {}) {
    const scroll = keepScroll ? { x: window.scrollX, y: window.scrollY } : savedScroll;
    savedScroll = null;
    printController?.abort();
    printController = undefined;
    document.body?.classList.remove('studocu-native-print');

    touched.forEach(el => {
      el.classList.remove('sn-anc', 'sn-hide');
    });

    pageEls.forEach(el => {
      el.classList.remove(
        'studocu-valid-page',
        'studocu-native-print-last'
      );
    });

    originalPageStyles.forEach((properties, page) => {
      for (const [property, value, priority] of properties) {
        if (value) page.style.setProperty(property, value, priority);
        else page.style.removeProperty(property);
      }
    });
    originalPageStyles.clear();

    originalImageAttrs.forEach((attrs, element) => {
      for (const [name, value] of attrs) {
        if (value === null) element.removeAttribute(name);
        else element.setAttribute(name, value);
      }
    });
    originalImageAttrs.clear();

    pageStyle?.remove();

    pageStyle = null;
    touched = [];
    pageEls = [];

    if (keepScroll) {
      window.scrollTo({ left: scroll.x, top: scroll.y, behavior: 'instant' });
    } else if (scroll) {
      requestAnimationFrame(() => {
        window.scrollTo(scroll.x, scroll.y);
      });
    }

    Object.assign(state, {
      phase: 'idle',
      message,
      pageCount: 0,
      textPageCount: 0
    });
  }

  function readIndex(p) {
    const el =
      p.hasAttribute('data-page-index')
        ? p
        : p.closest('[data-page-index]') ||
          p.querySelector('[data-page-index]');

    const raw =
      el?.getAttribute('data-page-index');

    const index = Number(raw);
    return raw?.trim() && Number.isSafeInteger(index) && index >= 0 ? index : null;
  }

  function collectPages(includeGaps = true) {
    const all = [
      ...document.querySelectorAll('.page-content')
    ];

    const outer = all.filter(
      p => !p.parentElement?.closest('.page-content')
    );

    const indexed = new Map();
    const entries = [];
    for (const page of outer) {
      const index = readIndex(page);
      const existing = indexed.get(index);
      if (existing) {
        if (!hasText(existing.page) && hasText(page)) existing.page = page;
      } else {
        const entry = { index, page };
        entries.push(entry);
        if (index !== null) indexed.set(index, entry);
      }
    }

    const missing = { count: 0, sample: [] };
    if (includeGaps) {
      const unnumbered = entries.length - indexed.size;
      const ordered = unnumbered ? [...indexed.values()] : entries;
      ordered.sort((a, b) => a.index - b.index);
      for (let i = 1; i < ordered.length; i++) {
        const first = ordered[i - 1].index + 1;
        const end = ordered[i].index;
        missing.count += end - first;
        for (let index = first; !unnumbered && index < end && missing.sample.length < 10; index++) {
          missing.sample.push(index);
        }
      }
      missing.count = Math.max(0, missing.count - unnumbered);
    }
    return {
      pages: entries.map(({ page }) => page),
      indexes: entries.map(({ index }) => index),
      missing,
      rawCount: all.length
    };
  }

  function markLayout(pages) {
    const keep = new Set();

    pages.forEach(p => {
      for (
        let el = p.parentElement;
        el && el !== document.documentElement;
        el = el.parentElement
      ) {
        keep.add(el);
      }
    });

    const pageSet = new Set(pages);

    keep.forEach(el => {
      el.classList.add('sn-anc');
      touched.push(el);
    });

    keep.forEach(anc => {
      [...anc.children].forEach(ch => {
        if (
          !keep.has(ch) &&
          !pageSet.has(ch)
        ) {
          ch.classList.add('sn-hide');
          originalPageStyles.set(ch, [[
            'display',
            ch.style.getPropertyValue('display'),
            ch.style.getPropertyPriority('display')
          ]]);
          ch.style.setProperty('display', 'none', 'important');
          touched.push(ch);
        }
      });
    });

    pages.forEach(p => {
      p.classList.add('studocu-valid-page');
    });

    pages
      .at(-1)
      ?.classList.add('studocu-native-print-last');

    pageEls = pages;

    document.body.classList.add(
      'studocu-native-print'
    );
  }

  function hasMaterializedContent(p) {
    if (hasText(p)) {
      return true;
    }

    return Boolean(
      p.querySelector(
        [
          'svg',
          'canvas',
          'table',
          'figure',
          'video',
          'iframe',
          'object',
          'embed'
        ].join(',')
      )
    ) || Array.from(p.querySelectorAll('img')).some(img => img.complete && img.naturalWidth > 0);
  }

  function hydrationStats() {
    const { pages } = collectPages(false);

    const hydrated = pages.filter(
      hasMaterializedContent
    ).length;

    return {
      hydrated,
      total: pages.length
    };
  }

  async function hydrateAllPages(scrollStep, signal) {
    const scroller =
      document.scrollingElement ||
      document.documentElement;

    if (!savedScroll) {
      savedScroll = {
        x: window.scrollX,
        y: window.scrollY
      };
    }

    const oldScrollBehavior =
      scroller.style.getPropertyValue(
        'scroll-behavior'
      );

    const oldPriority =
      scroller.style.getPropertyPriority(
        'scroll-behavior'
      );

    scroller.style.setProperty(
      'scroll-behavior',
      'auto',
      'important'
    );

    const maxWaitMs = 120000;

    const scrollDelayMs = 10;

    const stableNeededMs = 1500;

    const startedAt =
      performance.now();

    let lastHydrated = -1;
    let lastTotal = -1;

    let stableSince =
      performance.now();
    let nextProgressCheck = startedAt;

    try {
      window.scrollTo({ left: window.scrollX, top: 0, behavior: 'instant' });
      await sleep(scrollDelayMs);
      signal.throwIfAborted();
      while (
        performance.now() - startedAt <
        maxWaitMs
      ) {
        const maxY =
          Math.max(
            0,
            scroller.scrollHeight -
              window.innerHeight
          );

        const nextY =
          Math.min(
            window.scrollY +
              window.innerHeight *
                scrollStep,
            maxY
          );

        window.scrollTo(
          0,
          nextY
        );

        await sleep(
          scrollDelayMs
        );
        signal.throwIfAborted();

        if (performance.now() < nextProgressCheck) continue;
        nextProgressCheck = performance.now() + 100;
        const {
          hydrated,
          total
        } = hydrationStats();

        Object.assign(state, {
          phase: 'preparing',

          message:
            `Loading pages… ${hydrated}/${total}`,

          pageCount: total
        });

        if (
          hydrated !== lastHydrated ||
          total !== lastTotal
        ) {
          lastHydrated =
            hydrated;

          lastTotal =
            total;

          stableSince =
            performance.now();
        }

        const reachedBottom = window.scrollY + window.innerHeight >= scroller.scrollHeight - 10;

        if (
          reachedBottom &&
          performance.now() -
            stableSince >=
            stableNeededMs
        ) {
          return true;
        }
      }

      return false;
    }

    finally {
      if (oldScrollBehavior) {
        scroller.style.setProperty(
          'scroll-behavior',
          oldScrollBehavior,
          oldPriority
        );
      }

      else {
        scroller.style.removeProperty(
          'scroll-behavior'
        );
      }
    }
  }

  function setImageAttribute(element, name, value) {
    if (!originalImageAttrs.has(element)) originalImageAttrs.set(element, new Map());
    const attrs = originalImageAttrs.get(element);
    if (!attrs.has(name)) attrs.set(name, element.getAttribute(name));
    element.setAttribute(name, value);
  }

  async function forceEagerImages(pages, signal) {
    const imgSet = new Set();
    const sourceSet = new Set();

    pages.forEach(p => {
      p
        .querySelectorAll('img')
        .forEach(img => {
          imgSet.add(img);
        });

      p
        .querySelectorAll(
          'picture source, source'
        )
        .forEach(source => {
          sourceSet.add(source);
        });
    });

    const imgs = [...imgSet];
    const sources = [...sourceSet];

    sources.forEach(source => {
      const lazySrcset =
        source.dataset.srcset ||
        source.getAttribute(
          'data-srcset'
        ) ||
        source.getAttribute(
          'data-lazy-srcset'
        );

      if (
        lazySrcset &&
        !source.getAttribute('srcset')
      ) {
        setImageAttribute(source, 'srcset', lazySrcset);
      }
    });

    imgs.forEach(img => {
      if (img.loading === 'lazy') setImageAttribute(img, 'loading', 'eager');

      const lazySrc =
        img.dataset.src ||
        img.getAttribute(
          'data-src'
        ) ||
        img.getAttribute(
          'data-lazy-src'
        ) ||
        img.getAttribute(
          'data-original'
        ) ||
        img.getAttribute(
          'data-url'
        );

      const lazySrcset =
        img.dataset.srcset ||
        img.getAttribute(
          'data-srcset'
        ) ||
        img.getAttribute(
          'data-lazy-srcset'
        );

      if (
        lazySrcset &&
        !img.getAttribute('srcset')
      ) {
        setImageAttribute(img, 'srcset', lazySrcset);
      }

      const currentSrc =
        img.getAttribute('src');

      if (
        lazySrc &&
        (
          !currentSrc ||
          currentSrc.startsWith('data:')
        )
      ) {
        setImageAttribute(img, 'src', lazySrc);
      }
    });

    const loadable =
      imgs.filter(img =>
        Boolean(
          img.currentSrc ||
          img.getAttribute('src') ||
          img.getAttribute('srcset')
        )
      );

    if (!loadable.length) {
      return {
        total: 0,
        loaded: 0
      };
    }

    Object.assign(state, {
      phase: 'preparing',

      message:
        `Images to load: ${loadable.length}…`
    });

    const imageWait = AbortSignal.any([signal, AbortSignal.timeout(15000)]);

    await Promise.allSettled(
      loadable.map(img => {
        if (img.complete) {
          return Promise.resolve();
        }

        return new Promise(resolve => {
          let done = false;

          const finish = () => {
            if (done) return;

            done = true;
            img.removeEventListener('load', finish);
            img.removeEventListener('error', finish);
            imageWait.removeEventListener('abort', finish);
            resolve();
          };

          img.addEventListener(
            'load',
            finish,
            { once: true }
          );

          img.addEventListener(
            'error',
            finish,
            { once: true }
          );

          imageWait.addEventListener('abort', finish, { once: true });
        });
      })
    );

    const loaded =
      loadable.filter(
        img =>
          img.complete &&
          img.naturalWidth > 0
      ).length;

    return {
      total: loadable.length,
      loaded
    };
  }

  function measure(p) {
    const pageRect =
      p.getBoundingClientRect();

    let contentRight = 0;

    p.querySelectorAll(
      [
        'table',
        'img',
        'svg',
        'canvas',
        'pre',
        'figure',
        'video',
        'iframe',
        'object',
        'embed'
      ].join(',')
    ).forEach(el => {
      const style =
        getComputedStyle(el);

      if (
        style.display === 'none' ||
        style.visibility === 'hidden'
      ) {
        return;
      }

      const r =
        el.getBoundingClientRect();

      if (
        r.width > 0 &&
        r.height > 0
      ) {
        contentRight =
          Math.max(
            contentRight,
            r.right -
              pageRect.left
          );
      }
    });

    const walker =
      document.createTreeWalker(
        p,
        NodeFilter.SHOW_TEXT
      );

    const range =
      document.createRange();

    let lastParent = null;
    let lastParentHidden = false;
    let node;

    while (
      (
        node =
          walker.nextNode()
      )
    ) {
      if (
        !node.textContent?.trim()
      ) {
        continue;
      }

      const parent =
        node.parentElement;

      if (parent) {
        if (parent !== lastParent) {
          const style =
            getComputedStyle(parent);

          lastParent = parent;
          lastParentHidden =
            style.display === 'none' ||
            style.visibility === 'hidden';
        }

        if (lastParentHidden) {
          continue;
        }
      }

      range.selectNodeContents(node);

      for (
        const r of
        range.getClientRects()
      ) {
        if (
          r.width > 0 &&
          r.height > 0
        ) {
          contentRight =
            Math.max(
              contentRight,
              r.right -
                pageRect.left
            );
        }
      }
    }

    const originalW =
      Math.ceil(
        Math.max(
          p.offsetWidth,
          p.scrollWidth,
          pageRect.width
        )
      );

    const croppedW =
      contentRight > 0
        ? Math.ceil(
            contentRight + 16
          )
        : originalW;

    const h =
      Math.ceil(
        Math.max(
          p.offsetHeight,
          p.scrollHeight,
          pageRect.height
        )
      );

    return {
      w:
        Math.min(
          originalW,
          croppedW
        ),

      h
    };
  }

  async function start(options = {}) {
    const requestedStep =
      Number(options.scrollStep);

    const scrollStep =
      Number.isFinite(requestedStep)
        ? Math.min(
            1,
            Math.max(
              0.05,
              requestedStep
            )
          )
        : 0.25;
    if (
      state.phase === 'printing' ||
      state.phase === 'preparing'
    ) {
      return {
        ...state
      };
    }

    const initial =
      collectPages(false);

    if (!initial.pages.length) {
      Object.assign(state, {
        phase: 'error',

        message:
          'No printable pages found in this document.'
      });

      return {
        ...state
      };
    }

    Object.assign(state, {
      phase: 'preparing',

      message:
        `Pages to load: ${initial.pages.length}…`,

      pageCount:
        initial.pages.length
    });

    printController = new AbortController();
    const { signal } = printController;

    try {
      const fullyScrolled =
        await hydrateAllPages(
          scrollStep,
          signal
        );
      signal.throwIfAborted();

      const refreshed =
        collectPages();

      if (!refreshed.pages.length) throw new Error('No printable pages found in this document.');
      const { count, sample } = refreshed.missing;
      if (count) {
        const indexes = sample.length ? ` (page indexes: ${sample.join(', ')}${count > sample.length ? ', …' : ''})` : '';
        throw new Error(`Missing ${count} Studocu page(s)${indexes}. Try printing again.`);
      }
      if (!fullyScrolled) throw new Error('Studocu did not finish loading the document. Try printing again.');

      Object.assign(state, {
        phase: 'preparing',

        message:
          `Loaded ${refreshed.pages.length} pages • Loading images…`,

        pageCount:
          refreshed.pages.length
      });

      const imageResult =
        await forceEagerImages(
          refreshed.pages,
          signal
        );
      signal.throwIfAborted();

      if (imageResult.loaded < imageResult.total) {
        throw new Error(`Could not load ${imageResult.total - imageResult.loaded} image(s). Try printing again.`);
      }
      const unloaded = refreshed.pages.filter(page => !hasMaterializedContent(page)).length;
      if (unloaded) throw new Error(`${unloaded} Studocu page(s) did not load. Try printing again.`);

      Object.assign(state, {
        phase: 'preparing',

        message:
          `Loaded ${imageResult.loaded}/${imageResult.total} images ` +
          `• Preparing the print layout…`,

        pageCount:
          refreshed.pages.length
      });

      await prepare(
        refreshed.pages,
        refreshed.indexes,
        refreshed.rawCount,
        signal
      );
    }

    catch (e) {
      if (signal.aborted) {
        restore('Print cancelled.', { keepScroll: true });
        return { ...state };
      }
      restore();

      Object.assign(state, {
        phase: 'error',

        message:
          e?.message ||
          String(e)
      });
    }

    return {
      ...state
    };
  }

  async function prepare(
    pages,
    indexes,
    rawCount,
    signal
  ) {
    try {
      markLayout(pages);

      await frame();
      signal.throwIfAborted();
      await frame();
      signal.throwIfAborted();

      if (document.fonts) {
        let stopWaiting;
        const cancelled = new Promise(resolve => { stopWaiting = resolve; });
        signal.addEventListener('abort', stopWaiting, { once: true });
        try {
          await Promise.race([document.fonts.ready, cancelled]);
        } finally {
          signal.removeEventListener('abort', stopWaiting);
        }
        signal.throwIfAborted();
      }

      const sizes =
        pages.map(measure);

      const ref =
        sizes.find(
          s =>
            s.w > 0 &&
            s.h > 0
        );

      if (!ref) {
        throw new Error(
          'Could not measure the page size (all dimensions are zero).'
        );
      }

      sizes.forEach(s => {
        if (
          !(
            s.w > 0 &&
            s.h > 0
          )
        ) {
          s.w = ref.w;
          s.h = ref.h;
        }
      });

      const names = new Map();
      sizes.forEach(({ w, h }) => {
        names.set(`sn-${w}x${h}`, { w, h });
      });

      const multiSize = names.size > 1;
      const first = sizes[0];

      pages.forEach((p, i) => {
        const { w, h } = sizes[i];
        const key = `sn-${w}x${h}`;

        originalPageStyles.set(p, ['width', 'height', 'page', 'zoom', '--sn-w', '--sn-h'].map(property => [
          property,
          p.style.getPropertyValue(property),
          p.style.getPropertyPriority(property)
        ]));

        p.style.setProperty('width', w + 'px', 'important');
        p.style.setProperty('height', h + 'px', 'important');
        p.style.setProperty('zoom', 'var(--sn-zoom, 1)', 'important');
        if (multiSize) {
          p.style.setProperty('page', key, 'important');
          p.style.setProperty('--sn-w', (w + 2) + 'px');
          p.style.setProperty('--sn-h', (h + 2) + 'px');
        }
      });

      pageStyle = document.createElement('style');

      const fitToSheet = (wExpr, hExpr) =>
        `min(1, tan(atan2(100vh, ${hExpr})), tan(atan2(100vw, ${wExpr})))`;

      let atPages = `@page { size: ${first.w + PAGE_PAD}px ${first.h + PAGE_PAD}px; margin: 0; }`;
      let pageRules;
      if (multiSize) {
        const fitActive = `min(1, tan(atan2(max(0px, 100vw - ${first.w + PAGE_PAD + 2}px, ${first.w + PAGE_PAD - 2}px - 100vw, 100vh - ${first.h + PAGE_PAD + 2}px, ${first.h + PAGE_PAD - 2}px - 100vh), 1px)))`;
        atPages += '\n' + [...names]
          .map(([k, v]) => `@page ${k} { size: ${v.w + PAGE_PAD}px ${v.h + PAGE_PAD}px; margin: 0; }`)
          .join('\n');
        pageRules =
          `  :root { --sn-fit: ${fitActive}; }\n` +
          `  body.studocu-native-print .page-content.studocu-valid-page { --sn-zoom: max(calc(1 - var(--sn-fit)), ${fitToSheet('var(--sn-w)', 'var(--sn-h)')}); }`;
      } else {
        pageRules =
          `  body.studocu-native-print .page-content.studocu-valid-page { --sn-zoom: ${fitToSheet(`${first.w + 2}px`, `${first.h + 2}px`)}; }`;
      }

      pageStyle.textContent = `${atPages}\n@media print {\n${pageRules}\n}`;

      document.head.appendChild(
        pageStyle
      );

      await frame();
      signal.throwIfAborted();

      const skewed = pages.filter((page, i) => {
        const { width, height } = page.getBoundingClientRect();
        return Math.abs(Math.round(width) - sizes[i].w) > 2 ||
          Math.abs(Math.round(height) - sizes[i].h) > 2;
      }).length;

      const sizeCount =
        names.size;

      const textPageCount =
        pages.filter(
          hasText
        ).length;

      let msg =
        `Printing ${pages.length} page(s) ` +
        (indexes.includes(null) ? '' : `(index ${indexes[0]}–${indexes.at(-1)}) `) +
        `• Page elements: ${rawCount}`;

      msg +=
        sizeCount === 1
          ? ` • Page size: ${ref.w}×${ref.h} px`
          : ` • ${sizeCount} different page sizes`;

      if (
        pages.length -
        textPageCount
      ) {
        msg +=
          ` • Pages without text: ${
            pages.length -
            textPageCount
          }`;
      }

      if (skewed) {
        msg +=
          ` • Pages with skewed transforms: ${skewed}`;
      }

      Object.assign(state, {
        phase: 'printing',
        message: msg,
        pageCount: pages.length,
        textPageCount
      });

      window.addEventListener(
        'afterprint',

        () =>
          restore(
            'Print dialog closed.'
          ),

        {
          once: true,
          signal
        }
      );

      requestAnimationFrame(
        () => { if (!signal.aborted) window.print(); }
      );
    }

    catch (e) {
      if (signal.aborted) throw e;
      restore();

      Object.assign(state, {
        phase: 'error',
        message: e.message
      });
    }
  }

  const api = {
    start(options) {
      if (preparation) return Promise.resolve({ ...state });
      preparation = start(options).finally(() => { preparation = undefined; });
      return preparation;
    },
    async restore() {
      if (state.phase === 'preparing') {
        printController.abort();
        await preparation;
      } else if (state.phase === 'printing') {
        restore('Print cancelled.', { keepScroll: true });
      }
      return { ...state };
    },

    getState: () => ({
      ...state
    })
  };

  globalThis.StudocuNativePrint =
    api;

  chrome.runtime.onMessage.addListener(
    (
      message,
      _sender,
      respond
    ) => {
      if (
        message?.namespace !==
        'studocu-native-print'
      ) {
        return;
      }

      if (
        message.command ===
        'status'
      ) {
        respond(
          api.getState()
        );
      }

      else if (
        message.command ===
        'start'
      ) {
        api
          .start(
            message.options || {}
          )
          .then(respond);
      }

      else if (
        message.command ===
        'restore'
      ) {
        api.restore().then(respond);
      }

      return true;
    }
  );
})();
