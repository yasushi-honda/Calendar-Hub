import { describe, it, expect } from 'vitest';
import type { CalendarEvent } from '@calendar-hub/shared';
import { buildUserPrompt, SYSTEM_PROMPT } from '../prompts.js';

describe('AI に渡す日時の表記', () => {
  it('予定と空き時間を日本時間(+09:00)で渡す', () => {
    const start = new Date('2027-01-03T23:00:00Z');
    const end = new Date('2027-01-04T15:00:00Z');
    const prompt = buildUserPrompt({
      profile: null,
      events: [{ title: '予定', start, end } as CalendarEvent],
      freeSlots: [{ start, end, durationMinutes: 960 }],
    });

    expect(prompt.match(/2027-01-04T08:00:00\+09:00/g)).toHaveLength(2);
    expect(prompt.match(/2027-01-05T00:00:00\+09:00/g)).toHaveLength(2);
    expect(prompt).not.toContain('Z"');
  });

  it('返答の日時も日本時間にするよう指示する', () => {
    expect(SYSTEM_PROMPT).toContain('+09:00');
  });
});
