import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// RELAY_PLAYWRIGHT_MODULE wins; the sprint host's npx install is only a convenience default.
const DEFAULT_PLAYWRIGHT = '/home/apooravmalik/.npm/_npx/13ab0715f9f30c2e/node_modules/playwright/index.mjs';
if (!process.env.RELAY_PLAYWRIGHT_MODULE && existsSync(DEFAULT_PLAYWRIGHT)) process.env.RELAY_PLAYWRIGHT_MODULE = DEFAULT_PLAYWRIGHT;

export const VIEWPORTS = [{ name: '320', width: 320, height: 640 }, { name: '360', width: 360, height: 740 }, { name: '390', width: 390, height: 844 }, { name: '393', width: 393, height: 852 }, { name: '430', width: 430, height: 932 }, { name: 'desktop', width: 1280, height: 800 }];

export async function launch() {
  if (!process.env.RELAY_PLAYWRIGHT_MODULE) throw new Error('Set RELAY_PLAYWRIGHT_MODULE to an externally installed Playwright module.');
  const { chromium } = await import(pathToFileURL(process.env.RELAY_PLAYWRIGHT_MODULE));
  return chromium.launch({ headless: true, ...(process.env.RELAY_E2E_BROWSER_EXECUTABLE ? { executablePath: process.env.RELAY_E2E_BROWSER_EXECUTABLE } : {}), args: ['--no-sandbox'] });
}

export async function overflow(page) {
  return page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, bodyScroll: document.body.scrollWidth }));
}

// Views and chat actions live in the overflow menu of the open header, so tests reach them the way a person does.
export async function menu(page, item) {
  await page.locator('[data-opens-menu]:visible').click();
  await page.locator(`#workspace-menu #${item}`).click();
}
// The phone has back buttons; the desktop rail offers the same two destinations.
const press = async (page, phone, rail) => { const back = page.locator(phone); await (await back.isVisible() ? back : page.locator(rail)).click(); };
export async function toChats(page) {
  if (await page.locator('#panel-back').isVisible()) await page.locator('#panel-back').click();
  if (await page.locator('#chat-panel').isVisible()) await press(page, '#back-to-chats', '#rail-chats');
  await page.locator('#new-chat').waitFor();
}
export async function toHome(page) { await toChats(page); await press(page, '#back-home', '#rail-home'); await page.locator('#workspace-list').waitFor(); }
