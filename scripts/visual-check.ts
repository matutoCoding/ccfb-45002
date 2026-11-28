/**
 * Visual verification: drive headless Chromium through the full flow and capture
 * screenshots of every page, including the WebGL replay. Uses playwright-core
 * with the locally installed Chromium (no MCP needed).
 */
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';

// Resolve the Chromium binary: env override, else the standard Playwright cache
// location, else let playwright-core search. Run `npm run dev` first.
const BASE = process.env.APP_URL ?? 'http://localhost:5173';
const EXE = process.env.CHROME_PATH;
const OUT = 'shots';
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
  executablePath: EXE,
  headless: true,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors: string[] = [];
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + e.message));

async function shot(name: string) {
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
  console.log('shot', name);
}

await page.goto(BASE, { waitUntil: 'networkidle' });
await page.waitForTimeout(800);
await shot('01-records');

// Generate test data
await page.getByText(/生成 \d+ 拍/).first().click();
// The records page shows a busy state; wait for the session to open on solve page.
await page.waitForTimeout(1500);
await shot('02-after-generate');

// Now on solve page (auto-navigated). Click 开始解算
const solveBtn = page.getByText(/开始解算|重新解算/).first();
if (await solveBtn.count()) {
  await solveBtn.click();
  // reconstruction runs in the worker; wait for the result table
  await page.waitForSelector('text=解算拍数', { timeout: 120000 }).catch(() => {});
  await page.waitForTimeout(800);
  await shot('03-solve');
}

// Replay page
await page.getByText('落点回放').first().click();
await page.waitForTimeout(2500);
await shot('04-replay');

// Top view
await page.getByText('俯视').first().click().catch(() => {});
await page.waitForTimeout(1000);
await shot('05-replay-top');

// Zoom landing
await page.getByText('压线特写').first().click().catch(() => {});
await page.waitForTimeout(1200);
await shot('06-replay-zoom');

// Stats
await page.getByText('球员统计').first().click();
await page.waitForTimeout(1200);
await shot('07-stats');

// Calibration
await page.getByText('相机标定').first().click();
await page.waitForTimeout(1200);
await shot('08-calibration');

// Settings
await page.getByText('设置').first().click();
await page.waitForTimeout(600);
await shot('09-settings');

// Light theme
await page.getByText('浅色').first().click().catch(() => {});
await page.waitForTimeout(400);
await shot('10-light');

console.log('\n=== console errors (' + errors.length + ') ===');
for (const e of errors.slice(0, 30)) console.log(e);
await browser.close();
