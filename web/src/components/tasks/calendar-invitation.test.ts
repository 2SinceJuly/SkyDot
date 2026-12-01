import { expect, it } from 'vitest';
import { readInvitations } from './calendar-invitation';

const event = (lines: string[]) =>
  ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n');
const file = (...contents: string[]) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', ...contents, 'END:VCALENDAR'].join('\r\n');

it('reads the first occurrence of an ambiguous IANA time and preserves escaped folded titles', () => {
  const input = file(
    event([
      'UID:one',
      'DTSTART;TZID=America/New_York:20301103T013000',
      'SUMMARY:团队\\,季度',
      ' 评审',
    ]),
  );
  expect(readInvitations(input, 'Asia/Shanghai')).toEqual([
    {
      title: '团队,季度评审',
      start: Date.parse('2030-11-03T05:30:00Z'),
      zone: 'America/New_York',
    },
  ]);
});

it('resolves embedded offsets, UTC and floating city time independently', () => {
  const zone = [
    'BEGIN:VTIMEZONE',
    'TZID:Office/Fixed',
    'BEGIN:STANDARD',
    'DTSTART:19700101T000000',
    'TZOFFSETFROM:+0545',
    'TZOFFSETTO:+0545',
    'END:STANDARD',
    'END:VTIMEZONE',
  ].join('\r\n');
  const input = file(
    zone,
    event([
      'UID:one',
      'SUMMARY:办公室',
      'DTSTART;TZID=Office/Fixed:20300612T090000',
    ]),
    event(['UID:two', 'SUMMARY:伦敦', 'DTSTART:20300612T090000Z']),
    event(['UID:three', 'SUMMARY:本地', 'DTSTART:20300612T090000']),
  );
  expect(
    readInvitations(input, 'Asia/Shanghai').map((row) => [
      row.title,
      row.start,
    ]),
  ).toEqual([
    ['本地', Date.parse('2030-06-12T01:00:00Z')],
    ['办公室', Date.parse('2030-06-12T03:15:00Z')],
    ['伦敦', Date.parse('2030-06-12T09:00:00Z')],
  ]);
});

it('suppresses a superseded invitation, explains unsupported meetings, and accepts a detached occurrence', () => {
  const start = 'DTSTART:20300612T090000Z';
  const rows = readInvitations(
    file(
      event([
        'UID:x',
        'SEQUENCE:2',
        'STATUS:CANCELLED',
        'SUMMARY:已取消',
        start,
      ]),
      event(['UID:x', 'SEQUENCE:1', 'SUMMARY:旧版本', start]),
      event(['UID:daily', 'SUMMARY:例会', 'RRULE:FREQ=DAILY', start]),
      event([
        'UID:daily',
        'SUMMARY:单场改期',
        'RECURRENCE-ID:20300613T090000Z',
        'DTSTART:20300613T130000Z',
      ]),
      event(['UID:all', 'SUMMARY:周年', 'DTSTART;VALUE=DATE:20300612']),
      event([
        'UID:z',
        'SUMMARY:时区异常',
        'DTSTART;TZID=Unknown/Zone:20300612T090000',
      ]),
    ),
    'Asia/Shanghai',
  );
  expect(rows.map((row) => row.title)).not.toContain('旧版本');
  expect(rows.find((row) => row.title === '已取消')?.reason).toMatch(/取消/);
  expect(rows.find((row) => row.title === '例会')?.reason).toMatch(/重复/);
  expect(rows.find((row) => row.title === '周年')?.reason).toMatch(/全天/);
  expect(rows.find((row) => row.title === '时区异常')?.reason).toMatch(/时区/);
  expect(rows.find((row) => row.title === '单场改期')?.start).toBe(
    Date.parse('2030-06-13T13:00:00Z'),
  );
});
