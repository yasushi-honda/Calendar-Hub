import { test, expect } from '@playwright/test';
import {
  API_BASE,
  clearAllCollections,
  getBookings,
  seedStandardLinkAndOwner,
} from '../fixtures/seed';

test.describe('AC-E2E-3: バリデーション (営業時間外/過去/欠損)', () => {
  test.beforeEach(async () => {
    await clearAllCollections();
  });

  test('営業時間外の slot を POST → 400', async ({ request }) => {
    const { linkId, ownerUid } = await seedStandardLinkAndOwner('outsidehours');

    // UTC 19:00 = JST 翌日 04:00、リンクの dayStartHour=8 より早い枠
    const target = new Date();
    target.setUTCDate(target.getUTCDate() + 1);
    target.setUTCHours(19, 0, 0, 0);

    const res = await request.post(`${API_BASE}/api/public/booking/${linkId}/book`, {
      data: {
        slotStart: target.toISOString(),
        guestName: 'Out of hours',
      },
    });

    expect(res.status()).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/outside available hours/i);

    const bookings = await getBookings(ownerUid);
    expect(bookings).toHaveLength(0);
  });

  for (const { name, daysAhead, utcHour, utcMinute } of [
    { name: '公開日数より先', daysAhead: 40, utcHour: 5, utcMinute: 0 }, // 14:00 JST
    { name: '営業終了をまたぐ', daysAhead: 1, utcHour: 13, utcMinute: 30 }, // 22:30 JST (終了 23:00)
  ]) {
    test(`${name} slot を POST → 400`, async ({ request }) => {
      const { linkId, ownerUid } = await seedStandardLinkAndOwner('window');

      const target = new Date();
      target.setUTCDate(target.getUTCDate() + daysAhead);
      target.setUTCHours(utcHour, utcMinute, 0, 0);

      const res = await request.post(`${API_BASE}/api/public/booking/${linkId}/book`, {
        data: { slotStart: target.toISOString(), guestName: name },
      });

      expect(res.status()).toBe(400);
      expect((await res.json()).error).toMatch(/outside available hours/i);
      expect(await getBookings(ownerUid)).toHaveLength(0);
    });
  }

  test('締切 (30分前) を過ぎた slot を POST → 409', async ({ request }) => {
    // 終日受け付けるリンクにして、実行時刻によらず締切だけで拒否されるようにする
    const { linkId, ownerUid } = await seedStandardLinkAndOwner('too-soon', {
      freeTimeOptions: { dayStartHour: 0, dayEndHour: 24 },
    });

    const res = await request.post(`${API_BASE}/api/public/booking/${linkId}/book`, {
      data: { slotStart: new Date(Date.now() + 10 * 60_000).toISOString(), guestName: 'Soon' },
    });

    expect(res.status()).toBe(409);
    expect(await getBookings(ownerUid)).toHaveLength(0);
  });

  test('?date= で公開日数より先を指定しても、枠を返さない', async ({ request }) => {
    const { linkId } = await seedStandardLinkAndOwner('window-slots');
    const slotsAfter = async (days: number) => {
      const date = new Date(Date.now() + days * 24 * 60 * 60_000).toISOString().slice(0, 10);
      const res = await request.get(`${API_BASE}/api/public/booking/${linkId}/slots?date=${date}`);
      expect(res.status()).toBe(200);
      return (await res.json()).slots;
    };

    expect(await slotsAfter(1)).not.toHaveLength(0);
    expect(await slotsAfter(40)).toHaveLength(0);
  });

  test('guestName 欠損 → 400', async ({ request }) => {
    const { linkId } = await seedStandardLinkAndOwner('missing-name');

    const target = new Date();
    target.setUTCDate(target.getUTCDate() + 1);
    target.setUTCHours(5, 0, 0, 0); // 14:00 JST

    const res = await request.post(`${API_BASE}/api/public/booking/${linkId}/book`, {
      data: { slotStart: target.toISOString() },
    });

    expect(res.status()).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/guestName is required/i);
  });

  test('過去の slot → 400', async ({ request }) => {
    const { linkId } = await seedStandardLinkAndOwner('past');

    const past = new Date();
    past.setUTCDate(past.getUTCDate() - 1); // 昨日

    const res = await request.post(`${API_BASE}/api/public/booking/${linkId}/book`, {
      data: { slotStart: past.toISOString(), guestName: 'Past' },
    });

    expect(res.status()).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/past/i);
  });
});
