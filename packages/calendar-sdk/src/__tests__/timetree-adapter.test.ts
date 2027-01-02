import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  TimeTreeAdapter,
  TimeTreeSessionExpiredError,
  toAllDayRange,
  toTimeTreeAllDayRange,
  type TimeTreeSession,
} from '../adapters/timetree.js';

const TEST_ACCOUNT_ID = 'timetree_test_acc_001';

// TimeTree内部APIのレスポンス型・パース検証（外部APIモック不要の単体テスト）

describe('TimeTree response parsing', () => {
  it('should parse v2 calendar response', () => {
    const raw = {
      calendars: [
        {
          id: 81277589,
          alias_code: 'uQKEghYYkinP',
          name: '仕事',
          author_id: 6930188,
          badge: 'calendar_badge/b3c2/2022-06-12/0-1655007731201.jpg',
          purpose: 'work',
          order: 1,
          deactivated_at: null,
          updated_at: 1655007731524,
          created_at: 1655007730870,
        },
        {
          id: 13608223,
          alias_code: 'nGU0Kjy2ennE',
          name: 'カレンダー',
          author_id: 6930188,
          badge: 'calendar_badge/dc56/2019-10-10/0-1570673555749.jpg',
          purpose: 'family',
          order: 0,
          deactivated_at: null,
          updated_at: 1623392385287,
          created_at: 1515208159270,
        },
      ],
    };

    const calendars = raw.calendars
      .filter((cal) => cal.deactivated_at === null)
      .map((cal) => ({
        id: String(cal.id),
        name: cal.name,
        description: cal.purpose || undefined,
        provider: 'timetree' as const,
        accountId: '',
      }));

    expect(calendars).toHaveLength(2);
    expect(calendars[0].id).toBe('81277589');
    expect(calendars[0].name).toBe('仕事');
    expect(calendars[1].id).toBe('13608223');
    expect(calendars[1].name).toBe('カレンダー');
  });

  it('should filter deactivated calendars', () => {
    const raw = {
      calendars: [
        { id: 1, name: 'Active', deactivated_at: null, purpose: 'work' },
        { id: 2, name: 'Deleted', deactivated_at: '2026-01-01', purpose: 'old' },
      ],
    };

    const active = raw.calendars.filter((cal) => cal.deactivated_at === null);
    expect(active).toHaveLength(1);
    expect(active[0].name).toBe('Active');
  });

  it('should parse millisecond timestamps to Date', () => {
    const startMs = 1774828800000; // 2026-03-27T12:00:00.000Z
    const endMs = 1774832400000;

    const start = new Date(startMs);
    const end = new Date(endMs);

    expect(start.getFullYear()).toBe(2026);
    expect(end.getTime() - start.getTime()).toBe(3600000); // 1 hour
  });

  it('should filter events by time range', () => {
    const timeMin = new Date('2026-03-01T00:00:00Z');
    const timeMax = new Date('2026-04-01T00:00:00Z');

    const events = [
      {
        start_at: new Date('2026-03-15T10:00:00Z').getTime(),
        end_at: new Date('2026-03-15T11:00:00Z').getTime(),
      },
      {
        start_at: new Date('2026-02-15T10:00:00Z').getTime(),
        end_at: new Date('2026-02-15T11:00:00Z').getTime(),
      },
      {
        start_at: new Date('2026-04-15T10:00:00Z').getTime(),
        end_at: new Date('2026-04-15T11:00:00Z').getTime(),
      },
      // Edge: event spans boundary
      {
        start_at: new Date('2026-02-28T23:00:00Z').getTime(),
        end_at: new Date('2026-03-01T01:00:00Z').getTime(),
      },
    ];

    const filtered = events.filter((ev) => {
      const start = new Date(ev.start_at);
      const end = new Date(ev.end_at);
      return start < timeMax && end > timeMin;
    });

    expect(filtered).toHaveLength(2); // March event + boundary-spanning event
  });

  it('should handle event with null note/location', () => {
    const raw = {
      id: 'abc',
      title: 'テスト',
      start_at: 1774828800000,
      end_at: 1774832400000,
      all_day: false,
      note: null,
      location: null,
    };

    const event = {
      title: raw.title || '(無題)',
      description: raw.note || undefined,
      location: raw.location || undefined,
    };

    expect(event.title).toBe('テスト');
    expect(event.description).toBeUndefined();
    expect(event.location).toBeUndefined();
  });

  it('should handle event with empty title', () => {
    const rawTitle = '';
    const title = rawTitle || '(無題)';
    expect(title).toBe('(無題)');
  });

  it('should parse CSRF token from HTML', () => {
    const html = '<meta name="csrf-token" content="abc123XYZ_token">';
    const match = html.match(/csrf-token['"]\s+content=['"](.*?)['"]/);
    expect(match).not.toBeNull();
    expect(match![1]).toBe('abc123XYZ_token');
  });

  it('should fail gracefully when CSRF token not found', () => {
    const html = '<html><head><title>No CSRF</title></head></html>';
    const match = html.match(/csrf-token['"]\s+content=['"](.*?)['"]/);
    expect(match).toBeNull();
  });
});

describe('TimeTree login body format', () => {
  it('should use uid field (not email)', () => {
    const email = 'user@example.com';
    const password = 'pass';
    const uuid = 'test-uuid';

    const body = JSON.stringify({ uid: email, password, uuid });
    const parsed = JSON.parse(body);

    expect(parsed.uid).toBe(email);
    expect(parsed.email).toBeUndefined();
    expect(parsed.password).toBe(password);
  });
});

describe('TimeTreeAdapter constructor guard', () => {
  it('should throw when options.accountId is empty string', () => {
    const session: TimeTreeSession = {
      sessionId: 'sid',
      csrfToken: 'csrf',
      expiresAt: Date.now() + 60 * 60 * 1000,
    };
    expect(() => new TimeTreeAdapter(session, { accountId: '' })).toThrow(/accountId is required/);
  });
});

describe('TimeTreeAdapter session expiry observability', () => {
  const validSession: TimeTreeSession = {
    sessionId: 'sid',
    csrfToken: 'csrf',
    expiresAt: Date.now() + 60 * 60 * 1000, // 1時間後
  };
  const expiredSession: TimeTreeSession = {
    sessionId: 'sid',
    csrfToken: 'csrf',
    expiresAt: Date.now() - 60 * 60 * 1000, // 1時間前
  };

  let warnSpy: ReturnType<typeof vi.spyOn>;
  let infoSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mockFetchOk(payload: unknown): ReturnType<typeof vi.fn> {
    return vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => payload,
    } as Response);
  }

  function mockFetchSequence(responses: Array<{ status: number; payload?: unknown }>) {
    const fn = vi.fn();
    for (const r of responses) {
      fn.mockResolvedValueOnce({
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        json: async () => r.payload ?? {},
      } as Response);
    }
    return fn;
  }

  it.each([400, 403])(
    'should log [TT-SESSION-EXPIRED] and throw generic error when %i received without reLoginFn (permanent, not session-related)',
    async (status) => {
      fetchSpy = mockFetchSequence([{ status }]);
      vi.stubGlobal('fetch', fetchSpy);

      const adapter = new TimeTreeAdapter(validSession, { accountId: TEST_ACCOUNT_ID });
      await expect(adapter.listCalendars()).rejects.toThrow(
        new RegExp(`TimeTree listCalendars failed: ${status}`),
      );

      const warned = warnSpy.mock.calls.flat().join(' ');
      expect(warned).toContain('[TT-SESSION-EXPIRED]');
      expect(warned).toContain(`accountId=${TEST_ACCOUNT_ID}`);
      expect(warned).toContain('reason=httpStatus');
      expect(warned).toContain(`status=${status}`);
      expect(warned).toContain('reLoginAvailable=false');
    },
  );

  it.each([400, 403])(
    'should NOT attempt reLogin when %i received even if reLoginFn is provided (permanent error classification)',
    async (status) => {
      fetchSpy = mockFetchSequence([{ status }]);
      vi.stubGlobal('fetch', fetchSpy);
      const reLoginFn = vi.fn().mockResolvedValue({
        sessionId: 'new-sid',
        csrfToken: 'new-csrf',
        expiresAt: Date.now() + 60 * 60 * 1000,
      });

      const adapter = new TimeTreeAdapter(validSession, { accountId: TEST_ACCOUNT_ID, reLoginFn });
      await expect(adapter.listCalendars()).rejects.toThrow(
        new RegExp(`TimeTree listCalendars failed: ${status}`),
      );

      expect(reLoginFn).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    },
  );

  it('should throw TimeTreeSessionExpiredError when 401 received without reLoginFn', async () => {
    fetchSpy = mockFetchSequence([{ status: 401 }]);
    vi.stubGlobal('fetch', fetchSpy);

    const adapter = new TimeTreeAdapter(validSession, { accountId: TEST_ACCOUNT_ID });
    let caught: unknown;
    try {
      await adapter.listCalendars();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TimeTreeSessionExpiredError);
    expect((caught as Error).message).toContain(`accountId=${TEST_ACCOUNT_ID}`);

    const warned = warnSpy.mock.calls.flat().join(' ');
    expect(warned).toContain('[TT-SESSION-EXPIRED]');
    expect(warned).toContain('reason=httpStatus');
    expect(warned).toContain('status=401');
    expect(warned).toContain('reLoginAvailable=false');
  });

  it('should log [TT-SESSION-RELOGIN-INEFFECTIVE] when retry after reLogin still fails', async () => {
    fetchSpy = mockFetchSequence([{ status: 401 }, { status: 401 }]);
    vi.stubGlobal('fetch', fetchSpy);
    const reLoginFn = vi.fn().mockResolvedValue({
      sessionId: 'new-sid',
      csrfToken: 'new-csrf',
      expiresAt: Date.now() + 60 * 60 * 1000,
    });

    const adapter = new TimeTreeAdapter(validSession, { accountId: TEST_ACCOUNT_ID, reLoginFn });
    await expect(adapter.listCalendars()).rejects.toThrow(/TimeTree listCalendars failed: 401/);

    expect(reLoginFn).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const warned = warnSpy.mock.calls.flat().join(' ');
    expect(warned).toContain('[TT-SESSION-RELOGIN-INEFFECTIVE]');
    expect(warned).toContain(`accountId=${TEST_ACCOUNT_ID}`);
    expect(warned).toContain('status=401');
  });

  it('should log [TT-SESSION-EXPIRED] reason=expiresAt when session is past expiresAt', async () => {
    fetchSpy = mockFetchOk({ calendars: [] });
    vi.stubGlobal('fetch', fetchSpy);

    const adapter = new TimeTreeAdapter(expiredSession, { accountId: TEST_ACCOUNT_ID });
    await adapter.listCalendars();

    const warned = warnSpy.mock.calls.flat().join(' ');
    expect(warned).toContain('[TT-SESSION-EXPIRED]');
    expect(warned).toContain(`accountId=${TEST_ACCOUNT_ID}`);
    expect(warned).toContain('reason=expiresAt');
    expect(warned).toContain('reLoginAvailable=false');
  });

  it('should log RELOGIN-ATTEMPT and RELOGIN-OK when reLoginFn succeeds after 401', async () => {
    fetchSpy = mockFetchSequence([{ status: 401 }, { status: 200, payload: { calendars: [] } }]);
    vi.stubGlobal('fetch', fetchSpy);

    const reLoginFn = vi.fn().mockResolvedValue({
      sessionId: 'new-sid',
      csrfToken: 'new-csrf',
      expiresAt: Date.now() + 60 * 60 * 1000,
    });

    const adapter = new TimeTreeAdapter(validSession, { accountId: TEST_ACCOUNT_ID, reLoginFn });
    await adapter.listCalendars();

    const warned = warnSpy.mock.calls.flat().join(' ');
    const informed = infoSpy.mock.calls.flat().join(' ');
    expect(warned).toContain('[TT-SESSION-EXPIRED]');
    expect(warned).toContain(`accountId=${TEST_ACCOUNT_ID}`);
    expect(warned).toContain('reLoginAvailable=true');
    expect(informed).toContain('[TT-SESSION-RELOGIN-ATTEMPT]');
    expect(informed).toContain('[TT-SESSION-RELOGIN-OK]');
    expect(reLoginFn).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('should auto-refresh and retry when expiresAt has passed and reLoginFn is provided', async () => {
    fetchSpy = mockFetchOk({ calendars: [] });
    vi.stubGlobal('fetch', fetchSpy);

    const reLoginFn = vi.fn().mockResolvedValue({
      sessionId: 'new-sid',
      csrfToken: 'new-csrf',
      expiresAt: Date.now() + 60 * 60 * 1000,
    });

    const adapter = new TimeTreeAdapter(expiredSession, { accountId: TEST_ACCOUNT_ID, reLoginFn });
    await adapter.listCalendars();

    const warned = warnSpy.mock.calls.flat().join(' ');
    const informed = infoSpy.mock.calls.flat().join(' ');
    expect(warned).toContain('[TT-SESSION-EXPIRED]');
    expect(warned).toContain(`accountId=${TEST_ACCOUNT_ID}`);
    expect(warned).toContain('reason=expiresAt');
    expect(warned).toContain('reLoginAvailable=true');
    expect(informed).toContain('[TT-SESSION-RELOGIN-ATTEMPT]');
    expect(informed).toContain('[TT-SESSION-RELOGIN-OK]');
    expect(reLoginFn).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('should log RELOGIN-FAIL and rethrow when reLoginFn throws', async () => {
    fetchSpy = mockFetchSequence([{ status: 401 }]);
    vi.stubGlobal('fetch', fetchSpy);

    const reLoginFn = vi.fn().mockRejectedValue(new Error('login server down'));

    const adapter = new TimeTreeAdapter(validSession, { accountId: TEST_ACCOUNT_ID, reLoginFn });
    await expect(adapter.listCalendars()).rejects.toThrow(/login server down/);

    const errored = errorSpy.mock.calls.flat().join(' ');
    expect(errored).toContain('[TT-SESSION-RELOGIN-FAIL]');
    expect(errored).toContain('login server down');
  });
});

/**
 * TimeTree の終日予定は start_at / end_at とも UTC 0:00 で、end_at は「最終日」(inclusive)。
 * 内部表現は Google と同じく、開始日の JST 0:00 から最終日の翌日 0:00 (exclusive)。
 * 根拠は ADR-011 の 2027-01-02 追記 (実データで単日は end_at == start_at)。
 */
const utc = (date: string) => Date.parse(`${date}T00:00:00Z`);
const jst = (date: string) => new Date(`${date}T00:00:00+09:00`);

describe('toAllDayRange: TimeTree → 内部表現', () => {
  it.each([
    ['単日', '2027-01-31', '2027-01-31', '2027-02-01'],
    ['2日間 (月またぎ)', '2027-01-31', '2027-02-01', '2027-02-02'],
    ['3日間', '2027-05-01', '2027-05-03', '2027-05-04'],
    ['年またぎ', '2026-12-31', '2027-01-01', '2027-01-02'],
  ])('%s', (_label, first, last, exclusiveEnd) => {
    expect(toAllDayRange(utc(first), utc(last))).toEqual({
      start: jst(first),
      end: jst(exclusiveEnd),
    });
  });

  it('異常入力: end < start は開始日の1日にする', () => {
    expect(toAllDayRange(utc('2027-05-02'), utc('2027-05-01'))).toEqual({
      start: jst('2027-05-02'),
      end: jst('2027-05-03'),
    });
  });

  it('異常入力: 有限でない値は変換せず、そのまま Invalid Date にする', () => {
    expect(toAllDayRange(NaN, utc('2027-05-01')).start.getTime()).toBeNaN();
    expect(toAllDayRange(utc('2027-05-01'), Infinity).end.getTime()).toBeNaN();
  });
});

describe('toTimeTreeAllDayRange: 内部表現 → TimeTree', () => {
  it.each([
    ['単日', '2027-01-31', '2027-01-31'],
    ['2日間', '2027-01-31', '2027-02-01'],
  ])('%s: 読み取りと往復しても日付が変わらない', (_label, first, last) => {
    const range = toAllDayRange(utc(first), utc(last));
    expect(toTimeTreeAllDayRange(range.start, range.end)).toEqual({
      startAt: utc(first),
      endAt: utc(last),
    });
  });

  it('end が start と同じでも、開始日より前にしない', () => {
    expect(toTimeTreeAllDayRange(jst('2027-05-01'), jst('2027-05-01'))).toEqual({
      startAt: utc('2027-05-01'),
      endAt: utc('2027-05-01'),
    });
  });
});

const session: TimeTreeSession = {
  sessionId: 'sid',
  csrfToken: 'csrf',
  expiresAt: Date.now() + 60 * 60 * 1000,
};

const rawEvent = (override: Record<string, unknown>) => ({
  id: 'tt-1',
  title: '予定',
  all_day: true,
  start_timezone: 'UTC',
  end_timezone: 'UTC',
  note: '',
  location: '',
  location_lat: '',
  location_lon: '',
  category: '',
  calendar_id: 'cal-1',
  updated_at: 0,
  created_at: 0,
  recurrences: [],
  ...override,
});

const stubFetch = (body: unknown) => {
  const spy = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });
  vi.stubGlobal('fetch', spy);
  return spy;
};

const list = (event: Record<string, unknown>, timeMin: string, timeMax: string) => {
  stubFetch({ events: [event] });
  return new TimeTreeAdapter(session, { accountId: TEST_ACCOUNT_ID }).listEvents(
    'cal-1',
    new Date(timeMin),
    new Date(timeMax),
  );
};

describe('TimeTreeAdapter - 終日予定の日付', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('2日間の終日予定は2日間になる (単日扱いにしない)', async () => {
    const events = await list(
      rawEvent({ start_at: utc('2027-01-31'), end_at: utc('2027-02-01') }),
      '2026-12-01T00:00:00Z',
      '2027-03-01T00:00:00Z',
    );
    expect(events).toHaveLength(1);
    expect(events[0].start).toEqual(jst('2027-01-31'));
    expect(events[0].end).toEqual(jst('2027-02-02'));
  });

  it('単日の終日予定は長さ0にしない', async () => {
    const events = await list(
      rawEvent({ start_at: utc('2027-01-31'), end_at: utc('2027-01-31') }),
      '2026-12-01T00:00:00Z',
      '2027-03-01T00:00:00Z',
    );
    expect(events[0].end.getTime() - events[0].start.getTime()).toBe(24 * 60 * 60 * 1000);
  });

  it.each([
    ['最終日が取得範囲の先頭', '2027-02-01T00:00:00Z', '2027-03-01T00:00:00Z', 1],
    ['取得範囲より前に終わる', '2027-02-02T00:00:00Z', '2027-03-01T00:00:00Z', 0],
    ['取得範囲より後に始まる', '2026-12-01T00:00:00Z', '2027-01-30T00:00:00Z', 0],
  ])('範囲の判定: %s', async (_label, timeMin, timeMax, count) => {
    const events = await list(
      rawEvent({ start_at: utc('2027-01-31'), end_at: utc('2027-02-01') }),
      timeMin,
      timeMax,
    );
    expect(events).toHaveLength(count);
  });

  it('繰り返し: 各回の日数と、ID の日付が保たれる', async () => {
    const events = await list(
      rawEvent({
        start_at: utc('2027-01-31'),
        end_at: utc('2027-02-01'),
        recurrences: ['RRULE:FREQ=WEEKLY;COUNT=2'],
      }),
      '2026-12-01T00:00:00Z',
      '2027-03-01T00:00:00Z',
    );
    expect(events.map((e) => [e.originalId, e.start, e.end])).toEqual([
      ['tt-1_R20270131', jst('2027-01-31'), jst('2027-02-02')],
      ['tt-1_R20270207', jst('2027-02-07'), jst('2027-02-09')],
    ]);
  });

  it('時間指定の予定は変換しない', async () => {
    const start = Date.parse('2027-05-01T01:00:00Z');
    const end = Date.parse('2027-05-01T02:00:00Z');
    const events = await list(
      rawEvent({ all_day: false, start_at: start, end_at: end }),
      '2027-04-01T00:00:00Z',
      '2027-06-01T00:00:00Z',
    );
    expect([events[0].start.getTime(), events[0].end.getTime()]).toEqual([start, end]);
  });

  it.each(['create', 'update'])('%s: TimeTree には最終日を送る', async (kind) => {
    const spy = stubFetch({
      event: rawEvent({ start_at: utc('2027-01-31'), end_at: utc('2027-02-01') }),
    });
    const adapter = new TimeTreeAdapter(session, { accountId: TEST_ACCOUNT_ID });
    const input = {
      title: '予定',
      isAllDay: true,
      start: jst('2027-01-31'),
      end: jst('2027-02-02'),
    };
    if (kind === 'create') await adapter.createEvent('cal-1', input);
    else await adapter.updateEvent('cal-1', 'tt-1', input);

    const sent = JSON.parse(spy.mock.calls[0][1].body as string).event;
    expect(sent).toMatchObject({ start_at: utc('2027-01-31'), end_at: utc('2027-02-01') });
  });

  it('isAllDay を保つ (単発と繰り返し)', async () => {
    for (const recurrences of [[], ['RRULE:FREQ=WEEKLY;COUNT=2']]) {
      const events = await list(
        rawEvent({ start_at: utc('2027-01-31'), end_at: utc('2027-02-01'), recurrences }),
        '2026-12-01T00:00:00Z',
        '2027-03-01T00:00:00Z',
      );
      expect(events.every((e) => e.isAllDay)).toBe(true);
    }
  });

  it.each([
    ['単発', []],
    ['繰り返し', ['RRULE:FREQ=WEEKLY;COUNT=2']],
  ])('朝 9 時より前の範囲でも、開始日の予定を返す: %s', async (_label, recurrences) => {
    const events = await list(
      rawEvent({ start_at: utc('2027-01-31'), end_at: utc('2027-01-31'), recurrences }),
      '2027-01-31T08:00:00+09:00',
      '2027-01-31T08:30:00+09:00',
    );
    expect(events.map((e) => e.start)).toEqual([jst('2027-01-31')]);
  });

  it('繰り返し: 取得範囲の直前に終わった回は含めない', async () => {
    const events = await list(
      rawEvent({
        start_at: utc('2027-01-31'),
        end_at: utc('2027-02-01'),
        recurrences: ['RRULE:FREQ=WEEKLY;COUNT=2'],
      }),
      '2027-02-02T00:00:00+09:00',
      '2027-03-01T00:00:00+09:00',
    );
    expect(events.map((e) => e.start)).toEqual([jst('2027-02-07')]);
  });

  it('日付だけで指定した終了日 (UTC 0:00) でも、1日長くしない', () => {
    expect(toTimeTreeAllDayRange(new Date('2027-01-31'), new Date('2027-02-01'))).toEqual({
      startAt: utc('2027-01-31'),
      endAt: utc('2027-01-31'),
    });
  });

  const update = async (input: Record<string, unknown>, existingAllDay = true) => {
    const existing = rawEvent({
      all_day: existingAllDay,
      start_at: utc('2027-01-31'),
      end_at: utc('2027-02-01'),
    });
    const spy = vi.fn().mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        String(url).includes('/events/sync') ? { events: [existing] } : { event: existing },
    }));
    vi.stubGlobal('fetch', spy);
    await new TimeTreeAdapter(session, { accountId: TEST_ACCOUNT_ID }).updateEvent(
      'cal-1',
      'tt-1',
      input,
    );
    const put = spy.mock.calls.find((call) => call[1]?.method === 'PUT')!;
    return JSON.parse(put[1].body as string).event;
  };

  it.each([
    ['isAllDay あり', { isAllDay: true }],
    ['isAllDay なし (既存の予定が終日)', {}],
  ])('部分更新 (%s): 終了を最終日に変換し、開始は保つ', async (_label, flag) => {
    const sent = await update({ ...flag, end: jst('2027-02-03') });
    expect(sent).toMatchObject({ start_at: utc('2027-01-31'), end_at: utc('2027-02-02') });
  });

  it('部分更新: 開始だけを変えても、最終日は保つ', async () => {
    const sent = await update({ start: jst('2027-01-30') });
    expect(sent).toMatchObject({ start_at: utc('2027-01-30'), end_at: utc('2027-02-01') });
  });

  it('時間指定から終日へ切り替えるとき、指定のない側も変換する', async () => {
    const sent = await update({ isAllDay: true, end: jst('2027-02-03') }, false);
    expect(sent).toMatchObject({
      all_day: true,
      start_at: utc('2027-01-31'),
      end_at: utc('2027-02-02'),
    });
  });

  it('部分更新: 既存が時間指定なら変換しない', async () => {
    const end = new Date('2027-02-01T05:00:00Z');
    const sent = await update({ end }, false);
    expect(sent.end_at).toBe(end.getTime());
  });
});

describe('TimeTreeAdapter - 終日予定の形式が想定と違うときの警告 (ADR-011)', () => {
  const warn = vi.fn();

  beforeEach(() => {
    warn.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(warn);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const run = async (...events: Record<string, unknown>[]) => {
    stubFetch({ events });
    await new TimeTreeAdapter(session, { accountId: TEST_ACCOUNT_ID }).listEvents(
      'cal-1',
      new Date('2026-12-01T00:00:00Z'),
      new Date('2027-03-01T00:00:00Z'),
    );
    return warn.mock.calls.map((call) => String(call[0])).filter((m) => m.includes('[TT-ALLDAY'));
  };
  const day = utc('2027-01-31');

  it('想定どおりの形式と時間指定の予定では、警告しない', async () => {
    const messages = await run(
      rawEvent({ start_at: day, end_at: day }),
      rawEvent({ start_at: day, end_at: utc('2027-02-01') }),
      rawEvent({ all_day: false, start_at: day + 1, end_at: day + 2 }),
    );
    expect(messages).toEqual([]);
  });

  it.each([
    ['開始が UTC 0:00 でない', { start_at: day - 9 * 3600e3, end_at: day }, 'start-not-midnight'],
    ['終了が UTC 0:00 でない', { start_at: day, end_at: day + 3600e3 }, 'end-not-midnight'],
    ['終了が開始より前', { start_at: day, end_at: utc('2027-01-30') }, 'end-before-start'],
    ['数値でない', { start_at: day, end_at: null }, 'not-a-number'],
  ])('%s', async (_label, override, reason) => {
    const messages = await run(rawEvent(override));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(`${reason}=1`);
  });

  it('1 回の取得につき 1 行にまとめ、件名は出さない', async () => {
    const bad = { title: '秘密の予定', start_at: day + 1, end_at: day + 1 };
    const messages = await run(
      ...Array.from({ length: 7 }, (_, i) => rawEvent({ ...bad, id: `tt-${i}` })),
    );
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('count=7');
    expect(messages[0]).toContain('ids=tt-0,tt-1,tt-2,tt-3,tt-4');
    expect(messages[0]).not.toContain('tt-5');
    expect(messages[0]).not.toContain('秘密の予定');
  });

  it('部分更新で既存の予定を取得したときも警告する', async () => {
    const bad = rawEvent({ start_at: day + 1, end_at: day + 1 });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => ({
        ok: true,
        status: 200,
        json: async () =>
          String(url).includes('/events/sync') ? { events: [bad] } : { event: bad },
      })),
    );
    await new TimeTreeAdapter(session, { accountId: TEST_ACCOUNT_ID }).updateEvent(
      'cal-1',
      'tt-1',
      {
        end: new Date('2027-02-02T00:00:00+09:00'),
      },
    );
    expect(warn.mock.calls.filter((call) => String(call[0]).includes('[TT-ALLDAY'))).toHaveLength(
      1,
    );
  });

  it('ID に改行が混ざっていても、1 行で出す', async () => {
    const messages = await run(rawEvent({ id: 'tt\nfake', start_at: day + 1, end_at: day + 1 }));
    expect(messages[0]).not.toContain('\n');
    expect(messages[0]).toContain('ids=tt%0Afake');
  });
});
