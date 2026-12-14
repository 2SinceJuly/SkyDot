import { DateTime } from 'luxon';

/** Null keeps the deployment's existing scheduling rules for legacy tasks. */
export function taskTimezone(value: unknown): string | null {
  if (value == null) return null;
  if (
    typeof value === 'string' &&
    /^[A-Za-z][A-Za-z0-9_+\-/]{0,95}$/.test(value)
  ) {
    try {
      return new Intl.DateTimeFormat('en', {
        timeZone: value,
      }).resolvedOptions().timeZone;
    } catch {
      /* ICU does not recognize this name. */
    }
  }
  throw new Error(
    '请输入有效的 IANA 时区，例如 Asia/Shanghai 或 America/New_York。',
  );
}

/** An explicit offset denotes an instant, even when the associated zone changes. */
export function onceScheduleInstant(
  value: string,
  zone: string | null,
): string {
  if (!zone) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime()))
      throw new Error(`Invalid timestamp: ${value}`);
    return date.toISOString();
  }
  if (/(?:Z|[+-]\d\d:?\d\d)$/i.test(value)) {
    const absolute = DateTime.fromISO(value, { setZone: true });
    if (!absolute.isValid) throw new Error(`Invalid timestamp: ${value}`);
    return absolute.toJSDate().toISOString();
  }
  const wall = DateTime.fromISO(value, { zone: 'UTC' });
  const local = DateTime.fromISO(value, { zone });
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?$/.test(value) ||
    !wall.isValid ||
    !local.isValid
  ) {
    throw new Error('请输入带日期与钟点的本地时间，或带 UTC 偏移的 ISO 时间。');
  }
  if (
    local.setZone('UTC', { keepLocalTime: true }).toMillis() !== wall.toMillis()
  ) {
    throw new Error(`${zone} 在该日期跳过了这个当地时间，请选其他时间。`);
  }
  if (local.getPossibleOffsets().length !== 1) {
    throw new Error(
      `${zone} 在该日期出现两次这个当地时间，请明确 UTC 偏移或选其他时间。`,
    );
  }
  return local.toJSDate().toISOString();
}
