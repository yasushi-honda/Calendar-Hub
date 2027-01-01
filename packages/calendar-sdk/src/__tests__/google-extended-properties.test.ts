import { describe, it, expect, vi } from 'vitest';
import { GoogleCalendarAdapter } from '../adapters/google.js';

// timetreeId タグが読み書きできないと、同期は自分が作った予定を手動の予定と区別できない
describe('Google extendedProperties の読み書き', () => {
  const extendedProperties = { private: { timetreeId: 'tt-1' } };
  const item = {
    id: 'a',
    start: { dateTime: '2026-05-01T00:00:00Z' },
    end: { dateTime: '2026-05-01T01:00:00Z' },
    extendedProperties,
  };
  const input = {
    title: 't',
    start: new Date(item.start.dateTime),
    end: new Date(item.end.dateTime),
    extendedProperties,
  };
  const setup = (events: Record<string, unknown>) => {
    const adapter = new GoogleCalendarAdapter('token');
    Object.assign(adapter, { calendar: { events } });
    return adapter;
  };

  it('一覧で取得した予定にタグが残る', async () => {
    const list = vi.fn().mockResolvedValue({ data: { items: [item] } });

    const [event] = await setup({ list }).listEvents('cal', new Date(0), new Date(0));

    expect(event?.extendedProperties).toEqual(extendedProperties);
  });

  it('作成と更新のリクエストにタグが入る', async () => {
    const insert = vi.fn().mockResolvedValue({ data: item });
    const patch = vi.fn().mockResolvedValue({ data: item });
    const adapter = setup({ insert, patch });

    await adapter.createEvent('cal', input);
    await adapter.updateEvent('cal', 'a', input);

    expect(insert.mock.calls[0]?.[0].requestBody.extendedProperties).toEqual(extendedProperties);
    expect(patch.mock.calls[0]?.[0].requestBody.extendedProperties).toEqual(extendedProperties);
  });
});

describe('GoogleCalendarAdapter の event id', () => {
  const input = { title: 't', start: new Date(0), end: new Date(60_000), id: 'abc123' };
  const data = { id: 'abc123', start: { dateTime: '2026-05-01T00:00:00Z' }, end: {} };

  it('指定した id は作成にだけ載せ、更新には載せない', async () => {
    const insert = vi.fn().mockResolvedValue({ data });
    const patch = vi.fn().mockResolvedValue({ data });
    const adapter = new GoogleCalendarAdapter('token');
    Object.assign(adapter, { calendar: { events: { insert, patch } } });

    await adapter.createEvent('cal', input);
    await adapter.updateEvent('cal', 'abc123', input);

    expect(insert.mock.calls[0]?.[0].requestBody.id).toBe('abc123');
    expect('id' in patch.mock.calls[0]![0].requestBody).toBe(false);
  });
});
