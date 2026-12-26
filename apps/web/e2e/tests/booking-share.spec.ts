import { test, expect } from '@playwright/test';
import { clearAllCollections, seedStandardLinkAndOwner } from '../fixtures/seed';

test.describe('予約ページの共有ボタン', () => {
  test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

  test.beforeEach(async () => {
    await clearAllCollections();
  });

  test('PC ではボタン 1 回で公開ページの URL がコピーされる', async ({ page }) => {
    const { linkId } = await seedStandardLinkAndOwner('share-copy');
    await page.goto(`/book/${linkId}?utm=x`);

    const button = page.getByTestId('share-button');
    await button.click({ timeout: 60_000 });

    await expect(button).toContainText('URLをコピーしました');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(`${new URL(page.url()).origin}/book/${linkId}`);
  });
});

test.describe('予約ページの共有ボタン (タッチ端末)', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test.beforeEach(async () => {
    await clearAllCollections();
  });

  test('ボタンを押すと共有メニューに公開ページの URL が渡る', async ({ page }) => {
    await page.addInitScript(() => {
      navigator.share = async (data) => {
        (window as unknown as { shared: unknown }).shared = data;
      };
    });
    const { linkId } = await seedStandardLinkAndOwner('share-sheet');
    await page.goto(`/book/${linkId}`);

    await page.getByTestId('share-button').click({ timeout: 60_000 });

    const shared = await page.evaluate(() => (window as unknown as { shared: unknown }).shared);
    expect(shared).toMatchObject({ url: `${new URL(page.url()).origin}/book/${linkId}` });
  });
});
