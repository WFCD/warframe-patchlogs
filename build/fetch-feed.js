import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { chromium } from 'playwright-core';

import feedUrl from './feed-url.js';

const outFile = process.env.FORUM_FEED_FILE;
const headed = process.env.FEED_HEADED === '1';
const waitMs = Number(process.env.FEED_WAIT_MS || 60000);

/**
 * True when the body is the forum RSS document.
 * @param {string} body response text
 * @returns {boolean} whether body is the update-notes feed
 */
function isRssFeed(body) {
  return typeof body === 'string' && /<rss[\s>]/i.test(body) && /<item[\s>]/i.test(body);
}

/**
 * Collapse whitespace for a short failure log line.
 * @param {string} text raw body or title
 * @returns {string} single-line snippet
 */
function snippet(text) {
  return (text || '').replace(/\s+/g, ' ').slice(0, 160);
}

/**
 * Fetch the feed from inside the page so the request uses Chromium's cookies.
 * @param {Object} page open Playwright page
 * @returns {Promise<Object>} status and body from the in-page fetch
 */
async function pullFeed(page) {
  try {
    return await page.evaluate(async (url) => {
      const res = await fetch(url, {
        credentials: 'include',
        headers: { accept: 'application/rss+xml, application/xml, text/xml, */*' },
      });
      return { status: res.status, text: await res.text() };
    }, feedUrl);
  } catch (err) {
    return { status: 0, text: String(err) };
  }
}

/**
 * Open the feed in Chromium, wait out the Cloudflare challenge, write RSS.
 * In-page fetch uses the browser TLS stack and the clearance cookie.
 * @returns {Promise<void>}
 */
async function main() {
  if (!outFile) {
    throw new Error('FORUM_FEED_FILE is required');
  }

  const args = ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage'];
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    args.push('--no-sandbox', '--disable-setuid-sandbox');
  }

  const browser = await chromium.launch({ headless: !headed, args });
  let xml = '';
  let sniffed = '';
  let lastStatus = 0;
  let lastTitle = '';
  let lastBody = '';

  try {
    const context = await browser.newContext({
      locale: 'en-US',
      viewport: { width: 1366, height: 768 },
      timezoneId: 'America/Chicago',
    });
    await context.addInitScript(
      'Object.defineProperty(navigator, "webdriver", { get: function () { return undefined; } });'
    );

    const page = await context.newPage();
    page.on('response', async (response) => {
      try {
        if (!response.url().includes('pc-update-notes.xml')) return;
        if (response.status() !== 200) return;
        const type = response.headers()['content-type'] || '';
        if (!/xml|rss/i.test(type)) return;
        const text = await response.text();
        if (isRssFeed(text)) sniffed = text;
      } catch {
        // Body can only be read once, or the request is already gone.
      }
    });

    await page.goto(feedUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

    const started = Date.now();
    const deadline = started + waitMs;
    let reloaded = false;

    while (!xml && Date.now() < deadline) {
      if (sniffed) {
        xml = sniffed;
        break;
      }

      const title = await page.title().catch(() => '');
      if (title) lastTitle = title;
      const pulled = await pullFeed(page);
      lastStatus = pulled.status;
      lastBody = pulled.text;
      if (pulled.status === 200 && isRssFeed(pulled.text)) {
        xml = pulled.text;
        break;
      }

      if (!reloaded && /just a moment/i.test(lastTitle) && Date.now() > started + 20000) {
        reloaded = true;
        // Challenge script sometimes sets the clearance cookie and waits for a reload.
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      }

      await new Promise((done) => {
        setTimeout(done, 2000);
      });
    }

    if (!xml) {
      const shot = outFile.replace(/\.xml$/, '-fail.png');
      await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
      throw new Error(
        `Browser feed fetch failed status=${lastStatus} title=${JSON.stringify(lastTitle)} ` +
          `body=${JSON.stringify(snippet(lastBody))} shot=${shot}`
      );
    }
  } finally {
    await browser.close();
  }

  await writeFile(outFile, xml);
  console.log(`Wrote forum feed (${xml.length} bytes) to ${outFile}`);
}

/**
 * Mocha loads every js path lint-staged appends to `npm test`. Only launch
 * the browser when this file is the node entrypoint.
 * @returns {boolean} whether this process was started as `node build/fetch-feed.js`
 */
function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
