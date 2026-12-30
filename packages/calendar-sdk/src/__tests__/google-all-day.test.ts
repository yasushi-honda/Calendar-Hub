import { describe, it, expect, vi } from 'vitest';
import { GoogleCalendarAdapter } from '../adapters/google.js';

describe('Google 終日予定の読み取り', () => {
  // 本番 (Cloud Run) は TZ=UTC。実行環境の TZ に関係なく JST の 0:00 として扱う
  it('date だけの予定は、JST の 0:00 から翌日の 0:00 になる', async () => {
    const adapter = new GoogleCalendarAdapter('token');
    const list = vi.fn().mockResolvedValue({
      data: {
        items: [{ id: 'a', start: { date: '2026-05-01' }, end: { date: '2026-05-02' } }],
      },
    });
    Object.assign(adapter, { calendar: { events: { list } } });

    const [event] = await adapter.listEvents('cal', new Date(0), new Date(0));

    expect(event?.isAllDay).toBe(true);
    expect(event?.start.toISOString()).toBe('2026-04-30T15:00:00.000Z');
    expect(event?.end.toISOString()).toBe('2026-05-01T15:00:00.000Z');
  });
});
