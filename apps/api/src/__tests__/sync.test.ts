import { describe, it, expect, vi } from 'vitest';
import {
  buildSyncActions,
  executeSyncActions,
  computeSyncGap,
  fetchTimeTreeEvents,
  fetchGoogleEvents,
  shouldAcquireSyncLease,
  SYNC_LEASE_STALE_MS,
} from '../lib/timetree-google-sync.js';
import type { CalendarEvent } from '@calendar-hub/shared';
import type { CalendarAdapter } from '@calendar-hub/calendar-sdk';

describe('Sync Logic', () => {
  const createEvent = (overrides?: Partial<CalendarEvent>): CalendarEvent => ({
    id: 'event-1',
    source: 'google' as const,
    originalId: 'original-1',
    calendarId: 'cal-1',
    title: 'Meeting',
    start: new Date('2026-03-24T09:00:00Z'),
    end: new Date('2026-03-24T10:00:00Z'),
    isAllDay: false,
    status: 'confirmed' as const,
    ...overrides,
  });

  describe('buildSyncActions - fallback matching (no tagMap)', () => {
    it('should detect new events (not in Google)', () => {
      const ttEvent = createEvent({ originalId: 'tt-1', title: 'TimeTree Event' });

      const { toCreate, toUpdate, toDelete } = buildSyncActions([ttEvent], [], new Set<string>());

      expect(toCreate).toHaveLength(1);
      expect(toCreate[0]?.title).toBe('TimeTree Event');
      expect(toUpdate).toHaveLength(0);
      expect(toDelete).toHaveLength(0);
    });

    // タグのない予定はこの同期が作ったものではない (手動の予定や予約の block event)。
    // タグを付けると、TimeTree 側の削除で手動の予定まで消える
    it('タグのない一致予定は変更せず、重複も作らない', () => {
      const ttEvent = createEvent({ originalId: 'tt-1', description: 'from TimeTree' });
      const ggEvent = createEvent({ id: 'gg-1', originalId: 'gg-manual', description: 'memo' });

      const result = buildSyncActions([ttEvent], [ggEvent], new Set<string>());

      expect(result.toCreate).toHaveLength(0);
      expect(result.toUpdate).toHaveLength(0);
      expect(result.toDelete).toHaveLength(0);
      expect(result.untaggedMatched).toBe(1);
    });

    it('手動の予定1件は、同名・同時刻の TT 予定を1件だけ引き受ける', () => {
      const result = buildSyncActions(
        [createEvent({ originalId: 'tt-1' }), createEvent({ originalId: 'tt-2' })],
        [createEvent({ originalId: 'gg-manual' })],
        new Set<string>(),
      );

      expect(result.toCreate).toMatchObject([{ timetreeId: 'tt-2' }]);
      expect(result.toUpdate).toHaveLength(0);
      expect(result.toDelete).toHaveLength(0);
      expect(result.untaggedMatched).toBe(1);
    });

    it('別の timetreeId が付いた同期済み予定は、タグを付け替える', () => {
      const ttEvent = createEvent({ originalId: 'tt-new' });
      const ggEvent = createEvent({ originalId: 'gg-synced' });

      const result = buildSyncActions(
        [ttEvent],
        [ggEvent],
        new Set(['gg-synced']),
        new Map([['tt-old', ggEvent]]),
      );

      expect(result.toUpdate).toMatchObject([{ eventId: 'gg-synced', timetreeId: 'tt-new' }]);
      expect(result.toCreate).toHaveLength(0);
      expect(result.toDelete).toHaveLength(0);
      expect(result.untaggedMatched).toBe(0);
    });

    it('同名・同時刻なら、手動の予定より同期済み予定を優先して対応付ける', () => {
      const manual = createEvent({ originalId: 'gg-manual' });
      const synced = createEvent({ originalId: 'gg-synced' });

      const result = buildSyncActions(
        [createEvent({ originalId: 'tt-new' })],
        [manual, synced],
        new Set(['gg-synced']),
        new Map([['tt-old', synced]]),
      );

      expect(result.toUpdate).toMatchObject([{ eventId: 'gg-synced' }]);
      expect(result.toDelete).toHaveLength(0);
      expect(result.untaggedMatched).toBe(0);
    });

    it('後続の予定のタグ一致先を、先に処理する予定が奪わない', () => {
      const synced = createEvent({ originalId: 'gg-synced' });

      const result = buildSyncActions(
        [createEvent({ originalId: 'tt-new' }), createEvent({ originalId: 'tt-1' })],
        [synced],
        new Set(['gg-synced']),
        new Map([['tt-1', synced]]),
      );

      expect(result.toUpdate).toHaveLength(0);
      expect(result.toCreate).toMatchObject([{ timetreeId: 'tt-new' }]);
      expect(result.toDelete).toHaveLength(0);
    });

    it('should detect deleted tagged events (in Google but not TimeTree)', () => {
      const ggEvent = createEvent({ id: 'gg-1', originalId: 'gg-orig-1' });

      const { toCreate, toUpdate, toDelete } = buildSyncActions(
        [],
        [ggEvent],
        new Set(['gg-orig-1']),
      );

      expect(toCreate).toHaveLength(0);
      expect(toUpdate).toHaveLength(0);
      expect(toDelete).toHaveLength(1);
      expect(toDelete[0]?.title).toBe('Meeting');
    });

    it('should ignore untagged Google events for deletion', () => {
      const ggEvent = createEvent({ id: 'gg-1' });

      const { toDelete } = buildSyncActions([], [ggEvent], new Set<string>());

      expect(toDelete).toHaveLength(0);
    });
  });

  describe('buildSyncActions - tagMap matching (timetreeId-based)', () => {
    it('should match by timetreeId and skip when no content change', () => {
      const ttEvent = createEvent({ originalId: 'tt-1' });
      const ggEvent = createEvent({ id: 'gg-1', originalId: 'gg-orig-1' });
      const tagMap = new Map([['tt-1', ggEvent]]);

      const { toCreate, toUpdate, toDelete } = buildSyncActions(
        [ttEvent],
        [ggEvent],
        new Set(['gg-orig-1']),
        tagMap,
      );

      expect(toCreate).toHaveLength(0);
      expect(toUpdate).toHaveLength(0);
      expect(toDelete).toHaveLength(0);
    });

    it('should update when title changes (matched by timetreeId)', () => {
      const ttEvent = createEvent({ originalId: 'tt-1', title: 'New Title' });
      const ggEvent = createEvent({ id: 'gg-1', originalId: 'gg-orig-1', title: 'Old Title' });
      const tagMap = new Map([['tt-1', ggEvent]]);

      const { toCreate, toUpdate, toDelete } = buildSyncActions(
        [ttEvent],
        [ggEvent],
        new Set(['gg-orig-1']),
        tagMap,
      );

      expect(toCreate).toHaveLength(0);
      expect(toUpdate).toHaveLength(1);
      expect(toUpdate[0]?.title).toBe('New Title');
      expect(toUpdate[0]?.eventId).toBe('gg-orig-1');
      expect(toDelete).toHaveLength(0);
    });

    it('should update when time changes (matched by timetreeId)', () => {
      const ttEvent = createEvent({
        originalId: 'tt-1',
        start: new Date('2026-03-24T11:00:00Z'),
        end: new Date('2026-03-24T12:00:00Z'),
      });
      const ggEvent = createEvent({ id: 'gg-1', originalId: 'gg-orig-1' });
      const tagMap = new Map([['tt-1', ggEvent]]);

      const { toCreate, toUpdate, toDelete } = buildSyncActions(
        [ttEvent],
        [ggEvent],
        new Set(['gg-orig-1']),
        tagMap,
      );

      expect(toCreate).toHaveLength(0);
      expect(toUpdate).toHaveLength(1);
      expect(toDelete).toHaveLength(0);
    });

    it('should delete tagged event when removed from TimeTree', () => {
      const ggEvent = createEvent({ id: 'gg-1', originalId: 'gg-orig-1' });
      const tagMap = new Map([['tt-1', ggEvent]]);

      const { toCreate, toUpdate, toDelete } = buildSyncActions(
        [],
        [ggEvent],
        new Set(['gg-orig-1']),
        tagMap,
      );

      expect(toCreate).toHaveLength(0);
      expect(toUpdate).toHaveLength(0);
      expect(toDelete).toHaveLength(1);
    });

    it('should handle mixed tagged and untagged events', () => {
      const ttEvents = [
        createEvent({ title: 'Tagged Event', originalId: 'tt-1' }),
        createEvent({
          title: 'New Event',
          originalId: 'tt-2',
          start: new Date('2026-03-24T14:00:00Z'),
          end: new Date('2026-03-24T15:00:00Z'),
        }),
      ];

      const ggEvents = [
        createEvent({ title: 'Tagged Event', id: 'gg-1', originalId: 'gg-orig-1' }),
        createEvent({ title: 'Orphaned', id: 'gg-2', originalId: 'gg-orig-2' }),
      ];

      const tagMap = new Map([['tt-1', ggEvents[0]]]);

      const { toCreate, toUpdate, toDelete } = buildSyncActions(
        ttEvents,
        ggEvents,
        new Set(['gg-orig-1', 'gg-orig-2']),
        tagMap,
      );

      expect(toCreate).toHaveLength(1);
      expect(toCreate[0]?.title).toBe('New Event');
      expect(toUpdate).toHaveLength(0);
      expect(toDelete).toHaveLength(1);
      expect(toDelete[0]?.title).toBe('Orphaned');
    });
  });

  describe('buildSyncActions - 更新理由の内訳', () => {
    const run = (tt: Partial<CalendarEvent>, gg: Partial<CalendarEvent>) => {
      const ggEvent = createEvent({ originalId: 'gg-1', ...gg });
      return buildSyncActions(
        [createEvent({ originalId: 'tt-1', ...tt })],
        [ggEvent],
        new Set(['gg-1']),
        new Map([['tt-1', ggEvent]]),
      ).diffCounts;
    };
    const none = {
      title: 0,
      isAllDay: 0,
      description: 0,
      start: 0,
      end: 0,
      retag: 0,
    };

    it('差分がなければ全項目 0', () => {
      expect(run({}, {})).toEqual(none);
    });

    it('違う項目だけを数える', () => {
      const later = new Date('2026-03-24T11:00:00Z');
      expect(run({ title: 'New', end: later }, {})).toEqual({ ...none, title: 1, end: 1 });
      expect(run({ description: 'a' }, { description: 'b' })).toEqual({
        ...none,
        description: 1,
      });
    });

    // 空の説明は更新で送らないため、差分にすると毎回の同期で更新が繰り返される。
    // Google で書き足した説明は消さずに残す
    it('TimeTree のメモが空なら、Google の説明との違いは更新しない', () => {
      const ggEvent = createEvent({ originalId: 'gg-1', description: 'memo' });

      const { toUpdate, diffCounts } = buildSyncActions(
        [createEvent({ originalId: 'tt-1' })],
        [ggEvent],
        new Set(['gg-1']),
        new Map([['tt-1', ggEvent]]),
      );

      expect(toUpdate).toHaveLength(0);
      expect(diffCounts).toEqual(none);
    });

    it('timetreeId の付け替えは retag として数え、内容の差分も数える', () => {
      const ggEvent = createEvent({ originalId: 'gg-1', description: 'memo' });

      const { diffCounts } = buildSyncActions(
        [createEvent({ originalId: 'tt-new' })],
        [ggEvent],
        new Set(['gg-1']),
        new Map([['tt-old', ggEvent]]),
      );

      expect(diffCounts).toEqual({ ...none, retag: 1 });
    });
  });

  describe('buildSyncActions - all-day events', () => {
    it('should include isAllDay flag in create actions', () => {
      const ttEvent = createEvent({
        originalId: 'tt-1',
        title: 'Holiday',
        isAllDay: true,
        start: new Date('2026-03-24T00:00:00Z'),
        end: new Date('2026-03-25T00:00:00Z'),
      });

      const { toCreate } = buildSyncActions([ttEvent], [], new Set<string>());

      expect(toCreate).toHaveLength(1);
      expect(toCreate[0]?.isAllDay).toBe(true);
    });

    it('should include isAllDay flag in update actions (tagMap match)', () => {
      const ttEvent = createEvent({
        originalId: 'tt-1',
        title: 'Updated Holiday',
        isAllDay: true,
        start: new Date('2026-03-24T00:00:00Z'),
        end: new Date('2026-03-25T00:00:00Z'),
      });
      const ggEvent = createEvent({
        id: 'gg-1',
        originalId: 'gg-orig-1',
        title: 'Old Holiday',
        isAllDay: true,
        start: new Date('2026-03-24T00:00:00Z'),
        end: new Date('2026-03-25T00:00:00Z'),
      });
      const tagMap = new Map([['tt-1', ggEvent]]);

      const { toUpdate } = buildSyncActions([ttEvent], [ggEvent], new Set(['gg-orig-1']), tagMap);

      expect(toUpdate).toHaveLength(1);
      expect(toUpdate[0]?.isAllDay).toBe(true);
    });

    it('should detect isAllDay change as content update', () => {
      const ttEvent = createEvent({
        originalId: 'tt-1',
        isAllDay: true,
        start: new Date('2026-03-24T00:00:00Z'),
        end: new Date('2026-03-25T00:00:00Z'),
      });
      const ggEvent = createEvent({
        id: 'gg-1',
        originalId: 'gg-orig-1',
        isAllDay: false,
        start: new Date('2026-03-24T00:00:00Z'),
        end: new Date('2026-03-25T00:00:00Z'),
      });
      const tagMap = new Map([['tt-1', ggEvent]]);

      const { toUpdate } = buildSyncActions([ttEvent], [ggEvent], new Set(['gg-orig-1']), tagMap);

      expect(toUpdate).toHaveLength(1);
      expect(toUpdate[0]?.isAllDay).toBe(true);
    });

    it('should detect isAllDay change from true to false', () => {
      const ttEvent = createEvent({
        originalId: 'tt-1',
        isAllDay: false,
      });
      const ggEvent = createEvent({
        id: 'gg-1',
        originalId: 'gg-orig-1',
        isAllDay: true,
        start: new Date('2026-03-24T09:00:00Z'),
        end: new Date('2026-03-24T10:00:00Z'),
      });
      const tagMap = new Map([['tt-1', ggEvent]]);

      const { toUpdate } = buildSyncActions([ttEvent], [ggEvent], new Set(['gg-orig-1']), tagMap);

      expect(toUpdate).toHaveLength(1);
      expect(toUpdate[0]?.isAllDay).toBe(false);
    });

    it('should handle mixed all-day and timed events in same batch', () => {
      const ttEvents = [
        createEvent({
          originalId: 'tt-allday',
          title: 'Holiday',
          isAllDay: true,
          start: new Date('2026-03-24T00:00:00Z'),
          end: new Date('2026-03-25T00:00:00Z'),
        }),
        createEvent({
          originalId: 'tt-timed',
          title: 'Meeting',
          isAllDay: false,
          start: new Date('2026-03-24T09:00:00Z'),
          end: new Date('2026-03-24T10:00:00Z'),
        }),
      ];

      const { toCreate } = buildSyncActions(ttEvents, [], new Set<string>());

      expect(toCreate).toHaveLength(2);
      const allDay = toCreate.find((a) => a.title === 'Holiday');
      const timed = toCreate.find((a) => a.title === 'Meeting');
      expect(allDay?.isAllDay).toBe(true);
      expect(timed?.isAllDay).toBe(false);
    });

    it('should preserve isAllDay: false for timed events', () => {
      const ttEvent = createEvent({ originalId: 'tt-1', isAllDay: false });

      const { toCreate } = buildSyncActions([ttEvent], [], new Set<string>());

      expect(toCreate).toHaveLength(1);
      expect(toCreate[0]?.isAllDay).toBe(false);
    });
  });

  describe('executeSyncActions', () => {
    it('should create all-day event with isAllDay: true', async () => {
      const mockAdapter = {
        createEvent: vi.fn().mockResolvedValue({ id: 'new-gg-1' }),
        updateEvent: vi.fn(),
        deleteEvent: vi.fn(),
      } as unknown as CalendarAdapter;

      const actions = {
        toCreate: [
          {
            type: 'create' as const,
            title: 'Holiday',
            timetreeId: 'tt-1',
            startTime: new Date('2026-03-24T00:00:00Z'),
            endTime: new Date('2026-03-25T00:00:00Z'),
            isAllDay: true,
          },
        ],
        toUpdate: [],
        toDelete: [],
      };

      await executeSyncActions(mockAdapter, 'cal-1', actions);

      expect(mockAdapter.createEvent).toHaveBeenCalledWith(
        'cal-1',
        expect.objectContaining({
          isAllDay: true,
        }),
      );
    });

    it('should update all-day event with isAllDay: true', async () => {
      const mockAdapter = {
        createEvent: vi.fn(),
        updateEvent: vi.fn().mockResolvedValue({ id: 'gg-1' }),
        deleteEvent: vi.fn(),
      } as unknown as CalendarAdapter;

      const actions = {
        toCreate: [],
        toUpdate: [
          {
            type: 'update' as const,
            eventId: 'gg-1',
            title: 'Holiday',
            timetreeId: 'tt-1',
            startTime: new Date('2026-03-24T00:00:00Z'),
            endTime: new Date('2026-03-25T00:00:00Z'),
            isAllDay: true,
          },
        ],
        toDelete: [],
      };

      await executeSyncActions(mockAdapter, 'cal-1', actions);

      expect(mockAdapter.updateEvent).toHaveBeenCalledWith(
        'cal-1',
        'gg-1',
        expect.objectContaining({
          isAllDay: true,
        }),
      );
    });

    it('should pass extendedProperties with timetreeId on create', async () => {
      const mockAdapter = {
        createEvent: vi.fn().mockResolvedValue({ id: 'new-gg-1' }),
        updateEvent: vi.fn(),
        deleteEvent: vi.fn(),
      } as unknown as CalendarAdapter;

      const actions = {
        toCreate: [
          {
            type: 'create' as const,
            title: 'New Event',
            timetreeId: 'tt-1',
            startTime: new Date('2026-03-24T09:00:00Z'),
            endTime: new Date('2026-03-24T10:00:00Z'),
            isAllDay: false,
          },
        ],
        toUpdate: [],
        toDelete: [],
      };

      const stats = await executeSyncActions(mockAdapter, 'cal-1', actions);

      expect(stats.created).toBe(1);
      expect(mockAdapter.createEvent).toHaveBeenCalledWith(
        'cal-1',
        expect.objectContaining({
          extendedProperties: { private: { timetreeId: 'tt-1' } },
        }),
      );
    });

    it('should pass extendedProperties with timetreeId on update', async () => {
      const mockAdapter = {
        createEvent: vi.fn(),
        updateEvent: vi.fn().mockResolvedValue({ id: 'gg-1' }),
        deleteEvent: vi.fn(),
      } as unknown as CalendarAdapter;

      const actions = {
        toCreate: [],
        toUpdate: [
          {
            type: 'update' as const,
            eventId: 'gg-1',
            title: 'Updated Event',
            timetreeId: 'tt-1',
            startTime: new Date('2026-03-24T10:00:00Z'),
            endTime: new Date('2026-03-24T11:00:00Z'),
            isAllDay: false,
          },
        ],
        toDelete: [],
      };

      const stats = await executeSyncActions(mockAdapter, 'cal-1', actions);

      expect(stats.updated).toBe(1);
      expect(mockAdapter.updateEvent).toHaveBeenCalledWith(
        'cal-1',
        'gg-1',
        expect.objectContaining({
          extendedProperties: { private: { timetreeId: 'tt-1' } },
        }),
      );
    });

    it('should increment skipped on create failure', async () => {
      const mockAdapter = {
        createEvent: vi.fn().mockRejectedValue(new Error('API error')),
        updateEvent: vi.fn(),
        deleteEvent: vi.fn(),
      } as unknown as CalendarAdapter;

      const actions = {
        toCreate: [
          {
            type: 'create' as const,
            title: 'Failed Event',
            timetreeId: 'tt-1',
            startTime: new Date(),
            endTime: new Date(),
            isAllDay: false,
          },
        ],
        toUpdate: [],
        toDelete: [],
      };

      const stats = await executeSyncActions(mockAdapter, 'cal-1', actions);

      expect(stats.created).toBe(0);
      expect(stats.skipped).toBe(1);
    });

    it('should handle delete action', async () => {
      const mockAdapter = {
        createEvent: vi.fn(),
        updateEvent: vi.fn(),
        deleteEvent: vi.fn().mockResolvedValue(undefined),
      } as unknown as CalendarAdapter;

      const actions = {
        toCreate: [],
        toUpdate: [],
        toDelete: [
          {
            type: 'delete' as const,
            eventId: 'gg-1',
            title: 'Deleted Event',
            timetreeId: 'tt-1',
            startTime: new Date(),
            endTime: new Date(),
            isAllDay: false,
          },
        ],
      };

      const stats = await executeSyncActions(mockAdapter, 'cal-1', actions);

      expect(stats.deleted).toBe(1);
      expect(mockAdapter.deleteEvent).toHaveBeenCalledWith('cal-1', 'gg-1');
    });

    it('should skip action if eventId is missing', async () => {
      const mockAdapter = {
        createEvent: vi.fn(),
        updateEvent: vi.fn(),
        deleteEvent: vi.fn(),
      } as unknown as CalendarAdapter;

      const actions = {
        toCreate: [],
        toUpdate: [
          {
            type: 'update' as const,
            title: 'No ID Event',
            timetreeId: 'tt-1',
            startTime: new Date(),
            endTime: new Date(),
            isAllDay: false,
          },
        ],
        toDelete: [],
      };

      const stats = await executeSyncActions(mockAdapter, 'cal-1', actions);

      expect(stats.skipped).toBe(1);
      expect(mockAdapter.updateEvent).not.toHaveBeenCalled();
    });
  });

  describe('buildSyncActions - duplicate events and all-day fallback', () => {
    it('should fallback-match all-day events despite TZ-shifted timestamps', () => {
      // TimeTree: midnight JST = 2026-03-29T00:00:00+09:00 = 2026-03-28T15:00:00Z
      const ttEvent = createEvent({
        originalId: 'tt-allday-1',
        title: 'Holiday',
        start: new Date('2026-03-28T15:00:00Z'),
        end: new Date('2026-03-29T15:00:00Z'),
        isAllDay: true,
      });
      // Google: midnight UTC = 2026-03-29T00:00:00Z (same date, different timestamp)
      const ggEvent = createEvent({
        originalId: 'gg-allday-1',
        title: 'Holiday',
        start: new Date('2026-03-29T00:00:00Z'),
        end: new Date('2026-03-30T00:00:00Z'),
        isAllDay: true,
      });

      const { toCreate, toUpdate } = buildSyncActions(
        [ttEvent],
        [ggEvent],
        new Set(['gg-allday-1']),
      );

      // Should match via eventKey (not create a duplicate)
      expect(toCreate).toHaveLength(0);
      expect(toUpdate).toHaveLength(1);
      expect(toUpdate[0]?.timetreeId).toBe('tt-allday-1');
    });

    it('should match duplicate TT events to separate GG events (same title+time)', () => {
      const ttEvent1 = createEvent({ originalId: 'tt-1', title: 'Meeting' });
      const ttEvent2 = createEvent({ originalId: 'tt-2', title: 'Meeting' });
      const ggEvent1 = createEvent({ originalId: 'gg-1', title: 'Meeting' });
      const ggEvent2 = createEvent({ originalId: 'gg-2', title: 'Meeting' });

      const { toCreate, toUpdate } = buildSyncActions(
        [ttEvent1, ttEvent2],
        [ggEvent1, ggEvent2],
        new Set(['gg-1', 'gg-2']),
      );

      expect(toCreate).toHaveLength(0);
      expect(toUpdate).toHaveLength(2);
      // Each TT event should match a different GG event
      const matchedGgIds = toUpdate.map((u) => u.eventId);
      expect(new Set(matchedGgIds).size).toBe(2);
    });

    it('should create new event when TT duplicates exceed GG count', () => {
      const ttEvent1 = createEvent({ originalId: 'tt-1', title: 'Meeting' });
      const ttEvent2 = createEvent({ originalId: 'tt-2', title: 'Meeting' });
      const ggEvent1 = createEvent({ originalId: 'gg-1', title: 'Meeting' });

      const { toCreate, toUpdate } = buildSyncActions(
        [ttEvent1, ttEvent2],
        [ggEvent1],
        new Set(['gg-1']),
      );

      expect(toUpdate).toHaveLength(1);
      expect(toCreate).toHaveLength(1);
    });
  });

  describe('computeSyncGap - post-sync consistency check', () => {
    it('健全ケース: tagged==tt（既に全件同期済み）ならgapなし', () => {
      const result = computeSyncGap({
        ttCount: 10,
        taggedBefore: 10,
        created: 0,
        deleted: 0,
        untaggedMatched: 0,
      });
      expect(result.hasGap).toBe(false);
      expect(result.diff).toBe(0);
    });

    it('健全ケース: 全件新規作成（tagged=0, created=tt）でgapなし', () => {
      const result = computeSyncGap({
        ttCount: 5,
        taggedBefore: 0,
        created: 5,
        deleted: 0,
        untaggedMatched: 0,
      });
      expect(result.hasGap).toBe(false);
      expect(result.diff).toBe(0);
    });

    it('健全ケース: 削除込みでも整合（tagged=10, deleted=3, tt=7）', () => {
      const result = computeSyncGap({
        ttCount: 7,
        taggedBefore: 10,
        created: 0,
        deleted: 3,
        untaggedMatched: 0,
      });
      expect(result.hasGap).toBe(false);
      expect(result.diff).toBe(0);
    });

    it('乖離ケース: TT側にあるがGoogleに反映できていない（created不足）→ 正のdiff', () => {
      // 10件TT、5件tagged既存、5件作成予定だが3件しか作れなかった（2件skipped）
      const result = computeSyncGap({
        ttCount: 10,
        taggedBefore: 5,
        created: 3,
        deleted: 0,
        untaggedMatched: 0,
      });
      expect(result.hasGap).toBe(true);
      expect(result.diff).toBe(2);
    });

    it('乖離ケース: 過剰タグ（Google側にTT対応なしのtagged残存）→ 負のdiff', () => {
      const result = computeSyncGap({
        ttCount: 5,
        taggedBefore: 10,
        created: 0,
        deleted: 0,
        untaggedMatched: 0,
      });
      expect(result.hasGap).toBe(true);
      expect(result.diff).toBe(-5);
    });

    it('境界値: 全ゼロでもgapなし', () => {
      const result = computeSyncGap({
        ttCount: 0,
        taggedBefore: 0,
        created: 0,
        deleted: 0,
        untaggedMatched: 0,
      });
      expect(result.hasGap).toBe(false);
      expect(result.diff).toBe(0);
    });

    it('手動の予定と対応した件数は、欠落に数えない', () => {
      const result = computeSyncGap({
        ttCount: 10,
        taggedBefore: 8,
        created: 0,
        deleted: 0,
        untaggedMatched: 2,
      });
      expect(result.hasGap).toBe(false);
      expect(result.diff).toBe(0);
    });

    it('境界値: ±1の差異でも検出する', () => {
      const plus1 = computeSyncGap({
        ttCount: 11,
        taggedBefore: 10,
        created: 0,
        deleted: 0,
        untaggedMatched: 0,
      });
      expect(plus1.hasGap).toBe(true);
      expect(plus1.diff).toBe(1);

      const minus1 = computeSyncGap({
        ttCount: 9,
        taggedBefore: 10,
        created: 0,
        deleted: 0,
        untaggedMatched: 0,
      });
      expect(minus1.hasGap).toBe(true);
      expect(minus1.diff).toBe(-1);
    });
  });

  describe('shouldAcquireSyncLease - リース取得可否判定 (Issue #196: 二重処理防止)', () => {
    const now = new Date('2026-08-01T12:00:00Z').getTime();

    it('初回同期 (lastSyncedAt未設定) かつリースなしなら取得できる', () => {
      const acquired = shouldAcquireSyncLease({
        lastSyncedAtMs: undefined,
        syncIntervalMinutes: 5,
        syncLeaseAtMs: undefined,
        nowMs: now,
      });
      expect(acquired).toBe(true);
    });

    it('インターバル未経過なら取得できない', () => {
      const acquired = shouldAcquireSyncLease({
        lastSyncedAtMs: now - 4 * 60_000, // 4分前 (5分インターバル未経過)
        syncIntervalMinutes: 5,
        syncLeaseAtMs: undefined,
        nowMs: now,
      });
      expect(acquired).toBe(false);
    });

    it('インターバルがちょうど経過した境界では取得できる', () => {
      const acquired = shouldAcquireSyncLease({
        lastSyncedAtMs: now - 5 * 60_000, // ちょうど5分前
        syncIntervalMinutes: 5,
        syncLeaseAtMs: undefined,
        nowMs: now,
      });
      expect(acquired).toBe(true);
    });

    it('有効なリースが存在する場合は取得できない (他の実行が処理中)', () => {
      const acquired = shouldAcquireSyncLease({
        lastSyncedAtMs: now - 10 * 60_000,
        syncIntervalMinutes: 5,
        syncLeaseAtMs: now - 1 * 60_000, // 1分前に取得されたリース (10分の失効猶予内)
        nowMs: now,
      });
      expect(acquired).toBe(false);
    });

    it('リースが失効済み (SYNC_LEASE_STALE_MSを超過) なら取得できる (クラッシュ復旧)', () => {
      const acquired = shouldAcquireSyncLease({
        lastSyncedAtMs: now - 10 * 60_000,
        syncIntervalMinutes: 5,
        syncLeaseAtMs: now - SYNC_LEASE_STALE_MS - 1, // 失効猶予をわずかに超過
        nowMs: now,
      });
      expect(acquired).toBe(true);
    });

    it('リースの失効境界ちょうどでは、失効済み (経過側) とみなし取得できる', () => {
      // インターバル境界 (「ちょうど経過した境界では取得できる」) と同じ扱い:
      // 「ちょうど」は経過側とみなす (hasOverlappingEvent等と同じ境界規約)
      const acquired = shouldAcquireSyncLease({
        lastSyncedAtMs: now - 10 * 60_000,
        syncIntervalMinutes: 5,
        syncLeaseAtMs: now - SYNC_LEASE_STALE_MS, // ちょうど失効猶予分前
        nowMs: now,
      });
      expect(acquired).toBe(true);
    });

    it('syncIntervalMinutes未指定時はデフォルト5分として判定する', () => {
      const tooSoon = shouldAcquireSyncLease({
        lastSyncedAtMs: now - 3 * 60_000,
        syncIntervalMinutes: undefined,
        syncLeaseAtMs: undefined,
        nowMs: now,
      });
      expect(tooSoon).toBe(false);

      const elapsed = shouldAcquireSyncLease({
        lastSyncedAtMs: now - 6 * 60_000,
        syncIntervalMinutes: undefined,
        syncLeaseAtMs: undefined,
        nowMs: now,
      });
      expect(elapsed).toBe(true);
    });
  });
});

describe('fetchTimeTreeEvents', () => {
  const range = [new Date('2026-03-01T00:00:00Z'), new Date('2026-04-01T00:00:00Z')] as const;
  const event = { originalId: 'tt-1' } as CalendarEvent;
  const adapter = (listEvents: CalendarAdapter['listEvents']) =>
    ({
      listCalendars: vi.fn().mockResolvedValue([{ id: 'a' }, { id: 'b' }]),
      listEvents,
    }) as unknown as CalendarAdapter;

  it('全カレンダーの予定をまとめて返す', async () => {
    const listEvents = vi.fn().mockResolvedValue([event]);

    await expect(fetchTimeTreeEvents(adapter(listEvents), ...range)).resolves.toHaveLength(2);
  });

  // 一部だけの結果を返すと、欠けた予定が「削除された」と判定され Google 側が消える
  it('1つでも取得に失敗したら、部分的な結果を返さず失敗する', async () => {
    const listEvents = vi
      .fn()
      .mockResolvedValueOnce([event])
      .mockRejectedValueOnce(new Error('TimeTree listEvents failed: 500'));

    await expect(fetchTimeTreeEvents(adapter(listEvents), ...range)).rejects.toThrow(
      'TimeTree listEvents failed: 500',
    );
  });
});

describe('fetchGoogleEvents', () => {
  // tagged に入った予定だけが上書き・削除の対象になる
  it('timetreeId タグのある予定だけを同期済みとして返す', async () => {
    const synced = {
      originalId: 'gg-synced',
      extendedProperties: { private: { timetreeId: 'tt-1' } },
    } as unknown as CalendarEvent;
    const manual = { originalId: 'gg-manual' } as CalendarEvent;
    const adapter = {
      listEvents: vi.fn().mockResolvedValue([synced, manual]),
    } as unknown as CalendarAdapter;

    const result = await fetchGoogleEvents(adapter, 'cal', new Date(0), new Date(0));

    expect([...result.tagged]).toEqual(['gg-synced']);
    expect([...result.tagMap]).toEqual([['tt-1', synced]]);
  });
});
