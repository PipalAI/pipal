import { statfs } from 'node:fs/promises';
import { arch, cpus, freemem, loadavg, platform, release, totalmem, uptime } from 'node:os';
import { posix, win32 } from 'node:path';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { int, obj, oneOf, opt, str } from '@earendil-works/pi-schema';
import { serviceNamePattern, type RoutineCheck, type RoutineCondition } from '@pipal/core/contracts';
import { runDiagnosticCommand } from './diagnostics-command.ts';

const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
const toMiB = (bytes: number) => Math.round(bytes / (1024 * 1024));

async function hostOverview() {
  const os = platform();
  const root = os === 'win32' ? win32.parse(systemRoot).root : '/';
  const disk = await statfs(root).catch(() => null);
  return {
    platform: os, release: release(), architecture: arch(), logicalCpus: cpus().length,
    uptimeSeconds: Math.floor(uptime()),
    memory: { totalMiB: toMiB(totalmem()), freeMiB: toMiB(freemem()) },
    loadAverage1m5m15m: os === 'win32' ? null : loadavg(),
    rootFilesystem: disk ? { totalMiB: toMiB(disk.blocks * disk.bsize), availableMiB: toMiB(disk.bavail * disk.bsize) } : null
  };
}

type ProcessSample = { pid: number; name: string; rssKiB: number; cpuPercent: number };

const windowsProcessList = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  "Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -Property IDProcess,Name,WorkingSet,PercentProcessorTime -Filter 'IDProcess > 0' | ForEach-Object {",
  "  '{0} {1} {2} {3}' -f $_.IDProcess, ([math]::Floor($_.WorkingSet / 1024)), $_.PercentProcessorTime, $_.Name",
  '}'
].join('\n');

async function topProcesses(sortBy: 'memory' | 'cpu', signal?: AbortSignal) {
  const os = platform();
  let rows: string;
  let cpuMeasure: string;
  if (os === 'darwin' || os === 'linux') {
    // comm contains the executable name (often a full path on macOS). The
    // args/command fields include the entire command line and are never read.
    rows = await runDiagnosticCommand('/bin/ps', ['-A', '-o', 'pid=,rss=,pcpu=,comm='], signal);
    cpuMeasure = os === 'darwin' ? 'Recent decaying average (ps %cpu)' : 'Average over process lifetime (ps %cpu)';
  } else if (os === 'win32') {
    const powershell = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    rows = await runDiagnosticCommand(powershell, ['-NoProfile', '-NonInteractive', '-Command', windowsProcessList], signal);
    cpuMeasure = 'Windows formatted process performance counter (% Processor Time)';
  } else {
    throw new Error('Process diagnostics support macOS, Linux, and Windows.');
  }

  const processes: ProcessSample[] = [];
  for (const line of rows.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const [, pid, rss, cpu, command] = match;
    const executable = os === 'win32' ? win32.basename(command) : posix.basename(command);
    const name = executable.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 128);
    if (name && Number.isFinite(Number(cpu))) {
      processes.push({ pid: Number(pid), name, rssKiB: Number(rss), cpuPercent: Number(cpu) });
    }
  }
  if (!processes.length) throw new Error('The host returned no readable process samples.');
  const metric = sortBy === 'cpu' ? 'cpuPercent' : 'rssKiB';
  processes.sort((a, b) => b[metric] - a[metric] || a.pid - b.pid);
  return { sortedBy: metric, cpuMeasure, processes: processes.slice(0, 10) };
}

const launchStates = new Set(['running', 'not running', 'waiting', 'spawn scheduled', 'spawned', 'exited', 'stopped']);

async function listeningPort(port: number, signal?: AbortSignal) {
  const os = platform();
  if (os === 'darwin') {
    const raw = await runDiagnosticCommand('/usr/sbin/lsof', ['-nP', '-a', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpcn'], signal, true);
    const listeners: { address: string; processes: { pid: number; name: string }[] }[] = [];
    let pid = 0;
    let name = '';
    for (const line of raw.split('\n')) {
      if (/^p\d+$/.test(line)) { pid = Number(line.slice(1)); name = ''; }
      else if (line.startsWith('c')) name = line.slice(1);
      else if (pid && line.startsWith('n')) listeners.push({ address: line.slice(1), processes: [{ pid, name }] });
    }
    return listeners.slice(0, 50);
  }
  if (os === 'linux') {
    const raw = await runDiagnosticCommand('/usr/bin/ss', ['-H', '-ltnp', `sport = :${port}`], signal);
    return raw.trim().split('\n').flatMap(line => {
      const match = /^\S+\s+\d+\s+\d+\s+(\S+)\s+\S+\s*(.*)$/.exec(line);
      if (!match) return [];
      const [, address, owners] = match;
      return [{ address, processes: [...owners.matchAll(/\("([^"]+)",pid=(\d+),fd=\d+\)/g)]
        .slice(0, 20).map(([, name, pid]) => ({ name, pid: Number(pid) })) }];
    }).slice(0, 50);
  }
  if (os === 'win32') {
    const shell = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq ${port}` +
        " | ForEach-Object { '{0} {1}' -f $_.LocalAddress, $_.OwningProcess }"
    ].join('\n');
    const raw = await runDiagnosticCommand(shell, ['-NoProfile', '-NonInteractive', '-Command', script], signal);
    return raw.split(/\r?\n/).flatMap(line => {
      const match = /^(\S+) (\d+)$/.exec(line);
      if (!match) return [];
      const [, ip, pid] = match;
      const address = (ip.includes(':') ? `[${ip}]` : ip) + ':' + port;
      return [{ address, processes: [{ pid: Number(pid) }] }];
    }).slice(0, 50);
  }
  throw new Error('Listener diagnostics support macOS, Linux, and Windows.');
}

async function readServiceStatus(name: string, scope: 'system' | 'user', signal?: AbortSignal) {
  const os = platform();
  if (os === 'darwin') {
    const domain = scope === 'system' ? 'system' : `gui/${process.getuid!()}`;
    const raw = await runDiagnosticCommand('/bin/launchctl', ['print', `${domain}/${name}`], signal);
    // print can contain environment variables and arguments. Only expose known top-level status fields.
    const state = /^\tstate = ([a-z ]+)$/m.exec(raw)?.[1] ?? '';
    const pid = /^\tpid = (\d+)$/m.exec(raw)?.[1];
    return { manager: 'launchd' as const, domain, name, state: launchStates.has(state) ? state : 'unknown', ...(pid && { pid: Number(pid) }) };
  }
  if (os === 'linux') {
    const unit = name.endsWith('.service') ? name : name + '.service';
    const raw = await runDiagnosticCommand('/usr/bin/systemctl', [
      '--' + scope, '--no-pager', 'show', '--property=LoadState,ActiveState,SubState,MainPID', '--', unit
    ], signal);
    const status: { LoadState?: string; ActiveState?: string; SubState?: string; MainPID?: number } = {};
    for (const line of raw.split('\n')) {
      const state = /^(LoadState|ActiveState|SubState)=([a-z][a-z-]{0,63})$/.exec(line);
      if (state) status[state[1] as 'LoadState' | 'ActiveState' | 'SubState'] = state[2];
      const pid = /^MainPID=(\d+)$/.exec(line);
      if (pid) status.MainPID = Number(pid[1]);
    }
    if (!status.LoadState) throw new Error('The systemd manager returned no service load state.');
    return { manager: 'systemd' as const, scope, name: unit, ...status };
  }
  throw new Error('Service lookup requires launchd on macOS or systemd on Linux.');
}

export function supportsServiceChecks() {
  const os = platform();
  return os === 'linux' || os === 'darwin';
}

export async function checkRoutineService({ name, scope = 'system' }: RoutineCondition, signal: AbortSignal): Promise<RoutineCheck['status']> {
  const status = await readServiceStatus(name, scope, signal);
  if (status.manager === 'launchd') {
    if (status.state === 'running') return 'active';
    if (['not running', 'waiting', 'exited', 'stopped'].includes(status.state)) return 'inactive';
  } else if (status.LoadState === 'loaded') {
    const state = status.ActiveState;
    if (state === 'active' || state === 'reloading' || state === 'refreshing') return 'active';
    if (state === 'inactive' || state === 'failed') return 'inactive';
  }
  return 'unavailable';
}

const serviceStatusTool = defineTool({
  name: 'service_status',
  description: 'Look up one service on the Pipal host. Supply a launchd label on macOS or a systemd service name on Linux. Scope defaults to system. User scope selects the current macOS GUI domain or Linux user manager.',
  replay: 'safe',
  parameters: obj({
    name: str({ pattern: serviceNamePattern.source, maxLength: 255 }),
    scope: opt(oneOf(['system', 'user']))
  }),
  async execute({ name, scope = 'system' }, _api, context) {
    return { output: [{ type: 'text', text: JSON.stringify(await readServiceStatus(name, scope, context.abortSignal)) }] };
  }
});

export const systemDiagnosticsExtension = defineExtension({
  name: 'pipal.system-diagnostics',
  tools: [
    defineTool({
      name: 'system_overview',
      description: 'Read the Pipal server host OS, CPU count, load averages, uptime, total and free physical RAM, and root disk capacity. Free RAM alone does not measure memory pressure.',
      parameters: obj({}), replay: 'safe',
      async execute() {
        return { output: [{ type: 'text', text: JSON.stringify(await hostOverview()) }] };
      }
    }),
    defineTool({
      name: 'top_processes',
      description: 'Read the top ten processes visible on the Pipal server host by resident memory or CPU, with process names, PIDs, resident size in KiB, and CPU percentage. RSS can include shared pages.',
      parameters: obj({ sort_by: oneOf(['memory', 'cpu']) }), replay: 'safe',
      async execute({ sort_by }, _api, ctx) {
        return { output: [{ type: 'text', text: JSON.stringify(await topProcesses(sort_by, ctx.abortSignal)) }] };
      }
    }),
    serviceStatusTool,
    defineTool({
      name: 'listening_port',
      description: 'Look up local TCP listeners and their visible process owners for one port on the Pipal host.',
      parameters: obj({ port: int({ minimum: 1, maximum: 65535 }) }), replay: 'safe',
      async execute({ port }, _api, ctx) {
        return { output: [{ type: 'text', text: JSON.stringify({ port, listeners: await listeningPort(port, ctx.abortSignal) }) }] };
      }
    }),
    defineTool({
      name: 'service_logs',
      description: 'Read recent host logs for a systemd service on Linux or an executable name in the macOS unified log. User scope applies to Linux.',
      parameters: obj({
        name: str({ pattern: serviceNamePattern.source, maxLength: 255 }),
        scope: opt(oneOf(['system', 'user'])),
        lines: opt(int({ minimum: 1, maximum: 100 }))
      }), replay: 'safe',
      async execute({ name, scope = 'system', lines = 30 }, _api, ctx) {
        let log: string;
        if (platform() === 'linux') {
          const unit = name.endsWith('.service') ? name : name + '.service';
          log = await runDiagnosticCommand('/usr/bin/journalctl', [
            '--' + scope, '--no-pager', '--output=short-iso', '--unit=' + unit, '--lines=' + lines
          ], ctx.abortSignal);
        } else if (platform() === 'darwin') {
          log = await runDiagnosticCommand('/usr/bin/log', [
            'show', '--last', '5m', '--style', 'compact', '--predicate', `process == "${name}"`
          ], ctx.abortSignal, false, 32 * 1024 * 1024);
          log = log.trimEnd().split('\n').slice(1).slice(-lines).join('\n');
        } else {
          throw new Error('Service logs support macOS and Linux.');
        }
        return { output: [{ type: 'text', text: JSON.stringify({ name, log: log.trim() }) }] };
      }
    })
  ]
});
