import { expect, test } from 'vitest';
import { briefingDayToDeliver } from '../src/briefing-delivery.js';
const settings = {
  frequency: 'weekdays' as const,
  time: '08:30',
  timeZone: 'Asia/Kathmandu',
};
test('only catches up a due local day and skips weekends across a UTC boundary', () => {
  expect(
    briefingDayToDeliver(settings, new Date('2026-12-04T02:44:59Z')),
  ).toBeNull();
  expect(briefingDayToDeliver(settings, new Date('2026-12-04T02:45:00Z'))).toBe(
    '2026-12-04',
  );
  expect(
    briefingDayToDeliver(settings, new Date('2026-12-05T03:00:00Z')),
  ).toBeNull();
  expect(briefingDayToDeliver(settings, new Date('2026-12-07T02:45:03Z'))).toBe(
    '2026-12-07',
  );
  expect(
    briefingDayToDeliver(
      { ...settings, frequency: 'daily', time: '00:01' },
      new Date('2026-12-04T18:16:04Z'),
    ),
  ).toBe('2026-12-05');
});
test('a repeated New York hour uses one civil date and a skipped hour follows the cron clock', () => {
  const rule = {
    frequency: 'daily' as const,
    time: '01:30',
    timeZone: 'America/New_York',
  };
  expect(briefingDayToDeliver(rule, new Date('2026-11-01T05:30:01Z'))).toBe(
    '2026-11-01',
  );
  expect(briefingDayToDeliver(rule, new Date('2026-11-01T06:30:01Z'))).toBe(
    '2026-11-01',
  );
  expect(
    briefingDayToDeliver(
      { ...rule, time: '02:30' },
      new Date('2026-03-08T07:30:01Z'),
    ),
  ).toBe('2026-03-08');
});
