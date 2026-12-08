async function clearCookiesOldLogic(storeId, tabId) {
  if (!storeId && tabId !== undefined) {
    const stores = await chrome.cookies.getAllCookieStores();
    storeId = stores.find(s => s.tabIds.includes(tabId))?.id;
  }
  if (!storeId) throw new Error('Could not identify the cookie store for this tab.');
  const base = { partitionKey: {}, storeId };
  const allCookies = (await Promise.all([
    chrome.cookies.getAll({ ...base, domain: 'studocu.com' }),
    chrome.cookies.getAll({ ...base, domain: 'studocu.vn' })
  ])).flat();
  let count = 0;
  let failed = 0;

  for (const cookie of allCookies) {
    const cleanDomain = cookie.domain.replace(/^\./, '');
    const protocol = cookie.secure ? 'https:' : 'http:';
    const url = `${protocol}//${cleanDomain}${cookie.path}`;

    const details = {
      url,
      name: cookie.name,
      storeId: cookie.storeId
    };

    if (cookie.partitionKey) {
      details.partitionKey = cookie.partitionKey;
    }

    if (cookie.firstPartyDomain) {
      details.firstPartyDomain = cookie.firstPartyDomain;
    }

    try {
      const removed = await chrome.cookies.remove(details);
      if (removed) count++;
      else failed++;
    } catch (error) {
      failed++;
      console.warn('Could not clear cookie:', cookie.name, error);
    }
  }

  return { count, failed };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'CLEAR_COOKIES_OLD_LOGIC') {
    clearCookiesOldLogic(message.storeId, message.tabId)
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
});
