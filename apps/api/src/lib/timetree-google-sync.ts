import type { CalendarAdapter } from '@calendar-hub/calendar-sdk';
import type { CalendarEvent, SyncAction } from '@calendar-hub/shared';
import { getDb } from './firebase-admin.js';
import { FieldValue } from 'firebase-admin/firestore';
import { nanoid } from 'nanoid';

/**
 * sync 完了後の整合性チェック。
 *
 * 健全: tt == taggedBefore + created - deleted + untaggedMatched
 * 乖離: 何らかの理由でTT側の件数が反映できていない（静かな欠落疑い）
 *
 * 前提:
 * - `stats.updated` はタグ付きの予定だけが対象で taggedBefore に含まれるため、計算に入れない
 *   (タグの付け替えがあっても件数は変わらない)。タグのない予定にタグを付ける変更を
 *   入れる場合は再検討が必要。
 * - `ttCount` は展開後の有効なTTイベント数。RRULE展開で SKIP されたイベントは含まれないため、
 *   SYNC-GAP と RRULE-SKIP は独立したアラートとして扱う（ADR-006 参照）。
 */
export function computeSyncGap(input: {
  ttCount: number;
  taggedBefore: number;
  created: number;
  deleted: number;
  /** タグのない予定と対応したため、作成もタグ付けもしなかった TT イベント数 */
  untaggedMatched: number;
}): { hasGap: boolean; diff: number } {
  const postSyncTagged = input.taggedBefore + input.created - input.deleted;
  const diff = input.ttCount - postSyncTagged - input.untaggedMatched;
  return { hasGap: diff !== 0, diff };
}

/**
 * 何らかの理由 (プロセスクラッシュ等) でリースが解放されなかった場合のフェイルセーフ。
 * 通常の同期処理時間を十分に超える値を取り、放置されたリースが後続の同期を
 * 永久にブロックしないようにする。
 */
export const SYNC_LEASE_STALE_MS = 10 * 60 * 1000; // 10分

/**
 * syncConfig 単位でリース(実行中フラグ)を取得してよいかを判定する純粋関数。
 *
 * 従来の `lastSyncedAt` 経過時間チェックのみでは check-then-act になっており、
 * Cloud Scheduler の再試行や並列呼び出し時に同一 syncConfig が二重処理され
 * うるレースコンディションがあった (Issue #196)。インターバル未経過に加えて
 * 「有効なリースが既に存在する (＝他の実行が処理中)」場合も取得不可とする。
 */
export function shouldAcquireSyncLease(params: {
  lastSyncedAtMs: number | undefined;
  syncIntervalMinutes: number | undefined;
  syncLeaseAtMs: number | undefined;
  nowMs: number;
}): boolean {
  const intervalMs = (params.syncIntervalMinutes ?? 5) * 60_000;
  if (params.nowMs - (params.lastSyncedAtMs ?? 0) < intervalMs) {
    return false;
  }
  if (
    params.syncLeaseAtMs !== undefined &&
    params.nowMs - params.syncLeaseAtMs < SYNC_LEASE_STALE_MS
  ) {
    return false;
  }
  return true;
}

/**
 * syncConfig document 単位でリースをトランザクションで取得する。判定
 * (`shouldAcquireSyncLease`) とリース書き込みを同一トランザクション内で行う
 * ことで、読み取り〜更新の間に他の実行が割り込む check-then-act を防ぐ。
 * 取得できた場合のみ true を返し、呼び出し元は同期処理本体を開始してよい。
 */
export async function acquireSyncLease(ownerUid: string, docId: string): Promise<boolean> {
  const db = getDb();
  const configRef = db.collection('users').doc(ownerUid).collection('syncConfig').doc(docId);

  return db.runTransaction(async (tx) => {
    const doc = await tx.get(configRef);
    if (!doc.exists) return false;
    const data = doc.data()!;

    const acquired = shouldAcquireSyncLease({
      lastSyncedAtMs: data.lastSyncedAt?.toDate?.().getTime(),
      syncIntervalMinutes: data.syncIntervalMinutes,
      syncLeaseAtMs: data.syncLeaseAt?.toDate?.().getTime(),
      nowMs: Date.now(),
    });
    if (!acquired) return false;

    tx.update(configRef, { syncLeaseAt: FieldValue.serverTimestamp() });
    return true;
  });
}

/**
 * 同期処理完了 (成功/失敗いずれも) 後にリースを解放する。失敗時は呼び出し元が
 * `lastSyncedAt` を更新しないため、次回インターバル判定で再試行対象になる。
 */
export async function releaseSyncLease(ownerUid: string, docId: string): Promise<void> {
  const db = getDb();
  await db
    .collection('users')
    .doc(ownerUid)
    .collection('syncConfig')
    .doc(docId)
    .update({ syncLeaseAt: FieldValue.delete() });
}

/**
 * TimeTreeからイベント取得。
 * 全カレンダーの全イベントを集約。
 */
export async function fetchTimeTreeEvents(
  ttAdapter: CalendarAdapter,
  timeMin: Date,
  timeMax: Date,
): Promise<CalendarEvent[]> {
  const calendars = await ttAdapter.listCalendars();
  const allEvents: CalendarEvent[] = [];

  for (const cal of calendars) {
    try {
      const events = await ttAdapter.listEvents(cal.id, timeMin, timeMax);
      allEvents.push(...events);
    } catch (err) {
      console.error(`Failed to fetch TimeTree calendar ${cal.id}:`, err);
      // 部分的な結果で差分を取ると、欠けた予定が Google 側から削除される。この回の同期全体を失敗させる
      throw err;
    }
  }

  return allEvents;
}

/**
 * Googleからイベント取得。
 * extendedProperties.private.timetreeId でタグ付けされたイベントを特定。
 */
export async function fetchGoogleEvents(
  ggAdapter: CalendarAdapter,
  calendarId: string,
  timeMin: Date,
  timeMax: Date,
): Promise<{
  events: CalendarEvent[];
  tagged: Set<string>;
  tagMap: Map<string, CalendarEvent>;
}> {
  const events = await ggAdapter.listEvents(calendarId, timeMin, timeMax);
  const tagged = new Set<string>();
  const tagMap = new Map<string, CalendarEvent>();

  for (const event of events) {
    const timetreeId = event.extendedProperties?.private?.timetreeId;
    if (timetreeId) {
      tagged.add(event.originalId);
      tagMap.set(timetreeId, event);
    }
  }

  return { events, tagged, tagMap };
}

/** イベントのマッチングキー（title + start + end） */
function eventKey(e: CalendarEvent): string {
  if (e.isAllDay) {
    const tz = 'Asia/Tokyo';
    return `${e.title}|${toDateStr(e.start, tz)}|${toDateStr(e.end, tz)}`;
  }
  return `${e.title}|${e.start.getTime()}|${e.end.getTime()}`;
}

/** 全日イベント用: タイムゾーン安全な日付文字列（YYYY-MM-DD） */
function toDateStr(d: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year')!.value;
  const m = parts.find((p) => p.type === 'month')!.value;
  const dd = parts.find((p) => p.type === 'day')!.value;
  return `${y}-${m}-${dd}`;
}

/** Google Meetが自動付与するdescription末尾メタデータを除去 */
function stripGoogleMeetMetadata(desc: string | undefined): string | undefined {
  if (!desc) return desc;
  return desc.replace(/-::~:~::~:~:~:~:~:~:~:~:~:~[\s\S]*$/, '').trim() || undefined;
}

/** 更新理由の内訳。予定の内容はログに出せないため、項目ごとの件数だけを数える */
export interface SyncDiffCounts {
  title: number;
  isAllDay: number;
  description: number;
  /** description の差分のうち、TimeTree 側が空のもの */
  descriptionTtEmpty: number;
  start: number;
  end: number;
  /** timetreeId の付け替え */
  retag: number;
}

/** イベント内容で差分のある項目を返す（空なら更新不要） */
function diffFields(ttEvent: CalendarEvent, ggEvent: CalendarEvent): (keyof SyncDiffCounts)[] {
  const fields: (keyof SyncDiffCounts)[] = [];
  if (ttEvent.title !== ggEvent.title) fields.push('title');
  if (ttEvent.isAllDay !== ggEvent.isAllDay) fields.push('isAllDay');

  // description比較: 両側のMeetメタデータを除去して比較
  const ttDesc = stripGoogleMeetMetadata(ttEvent.description) || undefined;
  const ggDesc = stripGoogleMeetMetadata(ggEvent.description) || undefined;
  if (ttDesc !== ggDesc) fields.push(ttDesc ? 'description' : 'descriptionTtEmpty');

  const sameTime =
    ttEvent.isAllDay && ggEvent.isAllDay
      ? (a: Date, b: Date) => toDateStr(a, 'Asia/Tokyo') === toDateStr(b, 'Asia/Tokyo')
      : (a: Date, b: Date) => a.getTime() === b.getTime();
  if (!sameTime(ttEvent.start, ggEvent.start)) fields.push('start');
  if (!sameTime(ttEvent.end, ggEvent.end)) fields.push('end');

  return fields;
}

/**
 * TimeTree vs Google の差分検出（2段階マッチング）。
 * 1. timetreeIdタグベースマッチ（一次）
 * 2. title+start+endフォールバックマッチ（二次：タグで対応が付かなかったもの）
 *    - 同期済み（タグ付き）の予定: timetreeId タグを付け替える
 *    - タグのない予定（手動の予定など）: 重複作成を避けるだけで、変更しない。
 *      タグを付けると以後の上書き・削除の対象になってしまう
 */
export function buildSyncActions(
  ttEvents: CalendarEvent[],
  ggEvents: CalendarEvent[],
  taggedGoogleIds: Set<string>,
  tagMap?: Map<string, CalendarEvent>,
): {
  toCreate: SyncAction[];
  toUpdate: SyncAction[];
  toDelete: SyncAction[];
  untaggedMatched: number;
  diffCounts: SyncDiffCounts;
} {
  const toCreate: SyncAction[] = [];
  const toUpdate: SyncAction[] = [];
  const toDelete: SyncAction[] = [];
  let untaggedMatched = 0;
  const diffCounts: SyncDiffCounts = {
    title: 0,
    isAllDay: 0,
    description: 0,
    descriptionTtEmpty: 0,
    start: 0,
    end: 0,
    retag: 0,
  };

  const matchedGoogleOriginalIds = new Set<string>();
  const ttTagMap = tagMap ?? new Map<string, CalendarEvent>();

  // Google側をtitle+start+endで索引（フォールバック用、同一キー複数対応）
  const ggByKey = new Map<string, CalendarEvent[]>();
  for (const e of ggEvents) {
    const k = eventKey(e);
    const arr = ggByKey.get(k);
    if (arr) arr.push(e);
    else ggByKey.set(k, [e]);
  }

  // 一次: timetreeIdタグでマッチ。フォールバックに一致先を奪われないよう、全件を先に確定する
  const unmatchedTtEvents: CalendarEvent[] = [];
  for (const ttEvent of ttEvents) {
    const taggedGgEvent = ttTagMap.get(ttEvent.originalId);

    if (!taggedGgEvent) {
      unmatchedTtEvents.push(ttEvent);
      continue;
    }

    matchedGoogleOriginalIds.add(taggedGgEvent.originalId);

    const fields = diffFields(ttEvent, taggedGgEvent);
    for (const field of fields) diffCounts[field]++;

    if (fields.length > 0) {
      toUpdate.push({
        type: 'update',
        eventId: taggedGgEvent.originalId,
        title: ttEvent.title,
        timetreeId: ttEvent.originalId,
        startTime: ttEvent.start,
        endTime: ttEvent.end,
        description: stripGoogleMeetMetadata(ttEvent.description) || undefined,
        isAllDay: ttEvent.isAllDay,
      });
    }
  }

  // 二次: title+start+endフォールバックマッチ（同一キー複数対応）
  for (const ttEvent of unmatchedTtEvents) {
    const candidates = (ggByKey.get(eventKey(ttEvent)) ?? []).filter(
      (e) => !matchedGoogleOriginalIds.has(e.originalId),
    );
    const syncedEvent = candidates.find((e) => taggedGoogleIds.has(e.originalId));
    const ggEvent = syncedEvent ?? candidates[0];

    if (!ggEvent) {
      toCreate.push({
        type: 'create',
        title: ttEvent.title,
        timetreeId: ttEvent.originalId,
        startTime: ttEvent.start,
        endTime: ttEvent.end,
        description: ttEvent.description,
        isAllDay: ttEvent.isAllDay,
      });
      continue;
    }

    matchedGoogleOriginalIds.add(ggEvent.originalId);

    if (!syncedEvent) {
      untaggedMatched++;
      continue;
    }

    // timetreeId が変わった同期済み予定に、新しいタグを付け直す
    diffCounts.retag++;
    for (const field of diffFields(ttEvent, syncedEvent)) diffCounts[field]++;
    toUpdate.push({
      type: 'update',
      eventId: syncedEvent.originalId,
      title: ttEvent.title,
      timetreeId: ttEvent.originalId,
      startTime: ttEvent.start,
      endTime: ttEvent.end,
      description: ttEvent.description,
      isAllDay: ttEvent.isAllDay,
    });
  }

  // タグ付きGoogleイベントのうちマッチしなかったもの → 削除
  for (const ggEvent of ggEvents) {
    if (
      taggedGoogleIds.has(ggEvent.originalId) &&
      !matchedGoogleOriginalIds.has(ggEvent.originalId)
    ) {
      toDelete.push({
        type: 'delete',
        eventId: ggEvent.originalId,
        title: ggEvent.title,
        timetreeId: ggEvent.originalId,
        startTime: ggEvent.start,
        endTime: ggEvent.end,
        isAllDay: ggEvent.isAllDay,
      });
    }
  }

  return { toCreate, toUpdate, toDelete, untaggedMatched, diffCounts };
}

/**
 * アクションをGoogle側で実行。
 * extendedProperties.private.timetreeId でタグ付け。
 */
export async function executeSyncActions(
  ggAdapter: CalendarAdapter,
  googleCalendarId: string,
  actions: {
    toCreate: SyncAction[];
    toUpdate: SyncAction[];
    toDelete: SyncAction[];
  },
): Promise<{
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
}> {
  let created = 0;
  let updated = 0;
  let deleted = 0;
  let skipped = 0;

  for (const action of actions.toCreate) {
    try {
      await ggAdapter.createEvent(googleCalendarId, {
        title: action.title,
        description: action.description,
        start: action.startTime,
        end: action.endTime,
        isAllDay: action.isAllDay,
        extendedProperties: { private: { timetreeId: action.timetreeId } },
      });
      created++;
    } catch (err) {
      console.error(`Failed to create event ${action.title}:`, err);
      skipped++;
    }
  }

  for (const action of actions.toUpdate) {
    try {
      if (!action.eventId) {
        console.error(`Update action missing eventId: ${action.title}`);
        skipped++;
        continue;
      }

      await ggAdapter.updateEvent(googleCalendarId, action.eventId, {
        title: action.title,
        description: action.description,
        start: action.startTime,
        end: action.endTime,
        isAllDay: action.isAllDay,
        extendedProperties: { private: { timetreeId: action.timetreeId } },
      });
      updated++;
    } catch (err) {
      console.error(`Failed to update event ${action.eventId}:`, err);
      skipped++;
    }
  }

  for (const action of actions.toDelete) {
    try {
      if (!action.eventId) {
        console.error(`Delete action missing eventId: ${action.title}`);
        skipped++;
        continue;
      }

      await ggAdapter.deleteEvent(googleCalendarId, action.eventId);
      deleted++;
    } catch (err) {
      console.error(`Failed to delete event ${action.eventId}:`, err);
      skipped++;
    }
  }

  return { created, updated, deleted, skipped };
}

/**
 * 同期ログをFirestoreに記録。
 */
export async function recordSyncLog(
  syncConfigId: string,
  ownerUid: string,
  status: 'success' | 'partial' | 'failed',
  stats: { created: number; updated: number; deleted: number; skipped: number },
  durationMs: number,
  errorMessage?: string,
): Promise<void> {
  const db = getDb();
  const logId = nanoid(12);

  await db
    .collection('syncLogs')
    .doc(logId)
    .set({
      id: logId,
      syncConfigId,
      ownerUid,
      status,
      eventsCreated: stats.created,
      eventsUpdated: stats.updated,
      eventsDeleted: stats.deleted,
      eventsSkipped: stats.skipped,
      errorMessage: errorMessage ?? null,
      executedAt: FieldValue.serverTimestamp(),
      durationMs,
    });
}
