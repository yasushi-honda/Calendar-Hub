import { describe, it, expect, vi } from 'vitest';
import { GoogleCalendarAdapter } from '../adapters/google.js';

const event = (id: string) => ({
  id,
  start: { dateTime: '2026-05-01T01:00:00Z' },
  end: { dateTime: '2026-05-01T02:00:00Z' },
});

function adapterWith(calendar: unknown) {
  const adapter = new GoogleCalendarAdapter('token');
  Object.assign(adapter, { calendar });
  return adapter;
}

describe('Google 一覧の複数ページ取得', () => {
  it('listEvents は nextPageToken がなくなるまで取得する (空のページがあっても続ける)', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ data: { items: [event('a')], nextPageToken: 'p2' } })
      .mockResolvedValueOnce({ data: { items: [], nextPageToken: 'p3' } })
      .mockResolvedValueOnce({ data: { items: [event('b')] } });

    const events = await adapterWith({ events: { list } }).listEvents(
      'cal',
      new Date(0),
      new Date(1),
    );

    expect(events.map((e) => e.originalId)).toEqual(['a', 'b']);
    expect(list.mock.calls.map(([params]) => params.pageToken)).toEqual([undefined, 'p2', 'p3']);
  });

  it('listEvents は途中のページで失敗したら、部分的な結果を返さない', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ data: { items: [event('a')], nextPageToken: 'p2' } })
      .mockRejectedValueOnce(new Error('backendError'));

    await expect(
      adapterWith({ events: { list } }).listEvents('cal', new Date(0), new Date(1)),
    ).rejects.toThrow('backendError');
  });

  it('listCalendars も全ページを取得する', async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({ data: { items: [{ id: 'a' }], nextPageToken: 'p2' } })
      .mockResolvedValueOnce({ data: { items: [{ id: 'b' }] } });

    const calendars = await adapterWith({ calendarList: { list } }).listCalendars();

    expect(calendars.map((c) => c.id)).toEqual(['a', 'b']);
  });
});
