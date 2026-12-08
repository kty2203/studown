# studown

studown is a Manifest V3 browser extension for Chrome and Firefox that prints or downloads documents as PDFs from Studocu, Scribd, and Google Drive.

## Features

- Prints Studocu and Scribd documents by scrolling through lazy-loaded pages, matching `@page` dimensions to each page, and opening the browser print dialog (`Print to PDF`). Clicking `Never mind` cancels the run and restores the original page.
- Lets you pick a scroll speed (Slow, Medium, Fast, or Very fast) for Studocu and Scribd.
- Clears `studocu.com` and `studocu.vn` cookies and reloads the tab.
- Exports Google Drive and Google Docs Viewer pages to an A4 PDF locally with bundled jsPDF, saved as `<title>.pdf`.

## Installation

### Chrome / Edge / Brave

1. Clone this repository or download and extract the ZIP:
   ```bash
   git clone https://github.com/kty2203/studown.git
   ```
2. Open Chrome (or Edge/Brave) and go to `chrome://extensions`.
3. Turn on Developer mode in the top-right corner.
4. Click Load unpacked and select the extracted `studown` folder.

### Firefox

1. Make a separate copy of the `studown` folder for Firefox. In that copy's `manifest.json`, replace `"service_worker": "background.js"` with `"scripts": ["background.js"]` inside `background`.
2. Open Firefox and go to `about:debugging#/runtime/this-firefox`.
3. Click Load Temporary Add-on… and select the edited `manifest.json`.
4. If needed, open `about:addons`, select studown, and grant site permissions under Permissions.

## Usage

1. Open a document on Studocu, Scribd, or Google Drive / Google Docs Viewer.
2. Click the studown icon on the browser toolbar.
3. On Studocu or Scribd, pick a scroll speed and click "Print to PDF" (or "Clear Studocu cookies & reload" on Studocu when needed).
4. On Google Drive, click "Download PDF" and wait for the `.pdf` download to finish.

## Disclaimer

For personal and educational use only.
