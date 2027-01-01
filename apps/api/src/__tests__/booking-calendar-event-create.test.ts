import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const update = vi.fn();
const deleteEvent = vi.fn();
let bookingStatus = 'confirmed';
let failRecord = false;
let failOwnerName = false;
const refs: string[] = [];
const createEvent = vi.fn().mockResolvedValue({ id: 'google_evt1', originalId: 'evt1' });

vi.mock('../lib/adapter-factory.js', () => ({
  createAdapter: vi.fn(async () => ({ createEvent, deleteEvent })),
}));
vi.mock('../lib/token-store.js', () => ({
  listConnectedAccounts: vi.fn(async () => []),
  getRefreshToken: vi.fn(),
}));
vi.mock('../lib/booking-events.js', () => ({
  OVERLAP_LOOKBACK_MS: 0,
  getConfirmedBookingEventsForOwner: vi.fn(async () => []),
  hasOverlappingEvent: () => false,
}));
vi.mock('../lib/owner-display-name.js', () => ({ pickOwnerDisplayName: () => 'owner' }));

const link = {
  ownerUid: 'owner1',
  title: '打ち合わせ',
  status: 'active',
  durationMinutes: 60,
  accountIds: [],
  calendarIdsForAvailability: [],
  accountIdForEvent: 'google_acc1',
  calendarIdForEvent: 'cal1',
  availableDays: [0, 1, 2, 3, 4, 5, 6],
  rangeDays: 30,
  freeTimeOptions: { dayStartHour: 0, dayEndHour: 24 },
};

vi.mock('../lib/firebase-admin.js', () => {
  const query = { where: () => query, get: async () => ({ docs: [] }) };
  return {
    getDb: () => ({
      collection: (name: string) => ({
        where: query.where,
        doc: (id: string) => ({
          path: `${name}/${id}`,
          get: async () => {
            if (failOwnerName && name === 'users') throw new Error('unavailable');
            return { exists: true, id: 'link1', data: () => link };
          },
          collection: () => ({ doc: () => ({ get: async () => ({ data: () => undefined }) }) }),
          update,
        }),
      }),
      runTransaction: async (fn: (tx: unknown) => Promise<void>) =>
        fn({
          get: async (ref: { path?: string }) => {
            // 予約の作成 (query) ではなく、予定の記録 (document) の読み取り
            if (ref.path) {
              refs.push(ref.path);
              if (failRecord) throw new Error('unavailable');
            }
            return { docs: [], data: () => ({ status: bookingStatus }) };
          },
          set: vi.fn(),
          update,
        }),
    }),
  };
});

const { publicBookingRoutes } = await import('../routes/public-booking.js');

const book = () => {
  // 明日の 12:00 JST
  const slot = new Date(Date.now() + 24 * 60 * 60 * 1000);
  slot.setUTCHours(3, 0, 0, 0);

  return new Hono().route('/', publicBookingRoutes).request('/link1/book', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ guestName: 'guest', slotStart: slot.toISOString() }),
  });
};

describe('POST /:linkId/book の予定作成と書き込み先の記録', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bookingStatus = 'confirmed';
    failRecord = false;
    failOwnerName = false;
    refs.length = 0;
    // 通知は対象外 (連携アカウントがないためのログを抑える)
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('作成した予定の id と、書き込み先のアカウント・カレンダーを保存する', async () => {
    const res = await book();

    expect(res.status).toBe(201);
    await vi.waitFor(() =>
      expect(update).toHaveBeenCalledWith(expect.anything(), {
        calendarEventId: 'google_evt1',
        calendarEventAccountId: 'google_acc1',
        calendarEventCalendarId: 'cal1',
      }),
    );
    // 削除は記録の後に走るので、非同期処理を最後まで進めてから確認する
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deleteEvent).not.toHaveBeenCalled();
    const { booking } = (await res.json()) as { booking: { id: string } };
    expect(refs).toEqual([`bookings/${booking.id}`]);
  });

  it('予定の作成中にキャンセルされた場合は、作った予定を削除して記録しない', async () => {
    bookingStatus = 'cancelled_by_owner';

    await book();

    await vi.waitFor(() => expect(deleteEvent).toHaveBeenCalledWith('cal1', 'evt1'));
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    ['記録', () => (failRecord = true)],
    [
      'キャンセル後の削除',
      () => {
        bookingStatus = 'cancelled_by_owner';
        deleteEvent.mockRejectedValueOnce(new Error('boom'));
      },
    ],
  ])('%sに失敗した場合は、残った予定を特定できるログを出す', async (_name, arrange) => {
    arrange();

    await book();

    await vi.waitFor(() =>
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('account=google_acc1 calendar=cal1 event=evt1'),
        expect.any(Error),
      ),
    );
    // 記録がコミット済みの場合があるので、記録の失敗では削除しない
    expect(deleteEvent.mock.calls.length).toBe(_name === '記録' ? 0 : 1);
  });

  it('表示名が読めなくても、予定を記録してから 201 を返す', async () => {
    failOwnerName = true;

    const res = await book();

    expect(res.status).toBe(201);
    expect(update).toHaveBeenCalled();
  });

  it('予定の作成と記録が終わるまで応答を返さない', async () => {
    let finish!: (event: { id: string; originalId: string }) => void;
    createEvent.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    let responded = false;

    const pending = Promise.resolve(book()).then((res) => {
      responded = true;
      return res;
    });
    await vi.waitFor(() => expect(createEvent).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(responded).toBe(false);

    finish({ id: 'google_evt1', originalId: 'evt1' });
    expect((await pending).status).toBe(201);
    expect(update).toHaveBeenCalled();
  });

  it('作成が終わらなくても 8 秒で応答し、中断せずに後から記録する', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let finish!: (event: { id: string; originalId: string }) => void;
      createEvent.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));

      const pending = Promise.resolve(book());
      await vi.waitFor(() => expect(createEvent).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(7_000);
      // waitFor も偽の時計を少し進めるので、境界より手前で確認する
      expect(warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('account=google_acc1 calendar=cal1'),
      );

      expect((await pending).status).toBe(201);
      expect(update).not.toHaveBeenCalled();
      // 中断すると、作成済みなのに記録のない予定が残りうる
      expect(createEvent.mock.calls[0]).toHaveLength(2);

      finish({ id: 'google_evt1', originalId: 'evt1' });
      await vi.waitFor(() => expect(update).toHaveBeenCalled());
      await vi.waitFor(() =>
        expect(info).toHaveBeenCalledWith(expect.stringContaining('finished after the wait limit')),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('予定の作成に失敗しても予約は成立し、書き込み先をログに出す', async () => {
    createEvent.mockRejectedValueOnce(new Error('boom'));

    const res = await book();

    expect(res.status).toBe(201);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('account=google_acc1 calendar=cal1'),
      expect.any(Error),
    );
  });
});
