const printButton = document.getElementById('printBtn');
const cancelButton = document.getElementById('cancelBtn');
const statusLine = document.getElementById('status');
const feedback = document.getElementById('feedback');
const speedRange = document.getElementById('speedRange');
const speedLabel = document.getElementById('speedLabel');
const clearButton = document.getElementById('clearBtn');

const NS = 'studocu-native-print';
const SCRIBD_URL = /^https:\/\/(?:[a-z0-9-]+\.)*scribd\.com\//i;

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

async function initialize() {
  [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = currentTab?.url || '';
  if (/^https?:\/\/(?:[^/]+\.)?studocu\.(?:com|vn)(?:\/|$)/i.test(url)) {
    site = 'studocu';
    document.getElementById('cookieHint').hidden = false;
    clearButton.hidden = false;
    clearButton.disabled = false;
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
  cancelButton.disabled = false;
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
    }
  } catch (error) {
    if (printAttempt !== attempt) return;
    setStatus(error.message || 'Could not prepare the page.', true);
    printButton.disabled = false;
    speedRange.disabled = false;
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
