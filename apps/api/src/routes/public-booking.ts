import { Hono } from 'hono';
import { nanoid } from 'nanoid';
import { FieldValue } from 'firebase-admin/firestore';
import { getDb } from '../lib/firebase-admin.js';
import { createAdapter } from '../lib/adapter-factory.js';
import { listConnectedAccounts } from '../lib/token-store.js';
import { getRefreshToken } from '../lib/token-store.js';
import { refreshAccessToken } from '../lib/google-oauth.js';
import {
  sendEmail,
  buildBookingNotificationHtml,
  buildBookingConfirmationHtml,
} from '../lib/email.js';
import { logMailFailure } from '../lib/mail-fail.js';
import { calculateBookingSlots, checkBookingWindow } from '@calendar-hub/shared/free-time';
import { BOOKING_LEAD_MINUTES, BOOKING_SLOT_STEP_MINUTES } from '@calendar-hub/shared';
import type {
  CalendarEvent,
  BookingLink,
  PublicBookingLinkInfo,
  CreateBookingInput,
} from '@calendar-hub/shared';
import {
  buildBookingLinkFromFirestoreData,
  filterCalendarsByIds,
  shouldCreateCalendarEvent,
} from '../lib/booking-link-utils.js';
import { assertE2EMockSafe } from '../lib/e2e-guard.js';
import { pickOwnerDisplayName } from '../lib/owner-display-name.js';
import {
  getConfirmedBookingEventsForOwner,
  hasOverlappingEvent,
  OVERLAP_LOOKBACK_MS,
} from '../lib/booking-events.js';

export const publicBookingRoutes = new Hono();

// --- ヘルパー ---

type LinkResult =
  | { link: BookingLink; error: null; statusCode: null }
  | { link: null; error: string; statusCode: 400 | 404 };

async function getActiveBookingLink(linkId: string): Promise<LinkResult> {
  const db = getDb();
  const doc = await db.collection('bookingLinks').doc(linkId).get();

  if (!doc.exists) {
    return { link: null, error: 'Booking link not found', statusCode: 404 };
  }

  const data = doc.data()!;
  const link = buildBookingLinkFromFirestoreData(data);

  if (link.status !== 'active') {
    return { link: null, error: 'This booking link is currently paused', statusCode: 400 };
  }

  if (link.expiresAt && link.expiresAt < new Date()) {
    return { link: null, error: 'This booking link has expired', statusCode: 400 };
  }

  return { link, error: null, statusCode: null };
}

async function getOwnerDisplayName(ownerUid: string): Promise<string> {
  const db = getDb();
  const doc = await db.collection('users').doc(ownerUid).get();
  return pickOwnerDisplayName(doc.data());
}

/**
 * `options.failClosed` が true の場合、いずれかのアカウントの取得が失敗したら
 * (握りつぶさず) 例外を投げる。`/slots` の表示用途はベストエフォート (fail-open)
 * で問題ないが、予約確定直前の安全装置として使う場合、取得失敗を「空き」と
 * 誤判定すると二重予約防止という目的そのものが無効化されるため fail-closed にする
 * (mirror側の fetchAvailableSlots 失敗時 502 と同じ考え方)。
 */
async function fetchOwnerEvents(
  ownerUid: string,
  accountIds: string[],
  calendarIdsFilter: string[] | null,
  timeMin: Date,
  timeMax: Date,
  options: { failClosed?: boolean } = {},
): Promise<CalendarEvent[]> {
  const results = await Promise.allSettled(
    accountIds.map(async (accountId) => {
      const adapter = await createAdapter(ownerUid, accountId);
      const calendars = await adapter.listCalendars();
      const targets = filterCalendarsByIds(calendars, calendarIdsFilter);
      const allEvents = await Promise.all(
        targets.map((cal) => adapter.listEvents(cal.id, timeMin, timeMax)),
      );
      return allEvents.flat();
    }),
  );

  let hasFailure = false;
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      hasFailure = true;
      console.error(`Booking: calendar fetch failed for account ${accountIds[i]}:`, r.reason);
    }
  });

  if (options.failClosed && hasFailure) {
    throw new Error('EXTERNAL_CALENDAR_FETCH_FAILED');
  }

  return results.filter((r) => r.status === 'fulfilled').flatMap((r) => r.value);
}

// --- ルート ---

const CALENDAR_EVENT_WAIT_MS = 8_000;

/** work を中断せず、待つ時間だけを区切る */
async function waitAtMost(work: Promise<void>, ms: number, label: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.warn(`Still pending: ${label}`);
      // 完了ログがなければ、処理が打ち切られたと分かる
      void work.then(() => console.log(`Work finished after response: ${label}`));
      resolve();
    }, ms);
  });
  await Promise.race([work, limit]);
  clearTimeout(timer);
}

publicBookingRoutes.get('/:linkId', async (c) => {
  const res = await getActiveBookingLink(c.req.param('linkId'));
  if (!res.link) return c.json({ error: res.error }, res.statusCode);

  const link = res.link;
  const ownerDisplayName = await getOwnerDisplayName(link.ownerUid);

  const publicInfo: PublicBookingLinkInfo = {
    id: link.id,
    title: link.title,
    description: link.description,
    durationMinutes: link.durationMinutes,
    ownerDisplayName,
    availableDays: link.availableDays,
    rangeDays: link.rangeDays,
    status: link.status,
  };

  return c.json({ link: publicInfo });
});

publicBookingRoutes.get('/:linkId/slots', async (c) => {
  const res = await getActiveBookingLink(c.req.param('linkId'));
  if (!res.link) return c.json({ error: res.error }, res.statusCode);

  const link = res.link;
  const dateParam = c.req.query('date');
  const now = new Date();
  // サーバーはUTCで動作するため、JST (UTC+9) オフセットを指定
  const JST_OFFSET = 540;
  let rangeStart: Date;
  let rangeEnd: Date;

  if (dateParam) {
    rangeStart = new Date(dateParam);
    rangeStart.setUTCHours(0, 0, 0, 0);
    rangeEnd = new Date(rangeStart);
    rangeEnd.setUTCDate(rangeEnd.getUTCDate() + 1);
  } else {
    rangeStart = new Date(now);
    rangeStart.setUTCHours(0, 0, 0, 0);
    rangeEnd = new Date(rangeStart);
    rangeEnd.setUTCDate(rangeEnd.getUTCDate() + link.rangeDays);
  }

  if (rangeStart < now) rangeStart = now;

  const [calendarEvents, bookingEvents] = await Promise.all([
    fetchOwnerEvents(
      link.ownerUid,
      link.accountIds,
      link.calendarIdsForAvailability,
      rangeStart,
      rangeEnd,
    ),
    getConfirmedBookingEventsForOwner(link.ownerUid, rangeStart, rangeEnd),
  ]);

  // 当日の最初の枠だけを刻みに揃え、リードタイム内の枠を除く(Issue #226)。
  // 予定直後の枠や翌日以降の枠は変更しない。詳細と単体テストは calculateBookingSlots を参照。
  const slots = calculateBookingSlots({
    events: [...calendarEvents, ...bookingEvents],
    now,
    rangeStart,
    rangeEnd,
    dayStartHour: link.freeTimeOptions.dayStartHour,
    dayEndHour: link.freeTimeOptions.dayEndHour,
    durationMinutes: link.durationMinutes,
    bufferMinutes: link.bufferMinutes,
    availableDays: link.availableDays,
    timezoneOffsetMinutes: JST_OFFSET,
    leadMinutes: BOOKING_LEAD_MINUTES,
    stepMinutes: BOOKING_SLOT_STEP_MINUTES,
  });

  // 一覧に出す枠は、確定時の検査を通るものだけにする (?date= 指定でずれないように)。
  // 予定の取得中に締切を過ぎた枠を返さないよう、現在時刻は取り直す
  const checkedAt = new Date();
  const bookable = slots.filter(
    (slot) =>
      !checkBookingWindow({
        slotStart: new Date(slot.start),
        durationMinutes: link.durationMinutes,
        now: checkedAt,
        leadMinutes: BOOKING_LEAD_MINUTES,
        rangeDays: link.rangeDays,
        dayEndHour: link.freeTimeOptions.dayEndHour,
        timezoneOffsetMinutes: JST_OFFSET,
      }),
  );

  return c.json({ slots: bookable, durationMinutes: link.durationMinutes, title: link.title });
});

publicBookingRoutes.post('/:linkId/book', async (c) => {
  const linkId = c.req.param('linkId');
  const res = await getActiveBookingLink(linkId);
  if (!res.link) return c.json({ error: res.error }, res.statusCode);

  const link = res.link;

  let body: CreateBookingInput;
  try {
    body = (await c.req.json()) as CreateBookingInput;
  } catch {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  if (
    typeof body.guestName !== 'string' ||
    body.guestName.trim().length === 0 ||
    body.guestName.length > 100
  ) {
    return c.json({ error: 'guestName is required (max 100 chars)' }, 400);
  }

  if (!body.slotStart || typeof body.slotStart !== 'string') {
    return c.json({ error: 'slotStart is required' }, 400);
  }

  const slotStart = new Date(body.slotStart);
  if (isNaN(slotStart.getTime())) {
    return c.json({ error: 'Invalid slotStart date' }, 400);
  }

  if (body.guestEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.guestEmail)) {
    return c.json({ error: 'Invalid email format' }, 400);
  }

  if (body.guestMessage && body.guestMessage.length > 1000) {
    return c.json({ error: 'Message too long (max 1000 chars)' }, 400);
  }

  const slotEnd = new Date(slotStart.getTime() + link.durationMinutes * 60000);

  if (slotStart < new Date()) {
    return c.json({ error: 'Cannot book a slot in the past' }, 400);
  }

  // JST基準で営業時間・曜日チェック
  const JST_OFFSET_BOOK = 540;
  const slotInJst = new Date(slotStart.getTime() + JST_OFFSET_BOOK * 60000);
  const slotHour = slotInJst.getUTCHours();
  const slotDay = slotInJst.getUTCDay();
  if (
    slotHour < link.freeTimeOptions.dayStartHour ||
    slotHour >= link.freeTimeOptions.dayEndHour ||
    !link.availableDays.includes(slotDay)
  ) {
    return c.json({ error: 'Slot is outside available hours/days' }, 400);
  }

  // 枠の表示と同じ範囲 (直前の締切・公開日数・営業終了) を、直接の POST にも適用する
  const violation = checkBookingWindow({
    slotStart,
    durationMinutes: link.durationMinutes,
    now: new Date(),
    leadMinutes: BOOKING_LEAD_MINUTES,
    rangeDays: link.rangeDays,
    dayEndHour: link.freeTimeOptions.dayEndHour,
    timezoneOffsetMinutes: JST_OFFSET_BOOK,
  });
  if (violation === 'too-soon') {
    return c.json({ error: 'This time slot is no longer available' }, 409);
  }
  if (violation) {
    return c.json({ error: 'Slot is outside available hours/days' }, 400);
  }

  // 予約直前に外部カレンダー (Google/TimeTree) を再取得し、選択 slot が依然空きであることを
  // 確認する (mirror側の fetchAvailableSlots 再検証と同様のパターン。Codex review P1, Issue #195)
  let externalEvents: CalendarEvent[];
  try {
    externalEvents = await fetchOwnerEvents(
      link.ownerUid,
      link.accountIds,
      link.calendarIdsForAvailability,
      slotStart,
      slotEnd,
      { failClosed: true },
    );
  } catch {
    return c.json({ error: 'Failed to verify slot availability, please try again' }, 502);
  }
  if (hasOverlappingEvent(externalEvents, slotStart, slotEnd)) {
    return c.json({ error: 'This time slot is no longer available' }, 409);
  }

  const db = getDb();
  const bookingId = nanoid(12);

  try {
    // slotStart に下限を付けず全期間をスキャンすると、予約件数の増加に比例して
    // 読み取り件数・レイテンシが線形に悪化する (Issue #197)。実在しうる最長の
    // 予約時間を十分に超える 24h バックストップを設け、真の重複判定は下の
    // `existingEnd > slotStart` フィルタで行う (getConfirmedBookingEventsForOwner と同じ考え方)。
    const overlapQueryLowerBound = new Date(slotStart.getTime() - OVERLAP_LOOKBACK_MS);
    const overlapQuery = db
      .collection('bookings')
      .where('ownerUid', '==', link.ownerUid)
      .where('status', '==', 'confirmed')
      .where('slotStart', '>=', overlapQueryLowerBound)
      .where('slotStart', '<', slotEnd);

    await db.runTransaction(async (tx) => {
      // tx.get で query を実行することで Firestore の serializable isolation を効かせ、
      // 並列リクエスト下でも optimistic locking で二重予約を防ぐ。
      const existingBookings = await tx.get(overlapQuery);

      const hasOverlap = existingBookings.docs.some((doc) => {
        const existingEnd = doc.data().slotEnd.toDate();
        return existingEnd > slotStart;
      });

      if (hasOverlap) throw new Error('SLOT_TAKEN');

      tx.set(db.collection('bookings').doc(bookingId), {
        id: bookingId,
        linkId,
        ownerUid: link.ownerUid,
        guestName: body.guestName,
        guestEmail: body.guestEmail ?? null,
        guestMessage: body.guestMessage ?? null,
        slotStart,
        slotEnd,
        status: 'confirmed',
        calendarEventId: null,
        notificationSentToOwner: false,
        notificationSentToGuest: false,
        createdAt: FieldValue.serverTimestamp(),
      });
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'SLOT_TAKEN') {
      return c.json({ error: 'This time slot is no longer available' }, 409);
    }
    throw err;
  }

  // 予定の作成は応答の前に終える。リクエスト課金の Cloud Run では、
  // 応答後の処理が完走する保証がない。失敗しても booking は確定済み。
  // 予約者を待たせ続けないよう待つ時間には上限を置く。作成は中断しない
  // (中断すると、作成済みなのに記録のない予定が残りうる)。
  const [, ownerDisplayName] = await Promise.all([
    shouldCreateCalendarEvent(link)
      ? waitAtMost(
          createAndRecordCalendarEvent(
            link,
            bookingId,
            body.guestName,
            body.guestMessage,
            slotStart,
            slotEnd,
          ),
          CALENDAR_EVENT_WAIT_MS,
          `calendar event for booking ${bookingId}: account=${link.accountIdForEvent} calendar=${link.calendarIdForEvent}`,
        )
      : Promise.resolve(),
    // ここで失敗させると、予定の作成を待たずに 500 になる
    getOwnerDisplayName(link.ownerUid).catch((err) => {
      console.error(`Failed to read owner name for booking ${bookingId}:`, err);
      return pickOwnerDisplayName(undefined);
    }),
  ]);
  // 通知は非同期処理(失敗してもbookingは確定済み)
  sendBookingNotificationsAsync(
    link,
    bookingId,
    body.guestName,
    body.guestEmail,
    body.guestMessage,
    slotStart,
    slotEnd,
    ownerDisplayName,
  );

  return c.json(
    {
      booking: {
        id: bookingId,
        slotStart: slotStart.toISOString(),
        slotEnd: slotEnd.toISOString(),
        guestName: body.guestName,
        linkTitle: link.title,
        ownerDisplayName,
      },
    },
    201,
  );
});

async function createAndRecordCalendarEvent(
  link: BookingLink,
  bookingId: string,
  guestName: string,
  guestMessage: string | undefined,
  slotStart: Date,
  slotEnd: Date,
): Promise<void> {
  // 呼出側 (POST /:linkId/book) で null チェック済だが、型 narrowing のため再確認
  if (!link.accountIdForEvent || !link.calendarIdForEvent) {
    console.error(
      `createAndRecordCalendarEvent called with null IDs for booking ${bookingId} (link ${link.id})`,
    );
    return;
  }
  try {
    const adapter = await createAdapter(link.ownerUid, link.accountIdForEvent);
    const event = await adapter.createEvent(link.calendarIdForEvent, {
      title: `${link.title} - ${guestName}`,
      description: guestMessage ?? `予約者: ${guestName}`,
      start: slotStart,
      end: slotEnd,
      isAllDay: false,
    });
    // 以降で失敗すると予定が残るので、手作業で特定できる情報をログに出す
    const target = `account=${link.accountIdForEvent} calendar=${link.calendarIdForEvent} event=${event.originalId}`;
    try {
      const db = getDb();
      const ref = db.collection('bookings').doc(bookingId);
      const recorded = await db.runTransaction(async (tx) => {
        const booking = await tx.get(ref);
        if (booking.data()?.status !== 'confirmed') return false;
        tx.update(ref, {
          calendarEventId: event.id,
          calendarEventAccountId: link.accountIdForEvent,
          calendarEventCalendarId: link.calendarIdForEvent,
        });
        return true;
      });
      // 作成中にキャンセルされた予定は、キャンセル側から見えないのでここで削除する
      if (!recorded) {
        await adapter.deleteEvent(link.calendarIdForEvent, event.originalId);
      }
    } catch (err) {
      // 記録はコミット済みの可能性があるため、ここでは予定を削除しない
      console.error(`Calendar event may remain for booking ${bookingId}: ${target}`, err);
    }
  } catch (err) {
    // 応答を受け取れなくても作成が成立している場合があるため、書き込み先も残す
    console.error(
      `Failed to create calendar event for booking ${bookingId}: account=${link.accountIdForEvent} calendar=${link.calendarIdForEvent}`,
      err,
    );
  }
}

// --- 非同期処理 ---

function sendBookingNotificationsAsync(
  link: BookingLink,
  bookingId: string,
  guestName: string,
  guestEmail: string | undefined,
  guestMessage: string | undefined,
  slotStart: Date,
  slotEnd: Date,
  ownerDisplayName: string,
) {
  (async () => {
    const db = getDb();
    const accounts = await listConnectedAccounts(link.ownerUid);
    const googleAccount = accounts.find((a) => a.provider === 'google' && a.isActive);

    if (!googleAccount) {
      console.error(`No Google account for booking notification: ${bookingId}`);
      return;
    }

    let auth: { email: string; accessToken: string };
    if (process.env.E2E_MAIL_MOCK === '1') {
      assertE2EMockSafe('E2E_MAIL_MOCK');
      // E2E: sendEmail 側で Firestore に書き込むだけなので access_token は使われない
      auth = { email: googleAccount.email, accessToken: 'e2e-mock-token' };
    } else {
      try {
        const refreshToken = await getRefreshToken(link.ownerUid, googleAccount.id);
        if (!refreshToken) {
          // refresh_token が Firestore に残っていないケース。再ログインが必要。
          logMailFailure(
            { context: 'booking-auth', recipient: googleAccount.email },
            new Error('no_refresh_token_stored'),
          );
          return;
        }
        const tokens = await refreshAccessToken(refreshToken);
        if (!tokens.access_token) {
          logMailFailure(
            { context: 'booking-auth', recipient: googleAccount.email },
            new Error('empty_access_token'),
          );
          return;
        }
        auth = { email: googleAccount.email, accessToken: tokens.access_token };
      } catch (err) {
        logMailFailure({ context: 'booking-auth', recipient: googleAccount.email }, err);
        return;
      }
    }

    // オーナーへ通知（独立try-catch: error-handling.mdルール遵守）
    try {
      await sendEmail(auth, {
        to: googleAccount.email,
        subject: `新しい予約: ${link.title} - ${guestName}`,
        html: buildBookingNotificationHtml({
          linkTitle: link.title,
          guestName,
          guestEmail,
          guestMessage,
          slotStart,
          slotEnd,
        }),
        context: 'owner-notification',
      });
      await db.collection('bookings').doc(bookingId).update({ notificationSentToOwner: true });
    } catch {
      // sendEmail が context 指定済のため内部で [MAIL-FAIL] 出力済。ここではスタックを握り潰さず無視。
    }

    // ゲストへ確認メール（独立try-catch）
    if (guestEmail) {
      try {
        await sendEmail(auth, {
          to: guestEmail,
          subject: `予約確認: ${link.title}`,
          html: buildBookingConfirmationHtml({
            linkTitle: link.title,
            ownerDisplayName,
            guestName,
            slotStart,
            slotEnd,
            durationMinutes: link.durationMinutes,
          }),
          context: 'guest-confirmation',
        });
        await db.collection('bookings').doc(bookingId).update({ notificationSentToGuest: true });
      } catch {
        // sendEmail 内で [MAIL-FAIL] 出力済
      }
    }
  })();
}
