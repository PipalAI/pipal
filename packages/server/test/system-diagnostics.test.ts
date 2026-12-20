import { compile } from '@earendil-works/pi-schema';
import { platform } from 'node:os';
import { beforeEach, expect, it, vi } from 'vitest';
import { runDiagnosticCommand } from '../src/diagnostics-command.ts';
import { checkRoutineService, systemDiagnosticsExtension } from '../src/system-diagnostics.ts';

vi.mock('node:os', async importOriginal => ({ ...await importOriginal<typeof import('node:os')>(), platform: vi.fn() }));
vi.mock('../src/diagnostics-command.ts', () => ({ runDiagnosticCommand: vi.fn() }));

const signal = new AbortController().signal;
async function invoke(name: string, args: object = {}) {
  const tool = systemDiagnosticsExtension.tools?.find(tool => tool.name === name)!;
  type Args = Parameters<typeof tool.execute>;
  const result = await tool.execute(args as Args[0], {} as Args[1], { abortSignal: signal } as Args[2]);
  expect(result.output).toEqual([{ type: 'text', text: expect.any(String) }]);
  const part = result.output?.[0];
  if (part?.type !== 'text') throw new Error('Expected a text result.');
  return JSON.parse(part.text);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(platform).mockReturnValue(process.platform);
});

it('measures host memory, CPUs, uptime and the root volume', async () => {
  const host = await invoke('system_overview');
  expect(host.platform).toBe(process.platform);
  expect(host.memory.totalMiB).toBeGreaterThan(0);
  expect(host.memory.freeMiB).toBeLessThanOrEqual(host.memory.totalMiB);
  expect(host.logicalCpus).toBeGreaterThan(0);
  expect(host.uptimeSeconds).toBeGreaterThanOrEqual(0);
  expect(host.rootFilesystem.totalMiB).toBeGreaterThan(0);
  expect(host.rootFilesystem.availableMiB).toBeLessThanOrEqual(host.rootFilesystem.totalMiB);
  expect(runDiagnosticCommand).not.toHaveBeenCalled();
});

it.each(['darwin', 'linux'] as const)('ranks the ten largest RSS values numerically on %s and returns only executable basenames', async os => {
  vi.mocked(platform).mockReturnValue(os);
  const rows = Array.from({ length: 12 }, (_, i) => `${i + 1} ${512 * i} 0.1 /private/An App ${i + 1}`);
  vi.mocked(runDiagnosticCommand).mockResolvedValue(['malformed', ...rows].join('\n'));
  const top = await invoke('top_processes', { sort_by: 'memory' });
  expect(runDiagnosticCommand).toHaveBeenCalledWith('/bin/ps', ['-A', '-o', 'pid=,rss=,pcpu=,comm='], signal);
  expect(top.sortedBy).toBe('rssKiB');
  expect(top.processes).toEqual(rows.slice(2).reverse().map((_, index) => ({
    pid: 12 - index, name: `An App ${12 - index}`, cpuPercent: 0.1, rssKiB: 512 * (11 - index)
  })));
});

it('ranks CPU separately and labels Linux process lifetime averaging', async () => {
  vi.mocked(platform).mockReturnValue('linux');
  vi.mocked(runDiagnosticCommand).mockResolvedValue('1 1000 9.5 init\n2 100 105.6 compile');
  const top = await invoke('top_processes', { sort_by: 'cpu' });
  expect(top.processes[0]).toEqual({ pid: 2, name: 'compile', rssKiB: 100, cpuPercent: 105.6 });
  expect(top.cpuMeasure).toContain('lifetime');
});

it('uses a fixed noninteractive performance counter query on Windows', async () => {
  vi.mocked(platform).mockReturnValue('win32');
  vi.mocked(runDiagnosticCommand).mockResolvedValue('42 32768 4 Worker\r\n1 512 0 System');
  const top = await invoke('top_processes', { sort_by: 'memory' });
  expect(runDiagnosticCommand).toHaveBeenCalledWith(expect.stringMatching(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/),
    ['-NoProfile', '-NonInteractive', '-Command', expect.stringContaining('Win32_PerfFormattedData_PerfProc_Process')], signal);
  expect(top.processes[0]).toEqual({ pid: 42, name: 'Worker', rssKiB: 32768, cpuPercent: 4 });
});

it('reports a collection error when the host returns no process samples', async () => {
  vi.mocked(platform).mockReturnValue('linux');
  vi.mocked(runDiagnosticCommand).mockResolvedValue('no valid samples');
  await expect(invoke('top_processes', { sort_by: 'memory' })).rejects.toThrow('no readable process samples');
});

it('reports launchd state without exposing arguments, environment, or nested service data', async () => {
  vi.mocked(platform).mockReturnValue('darwin');
  vi.mocked(runDiagnosticCommand).mockResolvedValue([
    'system/com.example.demo = {', '\tstate = running', '\tpid = 803',
    '\targuments = {', '\t\t/usr/bin/private', '\t}', '\tenvironment = {',
    '\t\tTOKEN => secret', '\t}', '\tgroup = {', '\t\tstate = waiting', '\t}', '}'
  ].join('\n'));
  const service = await invoke('service_status', { name: 'com.example.demo' });
  expect(runDiagnosticCommand).toHaveBeenCalledWith('/bin/launchctl', ['print', 'system/com.example.demo'], signal);
  expect(service).toEqual({ manager: 'launchd', domain: 'system', name: 'com.example.demo', state: 'running', pid: 803 });
});

it('requests only four systemd properties for one exact unit in the selected manager', async () => {
  vi.mocked(platform).mockReturnValue('linux');
  vi.mocked(runDiagnosticCommand).mockResolvedValue('SubState=running\nMainPID=123\nLoadState=loaded\nActiveState=active\nEnvironment=TOKEN=secret');
  const service = await invoke('service_status', { name: 'worker@instance', scope: 'user' });
  expect(runDiagnosticCommand).toHaveBeenCalledWith('/usr/bin/systemctl', [
    '--user', '--no-pager', 'show', '--property=LoadState,ActiveState,SubState,MainPID', '--', 'worker@instance.service'
  ], signal);
  expect(service).toEqual({
    manager: 'systemd', scope: 'user', name: 'worker@instance.service', SubState: 'running',
    MainPID: 123, LoadState: 'loaded', ActiveState: 'active'
  });
});

it('reports stable service states and distinguishes missing or transitional units from outages', async () => {
  const condition = { kind: 'service', name: 'worker', scope: 'user' } as const;
  for (const [os, results] of [
    ['linux', [
      ['LoadState=loaded\nActiveState=active', 'active'], ['LoadState=loaded\nActiveState=reloading', 'active'],
      ['LoadState=loaded\nActiveState=inactive', 'inactive'], ['LoadState=loaded\nActiveState=failed', 'inactive'],
      ['LoadState=loaded\nActiveState=activating', 'unavailable'], ['LoadState=not-found\nActiveState=inactive', 'unavailable']
    ]],
    ['darwin', [['\tstate = running', 'active'], ['\tstate = waiting', 'inactive'], ['\tstate = spawned', 'unavailable']]]
  ] as const) {
    vi.mocked(platform).mockReturnValue(os);
    for (const [raw, status] of results) {
      vi.mocked(runDiagnosticCommand).mockResolvedValueOnce(raw);
      expect(await checkRoutineService(condition, signal)).toBe(status);
    }
  }
});

it.each(['', '--all', '*', 'system/foo', 'x\njournal', 'x;whoami', 'x'.repeat(256)])(
  'rejects invalid service identifier %j in the tool schema', name => {
    for (const tool of systemDiagnosticsExtension.tools!.filter(tool => ['service_status', 'service_logs'].includes(tool.name))) {
      expect(compile(tool.parameters).check({ name })).toBe(false);
    }
  }
);

it('looks up one local TCP listener on macOS', async () => {
  vi.mocked(platform).mockReturnValue('darwin');
  vi.mocked(runDiagnosticCommand).mockResolvedValue('p42\ncnode\nf21\nn127.0.0.1:8080\n');
  expect(await invoke('listening_port', { port: 8080 })).toEqual({
    port: 8080, listeners: [{ address: '127.0.0.1:8080', processes: [{ name: 'node', pid: 42 }] }]
  });
  expect(runDiagnosticCommand).toHaveBeenCalledWith('/usr/sbin/lsof', ['-nP', '-a', '-iTCP:8080', '-sTCP:LISTEN', '-Fpcn'], signal, true);
});

it('reports Linux listeners even when the owner is unavailable', async () => {
  vi.mocked(platform).mockReturnValue('linux');
  vi.mocked(runDiagnosticCommand).mockResolvedValue('LISTEN 0 128 [::1]:8080 [::]:*\n');
  expect(await invoke('listening_port', { port: 8080 })).toEqual({
    port: 8080, listeners: [{ address: '[::1]:8080', processes: [] }]
  });
  expect(runDiagnosticCommand).toHaveBeenCalledWith('/usr/bin/ss', ['-H', '-ltnp', 'sport = :8080'], signal);
});

it('bounds service logs to one named service with a line limit', async () => {
  vi.mocked(platform).mockReturnValue('linux');
  vi.mocked(runDiagnosticCommand).mockResolvedValue('service started\n');
  expect(await invoke('service_logs', { name: 'demo', scope: 'user', lines: 4 })).toEqual({ name: 'demo', log: 'service started' });
  expect(runDiagnosticCommand).toHaveBeenCalledWith('/usr/bin/journalctl', [
    '--user', '--no-pager', '--output=short-iso', '--unit=demo.service', '--lines=4'
  ], signal);
});

it('filters macOS unified logs by process name and returns the requested tail', async () => {
  vi.mocked(platform).mockReturnValue('darwin');
  vi.mocked(runDiagnosticCommand).mockResolvedValue('header\nfirst entry\nlast entry\n');
  expect(await invoke('service_logs', { name: 'demo', lines: 1 })).toEqual({ name: 'demo', log: 'last entry' });
  expect(runDiagnosticCommand).toHaveBeenCalledWith('/usr/bin/log', [
    'show', '--last', '5m', '--style', 'compact', '--predicate', 'process == "demo"'
  ], signal, false, 32 * 1024 * 1024);
  expect(await invoke('service_logs', { name: 'demo' })).toEqual({ name: 'demo', log: 'first entry\nlast entry' });
  vi.mocked(runDiagnosticCommand).mockResolvedValueOnce('header\n');
  expect(await invoke('service_logs', { name: 'demo' })).toEqual({ name: 'demo', log: '' });
});

it('keeps the newest service log text in valid JSON within Pi’s byte limit', async () => {
  vi.mocked(platform).mockReturnValue('linux');
  const name = 'x'.repeat(255);
  const exact = 'a'.repeat(50 * 1024 - Buffer.byteLength(JSON.stringify({ name, log: '' })));
  vi.mocked(runDiagnosticCommand).mockResolvedValueOnce(exact);
  expect(await invoke('service_logs', { name })).toEqual({ name, log: exact });
  for (const log of [exact, 'event '.repeat(9000), '🌿'.repeat(15000), '\u0001'.repeat(9000)]) {
    const text = log + '\nmost recent event';
    vi.mocked(runDiagnosticCommand).mockResolvedValueOnce(text);
    const result = await invoke('service_logs', { name });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(50 * 1024);
    expect(result).toMatchObject({ name, truncated: true });
    expect(result.log.isWellFormed()).toBe(true);
    expect(result.log.endsWith('most recent event')).toBe(true);
    expect(text.endsWith(result.log)).toBe(true);
  }
});
