import { expect, it } from 'vitest';
import { describeSchedule, frequencyOf } from '../src/lib/routine-schedule';

const cron = (expression: string) => ({ kind: 'cron' as const, expression, timezone: 'Asia/Kolkata' });

it('recognizes simple day lists and describes the selected days in calendar order', () => {
  expect(frequencyOf(cron('05  08 * * 4,2'))).toEqual({ frequency: 'weekly', day: '2,4', time: '08:05' });
  expect(describeSchedule(cron('5 8 * * 2,4'))).toBe('Tue, Thu at 08:05 · Asia/Kolkata');
  expect(describeSchedule(cron('0 9 * * 0,6'))).toBe('Sat, Sun at 09:00 · Asia/Kolkata');
  expect(frequencyOf(cron('0 9 * * 6,7')).day).toBe('0,6');
  expect(describeSchedule(cron('0 9 * * 0'))).toBe('Sunday at 09:00 · Asia/Kolkata');
  expect(describeSchedule(cron('0 9 * * 1-5'))).toBe('Weekdays at 09:00 · Asia/Kolkata');
  expect(describeSchedule(cron('0 9 * * *'))).toBe('Daily at 09:00 · Asia/Kolkata');
});

it('keeps other cron expressions in the custom editor', () => {
  for (const expression of ['*/5 8 * * 2,4', '0 8 2 * 2,4', '0 8 * * 1-3,5', '0 8 * * 2,,4', '0 8 * * 2,8',
    '0 8 * * 2,2', '0 8 * * 0,7', '0 26 * * 2,4']) {
    expect(frequencyOf(cron(expression)).frequency).toBe('cron');
    expect(describeSchedule(cron(expression))).toBe(expression + ' · Asia/Kolkata');
  }
});
