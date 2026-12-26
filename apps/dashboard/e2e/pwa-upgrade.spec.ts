import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { dashboardBuild } from './shared-build.mjs';

const dashboardRoot = fileURLToPath(new URL('..', import.meta.url));
const legacyRoot = join(dashboardRoot, 'e2e/fixtures/legacy-pwa');
const { root: currentRoot, version: buildVersion } = dashboardBuild('.dist-pwa-e2e', 'pwa-upgrade-e2e');

const contentTypes: Record<string, string> = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

let serveCurrentBuild = false;
let server: Server;
let origin: string;
const requestPaths: string[] = [];
const workbenchPaths = [
  '/workbench/overview',
  '/workbench/inbox',
  '/workbench/tasks',
  '/workbench/activity',
  '/workbench/projections',
] as const;

function safePath(root: string, requestPath: string): string {
  const relativePath = normalize(decodeURIComponent(requestPath)).replace(/^(\.\.[/\\])+/, '');
  return join(root, relativePath);
}

async function readResponseFile(root: string, requestPath: string, spaFallback: boolean) {
  const pathname = requestPath === '/' ? '/index.html' : requestPath;
  try {
    return { filePath: safePath(root, pathname), body: await readFile(safePath(root, pathname)) };
  } catch {
    if (!spaFallback || extname(pathname)) return null;
    const filePath = join(root, 'index.html');
    return { filePath, body: await readFile(filePath) };
  }
}

test.beforeAll(async () => {
  server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    requestPaths.push(url.pathname);
    const root = serveCurrentBuild ? currentRoot : legacyRoot;
    const file = await readResponseFile(root, url.pathname, serveCurrentBuild);

    if (!file) {
      response.writeHead(404).end('Not found');
      return;
    }

    response.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Type': contentTypes[extname(file.filePath)] ?? 'application/octet-stream',
      'Service-Worker-Allowed': '/',
    });
    response.end(file.body);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('PWA E2E server failed to bind');
  origin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

// 旧版 controllerchange 会触发首次 reload。必须等这个真实导航结束，
// 再开始升级场景；仅 controller !== null 会在 reload 开始前就满足。
async function waitForLegacyReload(page: import('@playwright/test').Page) {
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null
    && Number(sessionStorage.getItem('legacy-page-loads')) >= 2);
  await expect(page.getByTestId('legacy-home')).toBeVisible();
  await page.waitForLoadState('load');
}

async function expectWorkbenchReady(page: import('@playwright/test').Page, targetPath: string) {
  await expect(page).toHaveURL(url => url.pathname === targetPath);
  const ready = targetPath.endsWith('/overview') ? page.getByTestId('owner-cockpit')
    : targetPath.endsWith('/inbox') ? page.getByText('Capture 收件箱', { exact: true })
    : targetPath.endsWith('/tasks') ? page.getByRole('textbox', { name: '搜索 Task...' })
    : page.getByRole('heading', { name: targetPath.endsWith('/activity') ? 'Activity' : 'Projections', exact: true });
  await expect(ready).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
  await expect.poll(() => page.evaluate(() => caches.has('legacy-navigation-cache'))).toBe(false);
}

test('旧版 catch-all Service Worker 升级后保留 Workbench 深层路由', async ({ page }) => {
  await page.goto(origin);
  await waitForLegacyReload(page);

  const legacyCaches = await page.evaluate(() => caches.keys());
  expect(legacyCaches).toContain('legacy-navigation-cache');

  await page.evaluate(() => sessionStorage.setItem('legacy-page-loads', '0'));
  serveCurrentBuild = true;

  await page.goto(`${origin}/workbench/tasks`);
  await expect.poll(() => requestPaths.filter((path) => path === '/sw.js').length).toBeGreaterThan(1);
  await expect(page.getByRole('textbox', { name: '搜索 Task...' })).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(1_000);

  expect(new URL(page.url()).pathname).toBe('/workbench/tasks');
  expect(await page.evaluate(() => localStorage.getItem('app-cache-version'))).toBe(buildVersion);
  expect(await page.evaluate(() => caches.has('legacy-navigation-cache'))).toBe(false);
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
  expect(requestPaths.filter((path) => path === '/workbench/tasks')).toHaveLength(1);
  expect(await page.evaluate(() => sessionStorage.getItem('legacy-page-loads'))).toBe('1');
});

for (const targetPath of workbenchPaths) {
  test(`隐私存储受限时升级旧 Service Worker 仍保留 ${targetPath}`, async ({ browser }) => {
    test.setTimeout(90_000);
    serveCurrentBuild = false;
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.addInitScript(() => {
      const originalGetItem = Storage.prototype.getItem;
      Storage.prototype.getItem = function getItem(key: string) {
        if (location.pathname.startsWith('/workbench')) {
          throw new DOMException('Storage is unavailable in private mode', 'SecurityError');
        }
        return originalGetItem.call(this, key);
      };
    });

    await page.goto(origin);
    await waitForLegacyReload(page);
    serveCurrentBuild = true;

    await page.goto(`${origin}${targetPath}`);
    // 隐私限制会使旧legacy.js在安装controllerchange监听前停止；沿用原场景的显式刷新，
    // 先等真实新SW激活并清除旧导航缓存，再刷新加载当前bundle。
    await expect.poll(() => page.evaluate(() => caches.has('legacy-navigation-cache')), { timeout: 20_000 }).toBe(false);
    await expect(page).toHaveURL(url => url.pathname === targetPath);

    await page.reload();
    await expectWorkbenchReady(page, targetPath);

    await context.close();
  });
}

for (const viewport of [
  { width: 1440, height: 1000 },
  { width: 390, height: 844 },
  { width: 320, height: 740 },
]) {
  test(`首页运行诊断及三类导航在 ${viewport.width}px 视口完整可用`, async ({ page }) => {
    serveCurrentBuild = true;
    await page.setViewportSize(viewport);
    await page.route('**/api/**', route => route.fulfill({
      status: 503, contentType: 'application/json', body: '{"error":"首页布局验收：数据服务隔离"}',
    }));

    await page.goto(origin);
    await expect(page).toHaveURL(/\/system$/);
    const nav = page.locator('aside nav');
    const labels = ['运行与诊断', 'AI 管理', '机器资源'];
    // 默认收起侧栏仍能通过三个功能按钮进入；手机保持内容区域可用。
    await expect(nav.getByRole('button')).toHaveCount(3);
    for (const label of labels) {
      const entry = nav.getByRole('button', { name: label, exact: true });
      await expect(entry).toBeVisible();
      const box = (await entry.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    }
    await expect(nav.getByRole('button', { name: '交代事情', exact: true })).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: '交办内容' })).toHaveCount(0);
    const main = page.locator('main');
    await expect(main).toBeVisible();
    await expect(page.getByRole('heading', { name: '运行健康', exact: true })).toBeVisible();
    await expect(main.getByRole('button', { name: '运行健康', exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);

    await page.getByTitle('展开侧边栏').click();
    for (const label of labels) await expect(nav.getByRole('link', { name: label, exact: true })).toBeVisible();
    await expect(nav.locator('a[href="/workbench/inbox"], a[href="/cecelia/chat"]')).toHaveCount(0);
    await page.getByTitle('收起侧边栏').click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
  });
}

for (const viewport of [
  { width: 1440, height: 1000 },
  { width: 390, height: 844 },
  { width: 320, height: 740 },
]) {
  test(`收件箱记录在 ${viewport.width}px 视口中可输入且提交按钮完整可见`, async ({ page }) => {
    serveCurrentBuild = true;
    await page.setViewportSize(viewport);
    const requests: string[] = [];
    await page.route('**/api/**', route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === '/api/brain/task-intake' || route.request().method() === 'POST') requests.push(pathname);
      if (pathname === '/api/brain/captures' && route.request().method() === 'POST') {
        return route.fulfill({ status: 201, json: { id: 'b73a7e69-5b08-460f-a290-8f8371403ac8' } });
      }
      if (pathname === '/api/brain/captures' || pathname === '/api/brain/initiatives') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{"items":[]}' });
      }
      return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"首页布局验收：数据服务隔离"}' });
    });

    await page.goto(`${origin}/workbench/inbox`);
    await expect(page).toHaveURL(/\/workbench\/inbox$/);
    const input = page.getByRole('textbox', { name: '记录内容' });
    const submit = page.getByRole('button', { name: '保存记录' });
    await expect(input).toBeVisible();
    await expect(page.getByText(/交办台|交给 AI 办|提交交办/)).toHaveCount(0);
    await input.fill('检查收件箱输入区在不同设备上的布局');
    await expect(submit).toBeEnabled();
    await page.locator('main').evaluate(async main => {
      const animations = main.getAnimations({ subtree: true })
        .filter(animation => animation.effect?.getTiming().iterations !== Infinity);
      await Promise.all(animations.map(animation => animation.finished.catch(() => {})));
    });

    const inputBox = (await input.boundingBox())!;
    const submitBox = (await submit.boundingBox())!;
    const mainBox = (await page.locator('main').boundingBox())!;
    const inputAreaBox = (await input.locator('..').boundingBox())!;
    expect(inputBox.width, '输入框应使用记录输入面的主要可用宽度').toBeGreaterThanOrEqual(Math.max(160, inputAreaBox.width * 0.6));
    expect(inputBox.height, '输入框应便于手机触控').toBeGreaterThanOrEqual(44);
    expect(submitBox.width).toBeGreaterThanOrEqual(64);
    expect(submitBox.height).toBeGreaterThanOrEqual(44);

    for (const box of [inputBox, submitBox]) {
      expect(box.x).toBeGreaterThanOrEqual(mainBox.x);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
    }
    expect(
      inputBox.x + inputBox.width <= submitBox.x || inputBox.y + inputBox.height <= submitBox.y,
      '输入框与提交按钮不能重叠',
    ).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);
    await submit.click();
    await expect(page.getByText('记录编号：b73a7e69-5b08-460f-a290-8f8371403ac8')).toBeVisible();
    expect(requests).toEqual(['/api/brain/captures']);
  });
}
