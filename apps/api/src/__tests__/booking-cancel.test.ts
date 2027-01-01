import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const deleteEvent = vi.fn();
const createAdapter = vi.fn();
const update = vi.fn();
let booking: Record<string, unknown>;
let link: Record<string, unknown> | undefined;
let failReread = false;
let bookingReads = 0;
const refs = new Set<string>();

vi.mock('../lib/adapter-factory.js', () => ({ createAdapter }));
vi.mock('../middleware/auth.js', () => ({
  requireAuth: async (
    c: { set: (key: string, value: unknown) => void },
    next: () => Promise<void>,
  ) => {
    c.set('user', { uid: 'owner1' });
    await next();
  },
}));
vi.mock('../lib/firebase-admin.js', () => ({
  getDb: () => ({
    collection: (name: string) => ({
      doc: (id: string) => ({
        get: async () => {
          refs.add(`${name}/${id}`);
          if (name === 'bookings' && ++bookingReads > 1 && failReread)
            throw new Error('unavailable');
          const data = name === 'bookings' ? booking : link;
          return { exists: data !== undefined, data: () => data };
        },
        update,
      }),
    }),
  }),
}));

const { bookingLinkRoutes } = await import('../routes/booking-links.js');

const app = new Hono().route('/', bookingLinkRoutes);
const cancel = () => app.request('/bookings/b1/cancel', { method: 'PATCH' });

describe('PATCH /bookings/:bookingId/cancel のカレンダー予定削除', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    failReread = false;
    bookingReads = 0;
    refs.clear();
    createAdapter.mockResolvedValue({ deleteEvent });
    booking = {
      ownerUid: 'owner1',
      status: 'confirmed',
      linkId: 'link1',
      calendarEventId: 'google_evt1',
      calendarEventAccountId: 'google_acc1',
      calendarEventCalendarId: 'cal1',
    };
    link = { accountIdForEvent: 'google_other', calendarIdForEvent: 'other-cal' };
  });

  it('予約時の書き込み先から、プレフィックスを外した id で削除する', async () => {
    const res = await cancel();

    expect(res.status).toBe(200);
    expect(createAdapter).toHaveBeenCalledWith('owner1', 'google_acc1');
    expect(deleteEvent).toHaveBeenCalledWith('cal1', 'evt1');
  });

  it('TimeTree の予定も素の id で削除する', async () => {
    booking.calendarEventId = 'timetree_123';
    booking.calendarEventAccountId = 'timetree_acc1';

    await cancel();

    expect(deleteEvent).toHaveBeenCalledWith('cal1', '123');
  });

  it('書き込み先を持たない既存の予約は、予約リンクの設定を使う', async () => {
    delete booking.calendarEventAccountId;
    delete booking.calendarEventCalendarId;

    await cancel();

    expect(createAdapter).toHaveBeenCalledWith('owner1', 'google_other');
    expect(deleteEvent).toHaveBeenCalledWith('other-cal', 'evt1');
    expect([...refs]).toEqual(['bookings/b1', 'bookingLinks/link1']);
  });

  it('書き込み先が分からなければ削除せず、キャンセルは成立する', async () => {
    delete booking.calendarEventAccountId;
    delete booking.calendarEventCalendarId;
    link = undefined;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await cancel();

    expect(res.status).toBe(200);
    expect(deleteEvent).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it.each([null, undefined, ''])('calendarEventId が %j なら削除しない', async (value) => {
    booking.calendarEventId = value;

    const res = await cancel();

    expect(res.status).toBe(200);
    expect(createAdapter).not.toHaveBeenCalled();
  });

  it('キャンセル直前に記録された予定も削除する', async () => {
    booking.calendarEventId = null;
    // ステータス更新と入れ違いで、予定の作成側が記録を書き終えた状況
    update.mockImplementationOnce(async () => {
      booking = { ...booking, calendarEventId: 'google_late' };
    });

    await cancel();

    expect(deleteEvent).toHaveBeenCalledWith('cal1', 'late');
  });

  it('読み直しに失敗しても、最初に読んだ記録で削除する', async () => {
    failReread = true;

    const res = await cancel();

    expect(res.status).toBe(200);
    expect(deleteEvent).toHaveBeenCalledWith('cal1', 'evt1');
  });

  it.each([
    ['他人の予約', { ownerUid: 'other' }, 404],
    ['キャンセル済みの予約', { status: 'cancelled_by_owner' }, 400],
  ])('%sは拒否し、何も変更しない', async (_name, override, status) => {
    Object.assign(booking, override);

    const res = await cancel();

    expect(res.status).toBe(status);
    expect(update).not.toHaveBeenCalled();
    expect(createAdapter).not.toHaveBeenCalled();
  });

  it('キャンセル直前に記録された「予定あり」も削除する', async () => {
    booking.calendarEventId = null;
    update.mockImplementationOnce(async () => {
      booking = {
        ...booking,
        blockEventId: 'blk1',
        blockAccountId: 'google_blk',
        blockCalendarId: 'blk-cal',
      };
    });

    await cancel();

    expect(createAdapter).toHaveBeenCalledWith('owner1', 'google_blk');
    expect(deleteEvent).toHaveBeenCalledWith('blk-cal', 'blk1');
  });

  it('削除に失敗してもキャンセルは成立する', async () => {
    deleteEvent.mockRejectedValue(new Error('boom'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await cancel();

    expect(res.status).toBe(200);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled_by_owner' }));
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('account=google_acc1 calendar=cal1 event=google_evt1'),
      expect.any(Error),
    );
    log.mockRestore();
  });
});
