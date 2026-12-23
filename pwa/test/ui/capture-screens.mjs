// Screenshot every reachable screen at several viewports. Usage:
//   RELAY_PLAYWRIGHT_MODULE=... node pwa/test/ui/capture-screens.mjs <output-dir>
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { ACCESS_KEY, startFixture } from './fixture-server.mjs';
import { VIEWPORTS, launch, menu, toChats, toHome } from './lib.mjs';

const out = path.resolve(process.argv[2] || 'screens');
await mkdir(out, { recursive: true });
const browser = await launch();
const shot = (page, v, name) => page.screenshot({ path: path.join(out, `${name}-${v.name}.png`), fullPage: false });
// Sheets rise for 160 ms; capture them at rest.
const settle = (page) => page.waitForTimeout(260);
const main = await startFixture(), empty = await startFixture({ empty: true }), broken = await startFixture({ failWorkspaces: true }), keyed = await startFixture({ accessKey: true });
try {
  for (const v of VIEWPORTS) {
    const ctx = await browser.newContext({ viewport: { width: v.width, height: v.height }, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    // login (access-key boundary)
    await page.goto(`${keyed.base}/`); await page.waitForURL('**/login'); await shot(page, v, '01-login');
    // home states
    for (const [name, fixture] of [['03-home-empty', empty], ['04-home-error', broken]]) { await page.goto(fixture.base); await page.waitForTimeout(500); await shot(page, v, name); }
    await page.goto(main.base); await page.getByRole('button', { name: 'Open workspace' }).first().waitFor(); await page.waitForTimeout(300); await shot(page, v, '02-home');
    await page.locator('#health-strip').click(); await settle(page); await shot(page, v, '02-home-connection'); await page.locator('#close-connection').click();
    await page.locator('#search-workspaces').click(); await page.locator('#workspace-search').fill('note'); await shot(page, v, '02-home-search'); await page.locator('#close-workspace-search').click();
    await page.locator('#add-workspace').click(); await page.locator('#project-directories .directory-row').nth(1).waitFor(); await settle(page); await shot(page, v, '05-folder-picker');
    await page.locator('#show-folder-creator').click(); await shot(page, v, '06-folder-create'); await page.locator('#close-workspace-creator').click();
    await page.getByRole('button', { name: 'Open workspace' }).first().click(); await page.locator('#new-chat').waitFor(); await page.waitForTimeout(300);
    await shot(page, v, '07-workspace-chats');
    await page.locator('[data-opens-menu]:visible').click(); await settle(page); await shot(page, v, '07-workspace-menu'); await page.locator('#close-workspace-menu').click();
    await menu(page, 'changes-tab'); await page.locator('.change-row').first().waitFor(); await shot(page, v, '08-workspace-changes');
    await page.locator('.change-row').first().click(); await page.locator('#file-content').filter({ hasText: 'Hello' }).waitFor(); await shot(page, v, '09-diff-viewer'); await page.locator('#close-file').click();
    await menu(page, 'files-tab'); await page.getByRole('treeitem', { name: 'src' }).click(); await page.getByRole('treeitem', { name: 'app.js' }).waitFor(); await shot(page, v, '10-workspace-files');
    await page.getByRole('treeitem', { name: 'README.md' }).click(); await page.locator('#file-content').filter({ hasText: 'subtitle' }).waitFor(); await shot(page, v, '11-file-viewer'); await page.locator('#close-file').click();
    await toChats(page); await page.locator('#new-chat').click(); await page.locator('#prompt').waitFor(); await page.locator('#intro-options .option').first().waitFor(); await shot(page, v, '12-chat-new');
    await page.locator('#intro-options').getByRole('button', { name: 'Set up' }).click(); await settle(page); await shot(page, v, '12-provider-setup'); await page.locator('#close-provider-setup').click();
    await page.locator('#add-menu').click(); await settle(page); await shot(page, v, '13-add-menu'); await page.locator('#open-model-settings').click(); await settle(page); await shot(page, v, '14-model-settings'); await page.locator('#close-model-settings').click();
    await page.locator('#prompt').fill('please hold while working'); await page.getByRole('button', { name: 'Send message' }).click();
    await page.locator('#chat-status').filter({ hasText: 'Working on VM' }).waitFor({ timeout: 15000 }); await page.waitForTimeout(300); await shot(page, v, '15-chat-running');
    await menu(page, 'menu-preview'); await settle(page); await shot(page, v, '16-preview-dialog'); await page.locator('#close-preview').click();
    await menu(page, 'files-tab'); await shot(page, v, '16-running-elsewhere'); await page.locator('#return-task').click(); await page.locator('#chat-status').filter({ hasText: 'Working on VM' }).waitFor();
    main.finish('completed'); await page.locator('#chat-status').filter({ hasText: 'Completed' }).waitFor({ timeout: 15000 }); await page.locator('#review-changes').waitFor(); await shot(page, v, '17-chat-completed');
    await page.locator('#chat-switch').click(); await settle(page); await shot(page, v, '17-switcher'); await page.locator('#close-switcher').click();
    await menu(page, 'status-tab'); await page.locator('#status-body .status-card').first().waitFor(); await shot(page, v, '18-workspace-status');
    await toHome(page); await page.locator('#nav-settings').click(); await page.locator('#settings-body .setting-card').first().waitFor(); await page.waitForTimeout(400); await shot(page, v, '19-settings');
    await ctx.close();
  }
} finally { await browser.close(); for (const f of [main, empty, broken, keyed]) await f.close(); }
console.log(`screens written to ${out}`);
process.exit(0);
