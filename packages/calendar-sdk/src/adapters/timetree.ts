import type { CalendarEvent } from '@calendar-hub/shared';
import type { Calendar, CalendarAdapter, CreateEventInput, UpdateEventInput } from '../types.js';
import { expandRecurringEvent, instanceDateSuffix } from './timetree-recurrence.js';

const BASE_URL = 'https://timetreeapp.com';
const APP_HEADER = 'web/2.1.0/ja';
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';

export interface TimeTreeSession {
  sessionId: string;
  csrfToken: string;
  expiresAt?: number; // Unix timestamp ms
}

/** Session期限切れ時に再ログインするためのコールバック */
export type TimeTreeReLoginFn = () => Promise<TimeTreeSession>;

/**
 * TimeTree session が失効し、かつ reLoginFn が未注入のため自動復旧できない場合に throw されるエラー。
 * 上位レイヤー（sync ジョブ等）が汎用エラーと区別して「ユーザー再連携待ち」の運用に分岐できるようにする。
 */
export class TimeTreeSessionExpiredError extends Error {
  constructor(
    readonly accountId: string,
    readonly url: string,
  ) {
    super(`TimeTree session expired: accountId=${accountId} url=${url} (no re-login available)`);
    this.name = 'TimeTreeSessionExpiredError';
  }
}

/** TimeTreeAdapter constructor options */
export interface TimeTreeAdapterOptions {
  /** 連携アカウントID (例: timetree_xxx)。session expired ログ出力時のグルーピングキー */
  accountId: string;
  /** Session期限切れ時に再ログインするためのコールバック */
  reLoginFn?: TimeTreeReLoginFn;
}

interface TimeTreeRawEvent {
  id: string;
  title: string;
  start_at: number; // Unix timestamp in milliseconds
  end_at: number; // Unix timestamp in milliseconds
  all_day: boolean;
  start_timezone: string;
  end_timezone: string;
  note: string;
  location: string;
  location_lat: string;
  location_lon: string;
  category: string;
  calendar_id: string;
  updated_at: number;
  created_at: number;
  recurrences: string[]; // RRULE/EXDATE strings (e.g. ["RRULE:FREQ=WEEKLY;BYDAY=TU", "EXDATE:20220503T070000Z"])
}

interface TimeTreeV2Calendar {
  id: number;
  alias_code: string;
  name: string;
  author_id: number;
  badge: string;
  purpose: string;
  order: number;
  deactivated_at: string | null;
  updated_at: number;
  created_at: number;
}

/**
 * TimeTree WebアプリのintAPIを使ったCalendarAdapter
 *
 * 注意: 非公式APIを使用。TimeTreeのWebアプリ更新により動作しなくなる可能性あり。
 * 認証: /signin からCSRFトークン取得 → email/passwordログイン → session cookie + CSRFトークンで認証
 */
export class TimeTreeAdapter implements CalendarAdapter {
  readonly provider = 'timetree' as const;
  private sessionId: string;
  private csrfToken: string;
  private expiresAt: number;
  private headers: Record<string, string>;
  private reLoginFn?: TimeTreeReLoginFn;
  private accountId: string;

  constructor(session: TimeTreeSession, options: TimeTreeAdapterOptions) {
    // 空文字 accountId は alert grouping を破壊するため early reject。
    // 型は `string` で required だが、TS は空文字を弾けないため runtime guard が必要。
    if (!options.accountId) {
      throw new Error('TimeTreeAdapter: options.accountId is required (cannot be empty)');
    }
    this.sessionId = session.sessionId;
    this.csrfToken = session.csrfToken;
    this.expiresAt = session.expiresAt ?? Date.now() + 14 * 24 * 60 * 60 * 1000; // default 14 days
    this.reLoginFn = options.reLoginFn;
    this.accountId = options.accountId;
    this.headers = this.buildHeaders(session);
  }

  private buildHeaders(session: TimeTreeSession): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Cookie: `_session_id=${session.sessionId}`,
      'User-Agent': BROWSER_UA,
      'X-TimeTreeA': APP_HEADER,
      'X-CSRF-Token': session.csrfToken,
    };
  }

  /**
   * 認証エラー時に1回だけ再ログインを試みるfetchラッパー
   */
  private async fetchWithRetry(url: string, init?: RequestInit): Promise<Response> {
    // session期限切れチェック
    if (Date.now() > this.expiresAt) {
      console.warn(
        `[TT-SESSION-EXPIRED] accountId=${this.accountId} reason=expiresAt url=${url} expiresAt=${new Date(this.expiresAt).toISOString()} reLoginAvailable=${Boolean(this.reLoginFn)}`,
      );
      if (this.reLoginFn) {
        await this.refreshSession();
      }
    }

    const res = await fetch(url, { ...init, headers: { ...this.headers, ...init?.headers } });

    if (res.status === 400 || res.status === 401 || res.status === 403) {
      console.warn(
        `[TT-SESSION-EXPIRED] accountId=${this.accountId} reason=httpStatus url=${url} status=${res.status} reLoginAvailable=${Boolean(this.reLoginFn)}`,
      );

      // 401のみ session 失効として reLogin 対象にする。400(malformed)/403(権限不足) は
      // permanent error (rules/error-handling.md §3) であり reLogin では解決しないため試みない
      if (res.status === 401) {
        if (this.reLoginFn) {
          await this.refreshSession();
          const retryRes = await fetch(url, {
            ...init,
            headers: { ...this.headers, ...init?.headers },
          });
          if (!retryRes.ok) {
            console.warn(
              `[TT-SESSION-RELOGIN-INEFFECTIVE] accountId=${this.accountId} url=${url} status=${retryRes.status}`,
            );
          }
          return retryRes;
        }
        throw new TimeTreeSessionExpiredError(this.accountId, url);
      }
    }

    return res;
  }

  private async refreshSession(): Promise<void> {
    if (!this.reLoginFn)
      throw new Error('TimeTree session expired and no re-login function provided');
    console.info('[TT-SESSION-RELOGIN-ATTEMPT]');
    try {
      const newSession = await this.reLoginFn();
      this.sessionId = newSession.sessionId;
      this.csrfToken = newSession.csrfToken;
      this.expiresAt = newSession.expiresAt ?? Date.now() + 14 * 24 * 60 * 60 * 1000;
      this.headers = this.buildHeaders(newSession);
      console.info(`[TT-SESSION-RELOGIN-OK] expiresAt=${new Date(this.expiresAt).toISOString()}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[TT-SESSION-RELOGIN-FAIL] error=${msg}`);
      throw err;
    }
  }

  /**
   * email/passwordでTimeTreeにログインし、session_id + csrfTokenを取得
   *
   * 手順:
   * 1. /signin ページからCSRFトークンを取得
   * 2. CSRFトークン付きでログインAPI呼び出し
   * 3. レスポンスからsession cookieを取得
   */
  static async login(email: string, password: string): Promise<TimeTreeSession> {
    // Step 1: CSRFトークン取得
    const signinRes = await fetch(`${BASE_URL}/signin`, {
      headers: { 'User-Agent': BROWSER_UA },
    });
    if (!signinRes.ok) {
      throw new Error(`TimeTree signin page failed: ${signinRes.status}`);
    }
    const html = await signinRes.text();
    const csrfMatch = html.match(/csrf-token['"]\s+content=['"](.*?)['"]/);
    if (!csrfMatch) {
      throw new Error('TimeTree login failed: CSRF token not found');
    }
    const csrfToken = csrfMatch[1];

    // signinページのsession cookieを取得
    const signinCookies = signinRes.headers.getSetCookie?.() ?? [];
    const initialSession = signinCookies.find((c) => c.startsWith('_session_id='));
    const initialSessionId = initialSession ? initialSession.split('=')[1].split(';')[0] : '';

    // Step 2: ログインAPI呼び出し
    const uuid = crypto.randomUUID();
    const loginRes = await fetch(`${BASE_URL}/api/v1/auth/email/signin`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': BROWSER_UA,
        'X-TimeTreeA': APP_HEADER,
        'X-CSRF-Token': csrfToken,
        Cookie: initialSessionId ? `_session_id=${initialSessionId}` : '',
      },
      body: JSON.stringify({ uid: email, password, uuid }),
      redirect: 'manual',
    });

    if (!loginRes.ok && loginRes.status !== 302) {
      throw new Error(`TimeTree login failed: ${loginRes.status}`);
    }

    // Step 3: session cookie取得
    const cookies = loginRes.headers.getSetCookie?.() ?? [];
    const sessionCookie = cookies.find((c) => c.startsWith('_session_id='));
    if (!sessionCookie) {
      throw new Error('TimeTree login failed: no session cookie');
    }

    const sessionId = sessionCookie.split('=')[1].split(';')[0];

    // expires= からsession有効期限を取得
    const expiresMatch = sessionCookie.match(/expires=([^;]+)/i);
    const expiresAt = expiresMatch ? new Date(expiresMatch[1]).getTime() : undefined;

    return { sessionId, csrfToken, expiresAt };
  }

  async listCalendars(): Promise<Calendar[]> {
    const res = await this.fetchWithRetry(`${BASE_URL}/api/v2/calendars`);

    if (!res.ok) throw new Error(`TimeTree listCalendars failed: ${res.status}`);

    const data = (await res.json()) as { calendars: TimeTreeV2Calendar[] };
    return data.calendars
      .filter((cal) => cal.deactivated_at === null)
      .map((cal) => ({
        id: String(cal.id),
        name: cal.name,
        description: cal.purpose || undefined,
        provider: 'timetree' as const,
        accountId: this.accountId,
      }));
  }

  async listEvents(calendarId: string, timeMin: Date, timeMax: Date): Promise<CalendarEvent[]> {
    const allEvents = await this.fetchRawEvents(calendarId);

    const result: CalendarEvent[] = [];

    for (const ev of allEvents) {
      const recurrences = ev.recurrences ?? [];
      const hasRecurrence = recurrences.some((r) => r.startsWith('RRULE:'));

      if (hasRecurrence) {
        // 繰り返しイベント: RRULE展開してインスタンスを生成
        // 終日は end_at が最終日なので、展開には翌日 0:00 までの長さを渡す
        const masterEndMs = ev.all_day ? ev.end_at + ONE_DAY_MS : ev.end_at;
        const masterStart = new Date(ev.start_at);
        const masterEnd = new Date(masterEndMs);
        let instances: { start: Date; end: Date }[];
        try {
          const expandMax = ev.all_day ? new Date(timeMax.getTime() + ONE_DAY_MS) : timeMax;
          instances = expandRecurringEvent(recurrences, masterStart, masterEnd, timeMin, expandMax);
        } catch (err) {
          // 無効なRRULEや日付のイベントはスキップ。同じ失敗の再発検知のため最小情報を残す
          console.error(
            `[RRULE-SKIP] calendar=${calendarId} event=${ev.id} title="${ev.title}" recurrences=${JSON.stringify(
              recurrences,
            )} err=${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }

        for (const instance of instances) {
          const suffix = instanceDateSuffix(instance.start, ev.all_day);
          const range = ev.all_day
            ? toAllDayRange(instance.start.getTime(), instance.end.getTime() - ONE_DAY_MS)
            : instance;
          // 終日は変換で時刻が前にずれるので、変換後の値で範囲を判定し直す (Google の一覧と揃える)
          if (ev.all_day && !(range.start < timeMax && range.end > timeMin)) continue;
          result.push({
            id: `timetree_${ev.id}${suffix}`,
            source: 'timetree',
            originalId: `${ev.id}${suffix}`,
            calendarId,
            title: ev.title || '(無題)',
            description: ev.note || undefined,
            start: range.start,
            end: range.end,
            isAllDay: ev.all_day,
            status: 'confirmed',
            location: ev.location || undefined,
          });
        }
      } else {
        // 通常イベント: 時間範囲フィルタ (終日は変換後の値で判定)
        const { start, end } = toEventRange(ev);
        if (start < timeMax && end > timeMin) {
          result.push(this.toCalendarEvent(ev, calendarId));
        }
      }
    }

    return result;
  }

  private async fetchRawEvents(calendarId: string): Promise<TimeTreeRawEvent[]> {
    const allEvents: TimeTreeRawEvent[] = [];
    let url = `${BASE_URL}/api/v1/calendar/${calendarId}/events/sync`;
    let hasMore = true;

    while (hasMore) {
      const res = await this.fetchWithRetry(url);
      if (!res.ok) throw new Error(`TimeTree listEvents failed: ${res.status}`);

      const data = (await res.json()) as {
        events: TimeTreeRawEvent[];
        chunk?: boolean;
        since?: string;
      };

      allEvents.push(...data.events);

      if (data.chunk && data.since) {
        url = `${BASE_URL}/api/v1/calendar/${calendarId}/events/sync?since=${data.since}`;
      } else {
        hasMore = false;
      }
    }

    warnUnexpectedAllDayFormat(calendarId, allEvents);
    return allEvents;
  }

  private async findRawEvent(calendarId: string, eventId: string): Promise<TimeTreeRawEvent> {
    const found = (await this.fetchRawEvents(calendarId)).find((ev) => ev.id === eventId);
    if (!found) throw new Error(`TimeTree event not found: ${eventId}`);
    return found;
  }

  async createEvent(calendarId: string, event: CreateEventInput): Promise<CalendarEvent> {
    const allDay = event.isAllDay ? toTimeTreeAllDayRange(event.start, event.end) : undefined;
    const timeZone = allDay ? 'UTC' : (event.timeZone ?? 'Asia/Tokyo');
    const res = await this.fetchWithRetry(`${BASE_URL}/api/v1/calendar/${calendarId}/events`, {
      method: 'POST',
      body: JSON.stringify({
        event: {
          title: event.title,
          note: event.description ?? '',
          all_day: event.isAllDay ?? false,
          start_at: allDay?.startAt ?? event.start.getTime(),
          end_at: allDay?.endAt ?? event.end.getTime(),
          start_timezone: timeZone,
          end_timezone: timeZone,
          location: event.location ?? '',
          category: 1,
        },
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`TimeTree createEvent failed: ${res.status} ${body}`);
    }

    const data = (await res.json()) as { event: TimeTreeRawEvent };
    return this.toCalendarEvent(data.event, calendarId);
  }

  async updateEvent(
    calendarId: string,
    eventId: string,
    event: UpdateEventInput,
  ): Promise<CalendarEvent> {
    const body: Record<string, unknown> = {};
    if (event.title !== undefined) body.title = event.title;
    if (event.description !== undefined) body.note = event.description;
    if (event.isAllDay !== undefined) body.all_day = event.isAllDay;
    if (event.location !== undefined) body.location = event.location;

    if (event.start !== undefined || event.end !== undefined || event.isAllDay !== undefined) {
      // 終日かどうかで日付の送り方が変わる。指定のない項目は既存の予定で補い、範囲ごと変換する
      let { start, end, isAllDay } = event;
      if (start === undefined || end === undefined || isAllDay === undefined) {
        const current = await this.findRawEvent(calendarId, eventId);
        const range = toEventRange(current);
        start ??= range.start;
        end ??= range.end;
        isAllDay ??= current.all_day;
      }
      if (isAllDay) {
        const { startAt, endAt } = toTimeTreeAllDayRange(start, end);
        Object.assign(body, {
          start_at: startAt,
          end_at: endAt,
          start_timezone: 'UTC',
          end_timezone: 'UTC',
        });
      } else {
        Object.assign(body, { start_at: start.getTime(), end_at: end.getTime() });
      }
    }

    const res = await this.fetchWithRetry(
      `${BASE_URL}/api/v1/calendar/${calendarId}/events/${eventId}`,
      { method: 'PUT', body: JSON.stringify({ event: body }) },
    );

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`TimeTree updateEvent failed: ${res.status} ${text}`);
    }

    const data = (await res.json()) as { event: TimeTreeRawEvent };
    return this.toCalendarEvent(data.event, calendarId);
  }

  async deleteEvent(calendarId: string, eventId: string): Promise<void> {
    const res = await this.fetchWithRetry(
      `${BASE_URL}/api/v1/calendar/${calendarId}/events/${eventId}`,
      { method: 'DELETE' },
    );

    if (!res.ok) {
      throw new Error(`TimeTree deleteEvent failed: ${res.status}`);
    }
  }

  private toCalendarEvent(raw: TimeTreeRawEvent, calendarId: string): CalendarEvent {
    return {
      id: `timetree_${raw.id}`,
      source: 'timetree',
      originalId: raw.id,
      calendarId,
      title: raw.title || '(無題)',
      description: raw.note || undefined,
      ...toEventRange(raw),
      isAllDay: raw.all_day,
      status: 'confirmed',
      location: raw.location || undefined,
    };
  }
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** その時刻が属する JST の暦日の 0:00 */
function jstMidnight(ms: number): number {
  return Math.floor((ms + JST_OFFSET_MS) / ONE_DAY_MS) * ONE_DAY_MS - JST_OFFSET_MS;
}

/**
 * TimeTree の終日予定を内部表現に変換する (ADR-011)。
 *
 * TimeTree は start_at / end_at とも UTC 0:00 で、end_at は最終日 (inclusive)。
 * 内部表現は Google と同じく、開始日の JST 0:00 から最終日の翌日 0:00 (exclusive)。
 */
export function toAllDayRange(startMs: number, endMs: number): { start: Date; end: Date } {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return { start: new Date(startMs), end: new Date(NaN) };
  }
  const start = jstMidnight(startMs);
  const lastDay = Math.max(jstMidnight(endMs), start);
  return { start: new Date(start), end: new Date(lastDay + ONE_DAY_MS) };
}

/**
 * toAllDayRange の逆変換。
 * 終了日は exclusive の暦日から 1 日引く (日付だけの指定は UTC 0:00 = JST 9:00 で届く)
 */
export function toTimeTreeAllDayRange(start: Date, end: Date): { startAt: number; endAt: number } {
  const startAt = jstMidnight(start.getTime()) + JST_OFFSET_MS;
  const endAt = jstMidnight(end.getTime()) - ONE_DAY_MS + JST_OFFSET_MS;
  return { startAt, endAt: Math.max(endAt, startAt) };
}

/** 終日予定の前提 (start_at / end_at は UTC 0:00、end_at は最終日) から外れる理由 */
function allDayFormatProblem({ start_at, end_at }: TimeTreeRawEvent): string | undefined {
  if (!Number.isFinite(start_at) || !Number.isFinite(end_at)) return 'not-a-number';
  if (start_at % ONE_DAY_MS !== 0) return 'start-not-midnight';
  if (end_at % ONE_DAY_MS !== 0) return 'end-not-midnight';
  if (end_at < start_at) return 'end-before-start';
  return undefined;
}

/**
 * 非公式 API の形式が変わると日付がずれても件数は合うので、ログで気づけるようにする。
 * 件名などの内容は出さない。
 */
function warnUnexpectedAllDayFormat(calendarId: string, events: TimeTreeRawEvent[]): void {
  const ids: string[] = [];
  const reasons = new Map<string, number>();
  for (const ev of events) {
    const reason = ev.all_day ? allDayFormatProblem(ev) : undefined;
    if (!reason) continue;
    ids.push(ev.id);
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  if (ids.length === 0) return;
  const summary = [...reasons].map(([reason, n]) => `${reason}=${n}`).join(' ');
  console.warn(
    `[TT-ALLDAY-FORMAT] calendar=${encodeURIComponent(calendarId)} count=${ids.length} ${summary} ids=${ids.slice(0, 5).map(encodeURIComponent).join(',')}`,
  );
}

function toEventRange(raw: TimeTreeRawEvent): { start: Date; end: Date } {
  return raw.all_day
    ? toAllDayRange(raw.start_at, raw.end_at)
    : { start: new Date(raw.start_at), end: new Date(raw.end_at) };
}
