import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { FreeSlot } from '@calendar-hub/shared';

const generateSuggestions = vi.fn();
const listEvents = vi.fn();

vi.mock('@calendar-hub/ai-sdk', () => ({ generateSuggestions }));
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
    collection: () => ({ doc: () => ({ get: async () => ({ data: () => undefined }) }) }),
    batch: () => ({ set: vi.fn(), commit: vi.fn() }),
  }),
}));
vi.mock('../lib/token-store.js', () => ({
  listConnectedAccounts: async () => [{ id: 'a1', isActive: true }],
  getRefreshToken: async () => null,
}));
vi.mock('../lib/adapter-factory.js', () => ({
  createAdapter: async () => ({ listCalendars: async () => [{ id: 'cal1' }], listEvents }),
}));

const { aiRoutes } = await import('../routes/ai.js');
const app = new Hono().route('/', aiRoutes);

// ホストの TZ に依存しないよう、期待値はオフセット付きの時刻で書く
const jst = (value: string) => new Date(`${value}+09:00`).toISOString();

async function suggestedSlots(timeMin: string, timeMax: string) {
  const res = await app.request('/suggest', {
    method: 'POST',
    body: JSON.stringify({ timeMin: jst(timeMin), timeMax: jst(timeMax) }),
  });
  expect(res.status).toBe(200);
  const { freeSlots } = generateSuggestions.mock.calls[0][0] as { freeSlots: FreeSlot[] };
  return freeSlots.map((s) => [s.start.toISOString(), s.end.toISOString()]);
}

describe('POST /suggest の空き時間', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    generateSuggestions.mockResolvedValue({ suggestions: [], insights: '' });
    listEvents.mockResolvedValue([]);
  });

  it('日本時間の 8〜22 時を空き時間にする', async () => {
    expect(await suggestedSlots('2027-01-04T00:00:00', '2027-01-05T23:59:59')).toEqual([
      [jst('2027-01-04T08:00:00'), jst('2027-01-04T22:00:00')],
      [jst('2027-01-05T08:00:00'), jst('2027-01-05T22:00:00')],
    ]);
  });

  it('日本時間の日中の予定を空き時間から除く', async () => {
    listEvents.mockResolvedValue([
      {
        title: '打ち合わせ',
        start: new Date(jst('2027-01-04T10:00:00')),
        end: new Date(jst('2027-01-04T11:00:00')),
      },
    ]);
    expect(await suggestedSlots('2027-01-04T00:00:00', '2027-01-04T23:59:59')).toEqual([
      [jst('2027-01-04T08:00:00'), jst('2027-01-04T10:00:00')],
      [jst('2027-01-04T11:00:00'), jst('2027-01-04T22:00:00')],
    ]);
  });
});
