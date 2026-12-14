import ICAL from 'ical.js';
import { Temporal } from '@js-temporal/polyfill';

export type Invitation =
  | { title: string; start: number; zone: string; reason?: never }
  | { title: string; reason: string; start?: never; zone?: never };

function textValue(component: ICAL.Component, name: string) {
  return String(component.getFirstPropertyValue(name) ?? '');
}

function readEvent(
  event: ICAL.Component,
  localZone: string,
  cancelled: boolean,
): Invitation {
  const title =
    textValue(event, 'summary').replace(/\s+/g, ' ').trim() || '未命名会议';
  if (cancelled || textValue(event, 'status').toUpperCase() === 'CANCELLED')
    return { title, reason: '会议已取消' };
  if (event.hasProperty('rrule') || event.hasProperty('rdate'))
    return { title, reason: '重复会议，请导出需要提醒的单场邀请' };
  const prop = event.getFirstProperty('dtstart');
  if (!prop) return { title, reason: '缺少开始时间' };
  if (prop.type === 'date')
    return { title, reason: '全天事件，请手动选择提醒时间' };
  try {
    const raw = prop.toJSON()[3];
    if (typeof raw !== 'string') throw new Error();
    const tzid = prop.getParameter('tzid');
    const utc = raw.endsWith('Z');
    const wall = Temporal.PlainDateTime.from(raw.replace(/Z$/, ''));
    const declared = typeof tzid === 'string' ? tzid : '';
    const custom = declared && event.getTimeZoneByID(declared);
    const start = custom
      ? (prop.getFirstValue() as ICAL.Time).toUnixTime() * 1000
      : wall.toZonedDateTime(utc ? 'UTC' : declared || localZone)
          .epochMilliseconds;
    if (!Number.isFinite(start)) throw new Error();
    return {
      title,
      start,
      zone: utc ? 'UTC' : declared || `本机 ${localZone}`,
    };
  } catch {
    return { title, reason: '开始时间或时区无法识别' };
  }
}

export function readInvitations(
  source: string,
  localZone: string,
): Invitation[] {
  const calendar = new ICAL.Component(
    ICAL.parse(source.replace(/^\uFEFF/, '')),
  );
  if (calendar.name !== 'vcalendar')
    throw new Error('请选择 iCalendar 日历邀请文件');
  const events = calendar.getAllSubcomponents('vevent');
  if (!events.length) throw new Error('这份日历没有会议场次');
  if (events.length > 500)
    throw new Error('场次超过 500 个，请单独导出需要的会议');
  const latest = new Map<
    string,
    { event: ICAL.Component; sequence: number; stamp: string }
  >();
  for (const [index, event] of events.entries()) {
    const uid = textValue(event, 'uid');
    const key = JSON.stringify([
      uid || index,
      textValue(event, 'recurrence-id'),
    ]);
    const previous = latest.get(key);
    const sequence = Number(textValue(event, 'sequence')) || 0;
    const stamp = textValue(event, 'dtstamp');
    if (
      previous &&
      (previous.sequence > sequence ||
        (previous.sequence === sequence &&
          (previous.stamp > stamp ||
            (previous.stamp === stamp &&
              textValue(previous.event, 'status').toUpperCase() ===
                'CANCELLED'))))
    )
      continue;
    latest.set(key, { event, sequence, stamp });
  }
  const cancelled = textValue(calendar, 'method').toUpperCase() === 'CANCEL';
  return Array.from(latest.values(), ({ event }) =>
    readEvent(event, localZone, cancelled),
  ).sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity));
}
