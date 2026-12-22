import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// RELAY_PLAYWRIGHT_MODULE wins; the sprint host's npx install is only a convenience default.
const DEFAULT_PLAYWRIGHT = '/home/apooravmalik/.npm/_npx/13ab0715f9f30c2e/node_modules/playwright/index.mjs';
if (!process.env.RELAY_PLAYWRIGHT_MODULE && existsSync(DEFAULT_PLAYWRIGHT)) process.env.RELAY_PLAYWRIGHT_MODULE = DEFAULT_PLAYWRIGHT;

export const VIEWPORTS = [{ name: '360', width: 360, height: 740 }, { name: '390', width: 390, height: 844 }, { name: '393', width: 393, height: 852 }, { name: '430', width: 430, height: 932 }, { name: 'desktop', width: 1280, height: 800 }];

export async function launch() {
  if (!process.env.RELAY_PLAYWRIGHT_MODULE) throw new Error('Set RELAY_PLAYWRIGHT_MODULE to an externally installed Playwright module.');
  const { chromium } = await import(pathToFileURL(process.env.RELAY_PLAYWRIGHT_MODULE));
  return chromium.launch({ headless: true, ...(process.env.RELAY_E2E_BROWSER_EXECUTABLE ? { executablePath: process.env.RELAY_E2E_BROWSER_EXECUTABLE } : {}), args: ['--no-sandbox'] });
}

export async function overflow(page) {
  return page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, bodyScroll: document.body.scrollWidth }));
}
