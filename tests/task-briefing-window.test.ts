import { expect, test } from 'vitest';
import { briefingWindow } from '../src/task-briefing.js';

test.each([
  [
    '2026-03-08T16:00Z',
    'America/New_York',
    '2026-03-07T05:00Z',
    '2026-03-09T04:00Z',
  ],
  [
    '2026-11-01T20:00Z',
    'America/New_York',
    '2026-10-31T04:00Z',
    '2026-11-02T05:00Z',
  ],
  [
    '2026-10-04T04:00Z',
    'Australia/Lord_Howe',
    '2026-10-02T13:30Z',
    '2026-10-04T13:00Z',
  ],
  [
    '2011-12-30T15:00Z',
    'Pacific/Apia',
    '2011-12-29T10:00Z',
    '2011-12-31T10:00Z',
  ],
])('uses local day boundaries for %s in %s', (now, zone, since, next) => {
  expect(briefingWindow(zone, new Date(now))).toMatchObject({
    since: new Date(since).toISOString(),
    nextDay: new Date(next).toISOString(),
  });
});
