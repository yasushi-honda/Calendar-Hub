import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const update = vi.fn();
const deleteEvent = vi.fn();
const createAdapter = vi.fn(async () => ({ deleteEvent }));
const createBlockEvent = vi.fn();
let bookingStatus = 'confirmed';
let failRecord = false;
let failOwnerName = false;

vi.mock('../lib/adapter-factory.js', () => ({ createAdapter }));
vi.mock('../lib/block-event.js', () => ({ createBlockEvent }));
vi.mock('../lib/google-booking-mirror.js', () => ({
  BookingMirrorError: class extends Error {},
  resolveScheduleId: vi.fn(),
  fetchAvailableSlots: vi.fn(async (_id: string, startUnix: number) => [
    { startUnix, durationMinutes: 30 },
  ]),
}));
vi.mock('../lib/token-store.js', () => ({
  listConnectedAccounts: vi.fn(async () => []),
  getRefreshToken: vi.fn(),
}));
vi.mock('../lib/booking-events.js', () => ({
  OVERLAP_LOOKBACK_MS: 0,
  getConfirmedBookingEventsForOwner: vi.fn(async () => []),
  excludeOverlappingSlots: (slots: unknown) => slots,
}));
vi.mock('../lib/owner-display-name.js', () => ({ pickOwnerDisplayName: () => 'owner' }));

const link = {
  ownerUid: 'owner1',
  title: '打ち合わせ',
  status: 'active',
  scheduleId: 'schedule1',
  notificationEmail: 'owner@example.com',
  autoCreateBlockEvent: true,
  blockAccountId: 'google_blk',
  blockCalendarId: 'blk-cal',
};

vi.mock('../lib/firebase-admin.js', () => {
  const query = { where: () => query, get: async () => ({ docs: [] }) };
  return {
    getDb: () => ({
      collection: (name: string) => ({
        where: query.where,
        doc: (id: string) => ({
          path: id,
          get: async () => {
            if (failOwnerName && name === 'users') throw new Error('unavailable');
            return { exists: true, id: 'link1', data: () => link };
          },
          collection: () => ({ doc: () => ({ get: async () => ({ data: () => undefined }) }) }),
          update,
        }),
      }),
      runTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          get: async (ref: { path?: string }) => {
            if (ref.path && failRecord) throw new Error('unavailable');
            return { docs: [], data: () => ({ status: bookingStatus }) };
          },
          set: vi.fn(),
          update,
        }),
    }),
  };
});

const { publicBookingMirrorRoutes } = await import('../routes/public-booking-mirror.js');

const book = () => {
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  start.setUTCHours(3, 0, 0, 0);
  const end = new Date(start.getTime() + 30 * 60 * 1000);

  return new Hono().route('/', publicBookingMirrorRoutes).request('/link1/book', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      guestName: 'guest',
      slotStart: start.toISOString(),
      slotEnd: end.toISOString(),
    }),
  });
};

describe('予約ミラーの「予定あり」の記録', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bookingStatus = 'confirmed';
    failRecord = false;
    failOwnerName = false;
    createBlockEvent.mockResolvedValue({ status: 'created', eventId: 'blk1' });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('予約が有効なら、作成結果と書き込み先を記録する', async () => {
    const res = await book();

    expect(res.status).toBe(201);
    expect(update).toHaveBeenCalledWith(expect.anything(), {
      blockEventStatus: 'created',
      blockEventId: 'blk1',
      blockCalendarId: 'blk-cal',
      blockAccountId: 'google_blk',
    });
    expect(deleteEvent).not.toHaveBeenCalled();
  });

  it.each(['created', 'created_unverified'])(
    '作成中にキャンセルされたら、%s の予定を削除して記録しない',
    async (status) => {
      createBlockEvent.mockResolvedValue({ status, eventId: 'blk1' });
      bookingStatus = 'cancelled_by_owner';

      await book();

      expect(deleteEvent).toHaveBeenCalledWith('blk-cal', 'blk1');
      expect(update).not.toHaveBeenCalled();
      // 削除のために認証をやり直すと、そこで失敗して予定が残りうる
      expect(createAdapter).toHaveBeenCalledTimes(1);
    },
  );

  it('予約が有効で作成に失敗した場合は、失敗を記録する', async () => {
    createBlockEvent.mockResolvedValue({ status: 'failed', error: 'boom' });

    await book();

    expect(update).toHaveBeenCalledWith(expect.anything(), {
      blockEventStatus: 'failed',
      blockEventId: null,
      blockCalendarId: 'blk-cal',
      blockAccountId: 'google_blk',
      blockEventError: 'boom',
    });
    expect(deleteEvent).not.toHaveBeenCalled();
  });

  it('表示名が読めなくても、予定を記録してから 201 を返す', async () => {
    failOwnerName = true;

    const res = await book();

    expect(res.status).toBe(201);
    expect(update).toHaveBeenCalled();
  });

  it('作成に失敗していれば、キャンセル済みでも削除しない', async () => {
    createBlockEvent.mockResolvedValue({ status: 'failed', error: 'boom' });
    bookingStatus = 'cancelled_by_owner';

    await book();

    expect(deleteEvent).not.toHaveBeenCalled();
    // キャンセル済みだと記録に残らないので、失敗理由はログに出す
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('error=boom'));
  });

  it('失敗しても id があれば、取消に備えて記録する', async () => {
    createBlockEvent.mockResolvedValue({ status: 'failed', error: 'timeout', eventId: 'blk1' });

    await book();

    expect(update).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ blockEventStatus: 'failed', blockEventId: 'blk1' }),
    );
    expect(deleteEvent).not.toHaveBeenCalled();
  });

  it('失敗でも id があれば、作成中にキャンセルされた予定を削除する', async () => {
    createBlockEvent.mockResolvedValue({ status: 'failed', error: 'timeout', eventId: 'blk1' });
    bookingStatus = 'cancelled_by_owner';

    await book();

    expect(deleteEvent).toHaveBeenCalledWith('blk-cal', 'blk1');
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

    const res = await book();

    expect(res.status).toBe(201);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('account=google_blk calendar=blk-cal event=blk1'),
      expect.any(Error),
    );
    expect(deleteEvent).toHaveBeenCalledTimes(_name === '記録' ? 0 : 1);
  });
});
