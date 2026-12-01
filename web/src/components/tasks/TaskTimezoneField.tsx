import { useId } from 'react';
import { Input } from '../ui/input';

const commonZones = [
  'UTC',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
];
const zones = Array.from(
  new Set([
    'UTC',
    ...(typeof Intl.supportedValuesOf === 'function'
      ? Intl.supportedValuesOf('timeZone')
      : commonZones),
  ]),
);

export function TaskTimezoneField({
  value,
  onChange,
  fallback,
}: {
  value: string;
  onChange: (value: string) => void;
  fallback: string;
}) {
  const id = useId();
  return (
    <div>
      <label
        htmlFor={id}
        className="mb-1 block text-sm font-medium text-foreground"
      >
        任务时区
      </label>
      <Input
        id={id}
        list={id + '-zones'}
        maxLength={96}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={fallback}
        autoComplete="off"
        spellCheck={false}
      />
      <datalist id={id + '-zones'}>
        {zones.map((zone) => (
          <option key={zone} value={zone} />
        ))}
      </datalist>
    </div>
  );
}
