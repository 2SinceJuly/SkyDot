import { readInvitations } from './calendar-invitation';

self.onmessage = async ({
  data,
}: MessageEvent<{ file: File; zone: string }>) => {
  try {
    const rows = readInvitations(await data.file.text(), data.zone);
    self.postMessage({ rows });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    self.postMessage({
      error: /^(请选择|这份日历|场次超过)/.test(message)
        ? message
        : '无法读取日历格式，请重新导出 .ics 邀请。',
    });
  }
};
