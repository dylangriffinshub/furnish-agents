// Drives the running app with Playwright and captures real screenshots for the README.
import { chromium } from 'playwright';

const BASE = process.env.BASE_URL || 'http://localhost:8787';
const OUT = 'docs/screenshots';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Use the system Google Chrome install (channel: 'chrome') rather than a bundled browser.
const browser = await chromium.launch({ channel: 'chrome' });
const ctx = await browser.newContext({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();

async function shot(name) {
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
  console.log(`captured ${name}`);
}

// 1. Login screen
await page.goto(BASE, { waitUntil: 'networkidle' });
await shot('01-login');

// Sign in as reviewer (seeded)
await page.fill('#email', 'rey@furnish.example');
await page.fill('#password', 'password123');
await page.click('#login button.primary');
await page.waitForSelector('#app:not(.hidden)');
await sleep(300);

// 2. Design chat — generate a real proposal
await page.click('nav button[data-view="design"]');
await page.waitForSelector('#d-room');
await page.click('#view-design button.primary'); // Generate proposal
// wait for either a proposal or a guardrail card
await page.waitForFunction(() => {
  const el = document.getElementById('d-result');
  return el && el.textContent && !el.textContent.includes('composing');
}, { timeout: 20000 });
await sleep(400);
await shot('02-design-proposal');

// 3. Review queue — ingest fixtures then show the queue
await page.click('nav button[data-view="review"]');
await page.waitForSelector('#r-list');
// intercept the alert from ingest()
page.once('dialog', (d) => d.accept());
await page.click('#view-review button.ghost'); // Ingest fixtures (first ghost button)
await sleep(2500); // let ingestion run
await page.click('nav button[data-view="review"]'); // re-render queue
await page.waitForFunction(() => {
  const el = document.getElementById('r-list');
  return el && !el.textContent.includes('loading');
}, { timeout: 20000 });
await sleep(500);
await shot('03-review-queue');

// 4. Project dashboard — ask a grounded question
await page.click('nav button[data-view="project"]');
await page.waitForSelector('#p-q');
await page.click('#view-project button.primary'); // Ask
await page.waitForFunction(() => {
  const el = document.getElementById('p-out');
  return el && el.textContent && el.textContent.trim().length > 0;
}, { timeout: 20000 });
await sleep(400);
await shot('04-project-dashboard');

await browser.close();
console.log('done');
