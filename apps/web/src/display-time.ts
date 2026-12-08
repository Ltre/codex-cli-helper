const singaporeTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Singapore', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function displayTime(value: string | number) {
  const time = new Date(value);
  return Number.isFinite(time.getTime()) ? singaporeTime.format(time) : '';
}
