const printButton = document.getElementById('printBtn');
const restoreButton = document.getElementById('restoreBtn');
const statusLine = document.getElementById('status');
const feedback = document.getElementById('feedback');
const speedRange = document.getElementById('speedRange');
const speedLabel = document.getElementById('speedLabel');
const clearButton = document.getElementById('clearBtn');

const NS = 'studocu-native-print';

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

function setStatus(message, visible = false) {
  statusLine.textContent = message;
  if (visible) {
    feedback.textContent = message;
    feedback.hidden = false;
  }
}

function showStudocu(state) {
  setStatus(state.message || 'Ready', state.phase === 'error');
  const busy = state.phase === 'printing' || state.phase === 'preparing';
  printButton.disabled = busy || clearingCookies;
  speedRange.disabled = busy || clearingCookies;
  clearButton.disabled = busy || clearingCookies;
  restoreButton.hidden = state.phase !== 'printing';
  if (state.phase === 'printing' && state.textPageCount !== undefined) {
    statusLine.textContent += ` • Pages with text: ${state.textPageCount}`;
  }
}

/* ==============================
   STUDOCU
============================== */

async function injectStudocu() {
  await chrome.scripting.insertCSS({ target: { tabId: currentTab.id }, files: ['native-print.css'] });
  await chrome.scripting.executeScript({ target: { tabId: currentTab.id }, files: ['native-print.js'] });
}

// Gửi lệnh; nếu content script không còn (trang vừa reload) thì inject lại rồi gửi lại.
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

// Reload tab và chờ tải xong (có timeout phòng trường hợp không nhận được sự kiện).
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

/* ==============================
   SCRIBD
============================== */

async function getScribdFrames() {
  const frames = await chrome.webNavigation.getAllFrames({ tabId: currentTab.id });
  const found = [];
  for (const frame of frames || []) {
    try {
      const response = await chrome.tabs.sendMessage(currentTab.id, { type: 'SNP_PING' }, { frameId: frame.frameId });
      if (response?.pageCount) found.push({ frameId: frame.frameId, ...response });
    } catch { /* Không phải frame chứa viewer Scribd. */ }
  }
  return found.sort((a, b) => b.pageCount - a.pageCount);
}

async function connectScribd() {
  const [viewer] = await getScribdFrames();
  if (!viewer) throw new Error('No Scribd pages found. Open a document and try again.');
  scribdFrameId = viewer.frameId;
  setStatus(`Pages found: ${viewer.pageCount}`);
  printButton.disabled = false;
  restoreButton.hidden = viewer.phase !== 'ready';
}

/* ==============================
   KHỞI TẠO
============================== */

async function initialize() {
  [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = currentTab?.url || '';
  if (/^https?:\/\/(?:[^/]+\.)?studocu\.(?:com|vn)(?:\/|$)/i.test(url)) {
    site = 'studocu';
    clearButton.disabled = false;
    clearButton.title = 'Clear Studocu cookies and reload the page';
    const saved = localStorage.getItem('studocu-print-speed');
    if (saved && SPEEDS[saved]) speedRange.value = saved;
    speedLabel.textContent = SPEEDS[speedRange.value].label;
    await connectStudocu();
  } else if (/^https:\/\/(?:www\.)?scribd\.com\//i.test(url)) {
    site = 'scribd';
    clearButton.disabled = true;
    clearButton.title = 'Only available on Studocu';
    const saved = localStorage.getItem('studocu-print-speed');
    if (saved && SPEEDS[saved]) speedRange.value = saved;
    speedLabel.textContent = SPEEDS[speedRange.value].label;
    await connectScribd();
  } else {
    clearButton.disabled = true;
    throw new Error('Open a document on Studocu or Scribd to get started.');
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
  try {
    if (site === 'studocu') {
      const selected = SPEEDS[speedRange.value] || SPEEDS[2];
      showStudocu(await sendStudocu('start', { scrollStep: selected.scrollStep }));
    } else if (site === 'scribd') {
      setStatus('Loading pages and preparing the print layout…');
      const selected = SPEEDS[speedRange.value] || SPEEDS[2];
      const prepared = await chrome.tabs.sendMessage(currentTab.id, {
        type: 'SNP_START', options: { speedFactor: selected.scribdFactor }
      }, { frameId: scribdFrameId });
      if (!prepared?.ok) throw new Error(prepared?.error || 'Could not prepare the Scribd pages.');
      restoreButton.hidden = false;
      setStatus(`Pages ready: ${prepared.pageCount}. Opening the print dialog…`);
      const printed = await chrome.tabs.sendMessage(currentTab.id, { type: 'SNP_PRINT' }, { frameId: scribdFrameId });
      if (!printed?.ok) throw new Error(printed?.error || 'Could not open the print dialog.');
      printButton.disabled = false;
    }
  } catch (error) {
    setStatus(error.message || 'Could not prepare the page.', true);
    printButton.disabled = false;
    speedRange.disabled = false;
  } finally {
    if (site === 'scribd') speedRange.disabled = false;
  }
});

restoreButton.addEventListener('click', async () => {
  feedback.hidden = true;
  restoreButton.disabled = true;
  try {
    if (site === 'studocu') {
      showStudocu(await sendStudocu('restore'));
    } else if (site === 'scribd') {
      const result = await chrome.tabs.sendMessage(currentTab.id, { type: 'SNP_RESTORE' }, { frameId: scribdFrameId });
      restoreButton.hidden = true;
      setStatus(result?.restored ? 'Scribd page restored.' : 'No print layout to restore.');
    }
  } catch (error) {
    setStatus(error.message || 'Could not restore the page.', true);
  } finally { restoreButton.disabled = false; }
});

clearButton.addEventListener('click', async () => {
  feedback.hidden = true;
  clearingCookies = true;
  clearButton.disabled = true;
  printButton.disabled = true;
  setStatus('Clearing cookies…');
  try {
    const result = await chrome.runtime.sendMessage({ type: 'CLEAR_COOKIES_OLD_LOGIC' });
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
