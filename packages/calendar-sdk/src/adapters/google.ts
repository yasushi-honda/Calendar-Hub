import { google, type calendar_v3 } from 'googleapis';
import type { CalendarEvent } from '@calendar-hub/shared';
import type {
  Calendar,
  CalendarAdapter,
  CreateEventInput,
  CreateEventOptions,
  UpdateEventInput,
} from '../types.js';

export class GoogleCalendarAdapter implements CalendarAdapter {
  readonly provider = 'google' as const;
  private calendar: calendar_v3.Calendar;

  constructor(accessToken: string) {
    const auth = new google.auth.OAuth2();
    auth.setCredentials({ access_token: accessToken });
    this.calendar = google.calendar({ version: 'v3', auth });
  }

  async listCalendars(): Promise<Calendar[]> {
    const items: calendar_v3.Schema$CalendarListEntry[] = [];
    let pageToken: string | undefined;
    do {
      const res = await this.calendar.calendarList.list({ pageToken });
      items.push(...(res.data.items ?? []));
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);

    return items.map((item) => ({
      id: item.id!,
      name: item.summary ?? '',
      description: item.description ?? undefined,
      color: item.backgroundColor ?? undefined,
      provider: 'google',
      accountId: '',
      primary: item.primary ?? false,
    }));
  }

  async listEvents(calendarId: string, timeMin: Date, timeMax: Date): Promise<CalendarEvent[]> {
    // 件数が上限に満たないページや空のページでも、続きがあることがある
    const items: calendar_v3.Schema$Event[] = [];
    let pageToken: string | undefined;
    do {
      const res = await this.calendar.events.list({
        calendarId,
        timeMin: timeMin.toISOString(),
        timeMax: timeMax.toISOString(),
        singleEvents: true,
        orderBy: 'startTime',
        maxResults: 2500,
        pageToken,
      });
      items.push(...(res.data.items ?? []));
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);

    return items.map((item) => this.toCalendarEvent(item, calendarId));
  }

  async createEvent(
    calendarId: string,
    event: CreateEventInput,
    options?: CreateEventOptions,
  ): Promise<CalendarEvent> {
    const res = await this.calendar.events.insert(
      // id は作成時にだけ指定できる (更新と共通の変換には含めない)
      {
        calendarId,
        requestBody: { ...this.toGoogleEvent(event), ...(event.id ? { id: event.id } : {}) },
      },
      { signal: options?.signal },
    );
    return this.toCalendarEvent(res.data, calendarId);
  }

  async updateEvent(
    calendarId: string,
    eventId: string,
    event: UpdateEventInput,
  ): Promise<CalendarEvent> {
    const res = await this.calendar.events.patch({
      calendarId,
      eventId,
      requestBody: this.toGoogleEvent(event),
    });
    return this.toCalendarEvent(res.data, calendarId);
  }

  async deleteEvent(calendarId: string, eventId: string): Promise<void> {
    await this.calendar.events.delete({ calendarId, eventId });
  }

  private toCalendarEvent(item: calendar_v3.Schema$Event, calendarId: string): CalendarEvent {
    const isAllDay = !item.start?.dateTime;
    const startStr = isAllDay ? (item.start?.date ?? '') : (item.start?.dateTime ?? '');
    const endStr = isAllDay ? (item.end?.date ?? '') : (item.end?.dateTime ?? '');
    // 終日予定の date には時刻がない。実行環境の TZ (本番は UTC) に依存させず JST の 0:00 とする
    const start = new Date(isAllDay ? `${startStr}T00:00:00+09:00` : startStr);
    const end = new Date(isAllDay ? `${endStr}T00:00:00+09:00` : endStr);

    return {
      id: `google_${item.id}`,
      source: 'google',
      originalId: item.id!,
      calendarId,
      title: item.summary ?? '(無題)',
      description: item.description ?? undefined,
      start,
      end,
      isAllDay,
      status: item.status === 'cancelled' ? 'cancelled' : 'confirmed',
      location: item.location ?? undefined,
      extendedProperties: item.extendedProperties
        ? { private: (item.extendedProperties.private as Record<string, string>) ?? undefined }
        : undefined,
    };
  }

  private toGoogleEvent(event: CreateEventInput | UpdateEventInput): calendar_v3.Schema$Event {
    return toGoogleEvent(event);
  }
}

/** `toDateString` と同様、純粋関数として切り出しテスト可能にする */
export function toGoogleEvent(
  event: CreateEventInput | UpdateEventInput,
): calendar_v3.Schema$Event {
  const body: calendar_v3.Schema$Event = {};
  if (event.title !== undefined) body.summary = event.title;
  if (event.description !== undefined) body.description = event.description;
  if (event.location !== undefined) body.location = event.location;
  if (event.transparency !== undefined) body.transparency = event.transparency;

  const tz = (event as CreateEventInput).timeZone ?? 'Asia/Tokyo';

  if (event.start && event.end) {
    if (event.isAllDay) {
      body.start = { date: toDateString(event.start, tz), dateTime: null };
      body.end = { date: toDateString(event.end, tz), dateTime: null };
    } else {
      body.start = { dateTime: event.start.toISOString(), timeZone: tz, date: null };
      body.end = { dateTime: event.end.toISOString(), timeZone: tz, date: null };
    }
  }

  if (event.extendedProperties) {
    body.extendedProperties = { private: event.extendedProperties.private };
  }

  return body;
}

export function toDateString(d: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year')!.value;
  const m = parts.find((p) => p.type === 'month')!.value;
  const dd = parts.find((p) => p.type === 'day')!.value;
  return `${y}-${m}-${dd}`;
}
