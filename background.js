/*
 * Clear cookies for both supported Studocu domains.
 */
async function clearCookiesOldLogic() {
  const allCookies = (await Promise.all([
    chrome.cookies.getAll({ domain: 'studocu.com' }),
    chrome.cookies.getAll({ domain: 'studocu.vn' })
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

/*
 * Nhận lệnh từ popup
 */
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'CLEAR_COOKIES_OLD_LOGIC') {
    clearCookiesOldLogic()
      .then(result => sendResponse({ ok: true, ...result }))
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true; // Giữ kênh message bất đồng bộ
  }
});
