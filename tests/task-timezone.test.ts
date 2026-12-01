import { describe, expect, test } from 'vitest';
import { onceScheduleInstant, taskTimezone } from '../src/task-timezone.js';

describe('one-time task clock times', () => {
  test('resolves two local mornings independently, including a fractional offset', () => {
    const at = '2030-01-10T09:00:38.042';
    expect(onceScheduleInstant(at, 'America/New_York')).toBe(
      '2030-01-10T14:00:38.042Z',
    );
    expect(onceScheduleInstant(at, 'Asia/Tokyo')).toBe(
      '2030-01-10T00:00:38.042Z',
    );
    expect(onceScheduleInstant(at, 'Asia/Kathmandu')).toBe(
      '2030-01-10T03:15:38.042Z',
    );
    expect(onceScheduleInstant(at, null)).toBe(new Date(at).toISOString());
  });
  test('rejects missing and repeated local times, including half-hour transitions', () => {
    expect(() =>
      onceScheduleInstant('2028-03-12T02:30', 'America/New_York'),
    ).toThrow('跳过');
    expect(() =>
      onceScheduleInstant('2028-11-05T01:30', 'America/New_York'),
    ).toThrow('两次');
    expect(() =>
      onceScheduleInstant('2028-04-02T01:45', 'Australia/Lord_Howe'),
    ).toThrow('两次');
    expect(() =>
      onceScheduleInstant('2028-10-01T02:15', 'Australia/Lord_Howe'),
    ).toThrow('跳过');
    expect(
      onceScheduleInstant('2028-11-05T01:30:00-04:00', 'America/New_York'),
    ).toBe('2028-11-05T05:30:00.000Z');
    expect(
      onceScheduleInstant('2028-11-05T01:30:00-05:00', 'America/New_York'),
    ).toBe('2028-11-05T06:30:00.000Z');
    expect(onceScheduleInstant('2028-11-05T06:30:00Z', 'Asia/Tokyo')).toBe(
      '2028-11-05T06:30:00.000Z',
    );
  });
  test('validates zone, aliases and calendar errors without silently changing the date', () => {
    expect(taskTimezone('US/Eastern')).toBe('America/New_York');
    expect(taskTimezone('UTC')).toBe('UTC');
    expect(taskTimezone(null)).toBeNull();
    for (const bad of ['', 'Mars/Phobos', '+03:00', 7, {}])
      expect(() => taskTimezone(bad)).toThrow('IANA');
    for (const bad of [
      '0',
      '2028-02-31T09:00',
      '2028-02-31T09:00Z',
      '2028-01-01',
    ]) {
      expect(() => onceScheduleInstant(bad, 'Asia/Tokyo')).toThrow();
    }
  });
});
