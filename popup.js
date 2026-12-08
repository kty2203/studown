const printButton = document.getElementById('printBtn');
const cancelButton = document.getElementById('cancelBtn');
const statusLine = document.getElementById('status');
const feedback = document.getElementById('feedback');
const speedRange = document.getElementById('speedRange');
const speedLabel = document.getElementById('speedLabel');
const clearButton = document.getElementById('clearBtn');

const NS = 'studocu-native-print';
const SCRIBD_URL = /^https:\/\/(?:[a-z0-9-]+\.)*scribd\.com\//i;
const DRIVE_URL = /^https?:\/\/(?:[a-z0-9-]+\.)*(?:drive|docs)\.google\.com(?:\/|$)/i;
const STUDOCU_ORIGINS = ['*://*.studocu.com/*', '*://*.studocu.vn/*'];

const SPEEDS = {
  1: { label: 'Slow', scrollStep: 0.125, scribdFactor: 2.5 },
  2: { label: 'Medium', scrollStep: 0.25, scribdFactor: 1 },
  3: { label: 'Fast', scrollStep: 0.5, scribdFactor: 0.65 },
  4: { label: 'Very fast', scrollStep: 1, scribdFactor: 0.35 }
};

let currentTab;
let site;
let scribdFrameId;
let pollTimer;
let clearingCookies = false;
let cancelling = false;
let printAttempt;
let scribdBusy = false;
let hasStudocuAccess = true;

function setStatus(message, visible = false, progress = false) {
  if (statusLine.textContent !== message) statusLine.textContent = message;
  statusLine.classList.toggle('visually-hidden', !progress);
  if (visible) {
    feedback.textContent = message;
    feedback.hidden = false;
  }
}

function showStudocu(state) {
  let message = state.message || 'Ready';
  if (state.phase === 'printing' && state.textPageCount !== undefined) {
    message += ` • Pages with text: ${state.textPageCount}`;
  }
  setStatus(message, state.phase === 'error', state.phase === 'preparing');
  const busy = printAttempt || state.phase === 'printing' || state.phase === 'preparing';
  printButton.disabled = busy || cancelling || clearingCookies;
  speedRange.disabled = printButton.disabled;
  clearButton.disabled = printButton.disabled;
  cancelButton.disabled = !busy || cancelling;
}

async function injectStudocu() {
  await chrome.scripting.insertCSS({ target: { tabId: currentTab.id }, files: ['native-print.css'] });
  await chrome.scripting.executeScript({ target: { tabId: currentTab.id }, files: ['native-print.js'] });
}

async function sendStudocu(command, options) {
  const msg = { namespace: NS, command, ...(options ? { options } : {}) };
  try {
    return await chrome.tabs.sendMessage(currentTab.id, msg);
  } catch {
    await injectStudocu();
    return await chrome.tabs.sendMessage(currentTab.id, msg);
  }
}

async function connectStudocu() {
  clearInterval(pollTimer);
  showStudocu(await sendStudocu('status'));
  pollTimer = setInterval(async () => {
    try {
      showStudocu(await chrome.tabs.sendMessage(currentTab.id, { namespace: NS, command: 'status' }));
    } catch { clearInterval(pollTimer); }
  }, 500);
}

function reloadAndWait(tabId, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let sawLoading = false;
    const done = (error) => {
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const listener = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') sawLoading = true;
      if (info.status === 'complete' && sawLoading) done();
    };
    const timer = setTimeout(() => done(new Error('The tab did not finish reloading.')), timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.reload(tabId).catch(done);
  });
}

async function getScribdFrames() {
  const frames = await chrome.webNavigation.getAllFrames({ tabId: currentTab.id });
  const found = [];
  for (const { frameId, url } of frames || []) {
    if (!SCRIBD_URL.test(url)) continue;
    const ping = () => chrome.tabs.sendMessage(currentTab.id, { type: 'SNP_PING' }, { frameId });
    try {
      let response;
      try {
        response = await ping();
      } catch {
        await chrome.scripting.executeScript({ target: { tabId: currentTab.id, frameIds: [frameId] }, files: ['content.js'] });
        response = await ping();
      }
      if (response?.pageCount) found.push({ frameId, ...response });
    } catch {}
  }
  return found.sort((a, b) => b.pageCount - a.pageCount);
}

async function connectScribd() {
  const [viewer] = await getScribdFrames();
  if (!viewer) throw new Error('No Scribd pages found. Open a document and try again.');
  scribdFrameId = viewer.frameId;
  showScribd(viewer);
  pollTimer = setInterval(async () => {
    if ((!printAttempt && !scribdBusy) || cancelling) return;
    try {
      const state = await sendScribd('SNP_PING');
      if (state && !cancelling && (state.phase || !printAttempt)) showScribd(state);
    } catch {
      clearInterval(pollTimer);
    }
  }, 500);
}

function sendScribd(type, options) {
  return chrome.tabs.sendMessage(currentTab.id, { type, options }, { frameId: scribdFrameId });
}

function showScribd(state) {
  scribdBusy = Boolean(state.phase);
  printButton.disabled = scribdBusy;
  speedRange.disabled = scribdBusy;
  cancelButton.disabled = state.phase !== 'preparing';
  if (state.phase === 'preparing') {
    setStatus(`Loading pages… ${state.loadedPages}/${state.pageCount}`, false, true);
  } else if (state.phase === 'printing') {
    setStatus('Opening the print dialog…', false, true);
  } else {
    setStatus(`Pages found: ${state.pageCount}`);
  }
}

async function runDrivePdfDownloader(scrollDelay = 250) {
  if (window.__drivePdfRunning) {
    return { ok: false, reason: 'busy', message: 'A PDF download is already running on this tab.' };
  }
  window.__drivePdfRunning = true;

  try {
    const findScrollableAncestor = (el, view) => {
      let cur = el?.parentElement || null;
      const win = view || window;
      while (cur) {
        const style = win.getComputedStyle(cur);
        if (
          style &&
          (style.overflow === 'auto' ||
            style.overflow === 'scroll' ||
            style.overflowY === 'auto' ||
            style.overflowY === 'scroll')
        ) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    };

    const resolveScrollContainer = () => {
      const fromViewer = findScrollableAncestor(document.querySelector('.a-b-Xa-La-kg'), window);
      if (fromViewer) return fromViewer;

      const byClass = document.querySelector('.ndfHFb-c4SOmb-IhJ7Wc-content');
      if (byClass) return byClass;

      for (const iframe of document.querySelectorAll('iframe')) {
        try {
          const iframeDoc = iframe.contentDocument || (iframe.contentWindow && iframe.contentWindow.document);
          if (!iframeDoc) continue;
          const match = findScrollableAncestor(
            iframeDoc.querySelector('.a-b-Xa-La-kg'),
            iframeDoc.defaultView
          );
          if (match) return match;
        } catch {}
      }

      return window;
    };

    const scrollContainer = resolveScrollContainer();
    const isWindow = scrollContainer === window;
    const getMetrics = () => {
      if (isWindow) {
        return {
          scrollHeight: document.documentElement.scrollHeight,
          scrollTop: window.pageYOffset || document.documentElement.scrollTop || 0,
          clientHeight: window.innerHeight
        };
      }
      return {
        scrollHeight: scrollContainer.scrollHeight,
        scrollTop: scrollContainer.scrollTop,
        clientHeight: scrollContainer.clientHeight
      };
    };
    const setScrollTop = (y) => {
      if (isWindow) window.scrollTo(0, y);
      else scrollContainer.scrollTop = y;
    };

    setScrollTop(0);
    const reachedBottom = await new Promise((resolve, reject) => {
      let lastScrollTop = -1;
      let sameScrollCount = 0;
      const timer = setInterval(() => {
        try {
          const { scrollHeight, scrollTop, clientHeight } = getMetrics();
          sameScrollCount = scrollTop === lastScrollTop ? sameScrollCount + 1 : 0;
          lastScrollTop = scrollTop;

          const atBottom = scrollTop + clientHeight >= scrollHeight - 15;
          if (atBottom || sameScrollCount >= 4) {
            clearInterval(timer);
            resolve(atBottom);
            return;
          }

          setScrollTop(scrollTop + Math.max(clientHeight - 100, 300));
        } catch (err) {
          clearInterval(timer);
          reject(err);
        }
      }, scrollDelay);
    });

    if (!reachedBottom) {
      const message = 'Scrolling stopped before the end of the document. Open the viewer and try again.';
      alert(message);
      return { ok: false, reason: 'scroll-stalled', message };
    }
    await new Promise((resolve) => setTimeout(resolve, scrollDelay * 2));

    // shortcut: post-scroll collection assumes Drive keeps scrolled img nodes in DOM; upgrade to incremental capture during scroll if long PDFs virtualize pages.
    let images = document.querySelectorAll('.a-b-Xa-La-kg img');
    if (!images.length) images = document.querySelectorAll('img[src^="blob:"]');
    if (!images.length) {
      for (const iframe of document.querySelectorAll('iframe')) {
        try {
          const iframeDoc = iframe.contentDocument || (iframe.contentWindow && iframe.contentWindow.document);
          if (!iframeDoc) continue;
          const found = iframeDoc.querySelectorAll('.a-b-Xa-La-kg img, img[src^="blob:"]');
          if (found.length) {
            images = found;
            break;
          }
        } catch {}
      }
    }

    if (!images.length) {
      const message = 'No Google Drive page images found. Scroll through the document manually and try again.';
      alert(message);
      return { ok: false, reason: 'no-images', message };
    }

    const encodeImage = (img) => {
      try {
        const width = img.naturalWidth || img.width;
        const height = img.naturalHeight || img.height;
        if (!width || !height) return null;
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0);
        const src = canvas.toDataURL('image/jpeg', 0.95);
        canvas.width = 0;
        canvas.height = 0;
        return { src, isLandscape: width > height, width, height };
      } catch {
        return null;
      }
    };

    const imageDeadline = Date.now() + scrollDelay * 60;
    const loadAndEncode = (img) => {
      if (img.complete) {
        return Promise.resolve(img.naturalWidth > 0 ? encodeImage(img) : null);
      }
      if (Date.now() >= imageDeadline) return Promise.resolve(null);
      return new Promise((resolve) => {
        const cleanup = () => {
          clearTimeout(timer);
          img.removeEventListener('load', onLoad);
          img.removeEventListener('error', onError);
        };
        const onLoad = () => {
          cleanup();
          resolve(img.naturalWidth > 0 ? encodeImage(img) : null);
        };
        const onError = () => {
          cleanup();
          resolve(null);
        };
        const timer = setTimeout(() => {
          cleanup();
          resolve(null);
        }, imageDeadline - Date.now());
        img.addEventListener('load', onLoad, { once: true });
        img.addEventListener('error', onError, { once: true });
      });
    };

    const resolveTitle = () => {
      const titleXPath = '//span[@jsaction="rcuQ6b:F0Vcgd;M3WHIb:F0Vcgd;mDxDgd:F0Vcgd;AZVkdb:H3iWxb"]';
      const readXPath = (doc) => {
        const res = doc.evaluate(titleXPath, doc, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
        const node = res?.singleNodeValue;
        return node ? (node.innerText || node.textContent || '').trim() : '';
      };

      let raw = readXPath(document);
      if (!raw) {
        for (const iframe of document.querySelectorAll('iframe')) {
          try {
            const iframeDoc = iframe.contentDocument || (iframe.contentWindow && iframe.contentWindow.document);
            if (!iframeDoc) continue;
            raw = readXPath(iframeDoc);
            if (raw) break;
          } catch {}
        }
      }

      if (!raw) {
        raw = (document.title || '').replace(/\s*-\s*Google (?:Drive|Viewer)\s*$/i, '').trim();
      }

      if (!raw || /^google drive$/i.test(raw)) {
        const heading = document.querySelector('.ndfHFb-c4SOmb-JX5nYe-t') || document.querySelector('[role="heading"]');
        raw = heading ? (heading.innerText || heading.textContent || '').trim() : '';
      }

      const cleaned = raw
        .trim()
        .replace(/(?:\.pdf)+$/i, '')
        .replace(/[\\/:*?"<>|]/g, '_')
        .trim();

      return cleaned || 'Tai_lieu_Drive_PDF';
    };

    const title = resolveTitle();

    try {
      const { jsPDF } = window.jspdf || {};
      if (!jsPDF) throw new Error('jsPDF library is not available in this tab.');

      const a4Width = 595.28;
      const a4Height = 841.89;
      let pdf;

      const failedPages = [];
      for (let i = 0; i < images.length; i++) {
        const page = await loadAndEncode(images[i]);
        if (!page) {
          failedPages.push(i + 1);
          continue;
        }
        if (failedPages.length) continue;
        const orientation = page.isLandscape ? 'landscape' : 'portrait';
        const pageWidth = page.isLandscape ? a4Height : a4Width;
        const pageHeight = page.isLandscape ? a4Width : a4Height;

        if (i === 0) {
          pdf = new jsPDF({ orientation, unit: 'pt', format: 'a4' });
        } else {
          pdf.addPage('a4', orientation);
        }

        let targetWidth = pageWidth;
        let targetHeight = (page.height * pageWidth) / page.width;
        if (targetHeight > pageHeight) {
          targetHeight = pageHeight;
          targetWidth = (page.width * pageHeight) / page.height;
        }
        const x = (pageWidth - targetWidth) / 2;
        const y = (pageHeight - targetHeight) / 2;
        pdf.addImage(page.src, 'JPEG', x, y, targetWidth, targetHeight, undefined, 'FAST');
      }

      if (failedPages.length) throw new Error(`Could not read pages ${failedPages.join(', ')}. Retry the download.`);
      pdf.save(`${title}.pdf`);
      return { ok: true, pages: images.length, title };
    } catch (err) {
      const message = `Could not generate PDF: ${err?.message || err}`;
      alert(message);
      return { ok: false, reason: 'error', message };
    }
  } finally {
    window.__drivePdfRunning = false;
  }
}

async function runDriveDownload() {
  if (!currentTab?.id || !DRIVE_URL.test(currentTab.url || '')) {
    throw new Error('Open a Google Drive or Google Docs file to download as PDF.');
  }
  const target = { tabId: currentTab.id, allFrames: false };
  try {
    const [check] = await chrome.scripting.executeScript({
      target,
      func: () => Boolean(window.jspdf && window.jspdf.jsPDF)
    });
    if (!check?.result) {
      await chrome.scripting.executeScript({ target, files: ['jspdf.umd.min.js'] });
    }
    const [exec] = await chrome.scripting.executeScript({
      target,
      func: runDrivePdfDownloader,
      args: [250]
    });
    return exec?.result;
  } catch (error) {
    const detail = error?.message ? ` (${error.message})` : '';
    throw new Error(`Could not access this Google Drive tab. Refresh the page and try again.${detail}`);
  }
}

async function initialize() {
  [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = currentTab?.url || '';
  if (/^https?:\/\/(?:[^/]+\.)?studocu\.(?:com|vn)(?:\/|$)/i.test(url)) {
    site = 'studocu';
    document.getElementById('cookieHint').hidden = false;
    clearButton.hidden = false;
    clearButton.disabled = false;
    hasStudocuAccess = await chrome.permissions.contains({ origins: STUDOCU_ORIGINS });
    const saved = localStorage.getItem('studocu-print-speed');
    if (saved && SPEEDS[saved]) speedRange.value = saved;
    speedLabel.textContent = SPEEDS[speedRange.value].label;
    await connectStudocu();
  } else if (SCRIBD_URL.test(url)) {
    site = 'scribd';
    const saved = localStorage.getItem('studocu-print-speed');
    if (saved && SPEEDS[saved]) speedRange.value = saved;
    speedLabel.textContent = SPEEDS[speedRange.value].label;
    await connectScribd();
  } else if (DRIVE_URL.test(url)) {
    site = 'drive';
    document.querySelector('.speed-card').hidden = true;
    cancelButton.hidden = true;
    printButton.textContent = 'Download PDF';
    printButton.disabled = false;
    setStatus('Ready to download Google Drive PDF.');
  } else {
    clearButton.disabled = true;
    throw new Error('Open a document on Studocu, Scribd, or Google Drive to get started.');
  }
}

speedRange.addEventListener('input', () => {
  speedLabel.textContent = SPEEDS[speedRange.value].label;
  localStorage.setItem('studocu-print-speed', speedRange.value);
});

printButton.addEventListener('click', async () => {
  feedback.hidden = true;
  printButton.disabled = true;
  speedRange.disabled = true;
  cancelButton.disabled = site === 'drive';
  const attempt = {};
  printAttempt = attempt;
  try {
    if (site === 'studocu') {
      const selected = SPEEDS[speedRange.value] || SPEEDS[2];
      const state = await sendStudocu('start', { scrollStep: selected.scrollStep });
      if (printAttempt === attempt) {
        printAttempt = undefined;
        showStudocu(state);
      }
    } else if (site === 'scribd') {
      setStatus('Loading pages and preparing the print layout…', false, true);
      const selected = SPEEDS[speedRange.value] || SPEEDS[2];
      const result = await sendScribd('SNP_START', { speedFactor: selected.scribdFactor });
      if (printAttempt !== attempt) return;
      if (!result?.ok) throw new Error(result?.error || 'Could not print the Scribd pages.');
      const state = await sendScribd('SNP_PING');
      if (printAttempt === attempt) showScribd(state);
    } else if (site === 'drive') {
      setStatus('Scrolling pages and building PDF…', false, true);
      const result = await runDriveDownload();
      if (printAttempt !== attempt) return;
      printButton.disabled = false;
      if (result?.ok) {
        setStatus(`Downloaded ${result.title}.pdf (${result.pages} pages).`, true);
      } else {
        setStatus(result?.message || 'Could not download the Google Drive PDF.', true);
      }
    }
  } catch (error) {
    if (printAttempt !== attempt) return;
    setStatus(error.message || 'Could not prepare the page.', true);
    printButton.disabled = false;
    speedRange.disabled = site === 'drive';
    cancelButton.disabled = true;
    if (site === 'scribd') scribdBusy = false;
  } finally {
    if (printAttempt === attempt) printAttempt = undefined;
  }
});

cancelButton.addEventListener('click', async () => {
  feedback.hidden = true;
  printAttempt = undefined;
  cancelling = true;
  cancelButton.disabled = true;
  printButton.disabled = true;
  speedRange.disabled = true;
  try {
    if (site === 'studocu') {
      const state = await sendStudocu('restore');
      cancelling = false;
      showStudocu(state);
    } else if (site === 'scribd') {
      await sendScribd('SNP_RESTORE');
      scribdBusy = false;
      printButton.disabled = false;
      speedRange.disabled = false;
    }
    setStatus('Print cancelled.', true);
  } catch (error) {
    setStatus(error.message || 'Could not cancel printing.', true);
    printButton.disabled = false;
    speedRange.disabled = site === 'drive';
    cancelButton.disabled = false;
  } finally {
    cancelling = false;
  }
});

clearButton.addEventListener('click', async () => {
  feedback.hidden = true;
  clearingCookies = true;
  clearButton.disabled = true;
  printButton.disabled = true;
  setStatus('Clearing cookies…');
  try {
    if (!hasStudocuAccess) {
      // Request directly in the click handler so Firefox keeps the user gesture.
      hasStudocuAccess = await chrome.permissions.request({ origins: STUDOCU_ORIGINS });
      if (!hasStudocuAccess) throw new Error('Grant Studocu site access to clear cookies.');
    }
    const result = await chrome.runtime.sendMessage({
      type: 'CLEAR_COOKIES_OLD_LOGIC',
      storeId: currentTab.cookieStoreId,
      tabId: currentTab.id
    });
    if (!result?.ok) throw new Error(result?.error || 'Could not clear cookies.');
    const summary = `Cookies cleared: ${result.count}. Could not clear: ${result.failed}.`;
    if (result.failed && !result.count) throw new Error(summary);
    clearInterval(pollTimer);
    setStatus(`${summary} Reloading…`, result.failed > 0);
    await reloadAndWait(currentTab.id);
    clearingCookies = false;
    await connectStudocu();
    if (result.failed) setStatus(summary, true);
  } catch (error) {
    clearingCookies = false;
    setStatus(`Error: ${error.message}`, true);
    clearButton.disabled = false;
    printButton.disabled = false;
    speedRange.disabled = false;
  }
});

window.addEventListener('pagehide', () => clearInterval(pollTimer));
initialize().catch(error => {
  printButton.disabled = true;
  speedRange.disabled = true;
  setStatus(error.message || 'Could not connect to the page.', true);
});
