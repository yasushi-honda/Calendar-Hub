import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

const sendEmail = vi.fn();
const listConnectedAccounts = vi.fn();

vi.mock('../lib/email.js', () => ({
  sendEmail,
  buildBookingNotificationHtml: () => 'owner',
  buildBookingConfirmationHtml: () => 'guest',
}));
vi.mock('../lib/token-store.js', () => ({
  listConnectedAccounts,
  getRefreshToken: vi.fn(async () => 'refresh'),
}));
vi.mock('../lib/google-oauth.js', () => ({
  refreshAccessToken: vi.fn(async () => ({ access_token: 'access' })),
}));
vi.mock('../lib/adapter-factory.js', () => ({ createAdapter: vi.fn() }));
vi.mock('../lib/google-booking-mirror.js', () => ({
  BookingMirrorError: class extends Error {},
  resolveScheduleId: vi.fn(),
  fetchAvailableSlots: vi.fn(async (_id: string, startUnix: number) => [
    { startUnix, durationMinutes: 30 },
  ]),
}));
vi.mock('../lib/booking-events.js', () => ({
  OVERLAP_LOOKBACK_MS: 0,
  getConfirmedBookingEventsForOwner: vi.fn(async () => []),
  hasOverlappingEvent: () => false,
  excludeOverlappingSlots: (slots: unknown) => slots,
}));
vi.mock('../lib/owner-display-name.js', () => ({ pickOwnerDisplayName: () => 'owner' }));

// 予定は作らない設定にして、通知だけを見る
const link = {
  ownerUid: 'owner1',
  title: '打ち合わせ',
  status: 'active',
  durationMinutes: 30,
  accountIds: [],
  calendarIdsForAvailability: [],
  availableDays: [0, 1, 2, 3, 4, 5, 6],
  rangeDays: 30,
  freeTimeOptions: { dayStartHour: 0, dayEndHour: 24 },
  scheduleId: 'schedule1',
  notificationEmail: 'notify@example.com',
  autoCreateBlockEvent: false,
};

vi.mock('../lib/firebase-admin.js', () => {
  const query = { where: () => query, get: async () => ({ docs: [] }) };
  return {
    getDb: () => ({
      collection: () => ({
        where: query.where,
        doc: () => ({
          get: async () => ({ exists: true, id: 'link1', data: () => link }),
          collection: () => ({ doc: () => ({ get: async () => ({ data: () => undefined }) }) }),
          update: vi.fn(),
        }),
      }),
      runTransaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ get: async () => ({ docs: [] }), set: vi.fn(), update: vi.fn() }),
    }),
  };
});

const { publicBookingRoutes } = await import('../routes/public-booking.js');
const { publicBookingMirrorRoutes } = await import('../routes/public-booking-mirror.js');

const book = (routes: typeof publicBookingRoutes) => {
  const start = new Date(Date.now() + 24 * 60 * 60 * 1000);
  start.setUTCHours(3, 0, 0, 0);

  return Promise.resolve(
    new Hono().route('/', routes).request('/link1/book', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        guestName: 'guest',
        guestEmail: 'guest@example.com',
        slotStart: start.toISOString(),
        slotEnd: new Date(start.getTime() + 30 * 60 * 1000).toISOString(),
      }),
    }),
  );
};

describe.each([
  ['通常予約', publicBookingRoutes],
  ['予約ミラー', publicBookingMirrorRoutes],
])('%sの通知メール', (_name, routes) => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendEmail.mockResolvedValue(undefined);
    listConnectedAccounts.mockResolvedValue([
      { id: 'google_acc1', provider: 'google', isActive: true, email: 'me@example.com' },
    ]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('主催者と予約者への送信が終わるまで応答を返さない', async () => {
    const finish: Array<() => void> = [];
    sendEmail.mockImplementation(() => new Promise<void>((resolve) => finish.push(resolve)));
    let responded = false;

    const pending = book(routes).then((res) => {
      responded = true;
      return res;
    });
    // 主催者宛が詰まっていても予約者宛は送り始め、両方が終わるまで応答しない
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalledTimes(2));
    for (const done of [finish[1]!, finish[0]!]) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(responded).toBe(false);
      done();
    }

    expect((await pending).status).toBe(201);
  });

  it('送信が終わらなくても 8 秒で応答する', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    sendEmail.mockReturnValue(new Promise(() => {}));

    const pending = book(routes);
    await vi.waitFor(() => expect(sendEmail).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(8_000);

    expect((await pending).status).toBe(201);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('notification'));
  });

  it('通知の準備に失敗しても予約は成立し、ログを出す', async () => {
    listConnectedAccounts.mockRejectedValue(new Error('unavailable'));

    const res = await book(routes);

    expect(res.status).toBe(201);
    // メール失敗の監視指標は [MAIL-FAIL] を数える
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('[MAIL-FAIL] context=booking'),
      expect.any(Error),
    );
  });
});
