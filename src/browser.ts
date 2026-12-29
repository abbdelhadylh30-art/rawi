import type { BrowserContext, Page } from 'playwright';
import { dismissBannersInPage, warmupScrollInPage } from './discover.ts';
import { assertSafeUrl } from './guard.ts';
import type { DeviceProfile } from './types.ts';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
export const keyOf = (u: string) => u.split('#')[0].replace(/\/(\?.*)?$/, '$1');

export async function settle(page: Page): Promise<void> {
  await page.addStyleTag({ content: 'html{scroll-behavior:auto !important}' }).catch(() => {});
  await Promise.race([page.waitForLoadState('load'), sleep(10_000)]);
  await Promise.race([page.evaluate(() => document.fonts.ready.then(() => undefined)), sleep(3_000)]);
  await Promise.race([page.waitForLoadState('networkidle'), sleep(5_000)]);
}

/** Blocks every browser request to a private address unless the user opted in. */
export async function guardContext(context: BrowserContext, allowPrivate: boolean): Promise<void> {
  if (allowPrivate) return;
  await context.route('**/*', async (route) => {
    try {
      const url = new URL(route.request().url());
      if (url.protocol === 'http:' || url.protocol === 'https:') await assertSafeUrl(url);
      await route.continue();
    } catch {
      await route.abort('blockedbyclient');
    }
  });
}

export function contextOptions(profile: DeviceProfile, videoDir?: string) {
  return {
    viewport: profile.viewport,
    deviceScaleFactor: profile.deviceScaleFactor,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    userAgent: profile.userAgent,
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: 'light' as const,
    ...(videoDir ? { recordVideo: { dir: videoDir, size: profile.video } } : {}),
  };
}

/** Clicks consent "accept" buttons and closes newsletter popups, twice with a pause in between. */
export async function dismissOverlays(page: Page): Promise<string[]> {
  const clicked = await page.evaluate(dismissBannersInPage);
  if (clicked.length) await sleep(500);
  await page.evaluate(dismissBannersInPage);
  return clicked;
}

export async function triggerLazyContent(page: Page): Promise<void> {
  await page.evaluate(warmupScrollInPage);
  await sleep(600);
  await dismissOverlays(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(400);
}

export async function documentMetrics(page: Page): Promise<{ scrollHeight: number; scrollWidth: number; innerWidth: number }> {
  return page.evaluate(() => ({
    scrollHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0),
    scrollWidth: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0),
    innerWidth: window.innerWidth,
  }));
}
