// This detached supervisor inherits the working directory verified by the development runner.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [directory, lifetime, command] = process.argv.slice(2);
const statusPath = join(directory, 'status.json');
const pendingPath = join(directory, 'status.tmp');
const stopPath = join(directory, 'stop');
const initial = JSON.parse(readFileSync(statusPath, 'utf8'));
const tailBytes = 16 * 1024;
// A member of the command's process group watches the supervisor's pipe. If the
// supervisor dies abruptly, EOF lets it stop the group even if the job is silent.
const guardCommand = `
  ( IFS= read -r -u 3 || kill -KILL -- "-$$" ) &
  exec 3<&-
  exec /bin/bash --noprofile --norc -c "$1"
`;
let tail = Buffer.alloc(0);
let truncated = false;

function record(state, details = {}) {
  // A bounded tail can start in the middle of a UTF-8 character.
  let start = 0;
  if (truncated) while (start < 3 && (tail[start] & 0xc0) === 0x80) start++;
  writeFileSync(pendingPath, JSON.stringify({ ...initial, state, updatedAt: Date.now(), ...details,
    ...(truncated && { outputTruncated: true }), outputTail: tail.toString('utf8', start) }), { mode: 0o600 });
  renameSync(pendingPath, statusPath);
}

async function supervise() {
  if (existsSync(stopPath)) return record('stopped');
  const child = spawn('/bin/bash', ['--noprofile', '--norc', '-c', guardCommand, 'pipal-job', command],
    { detached: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  const capture = chunk => {
    if (tail.length + chunk.length > tailBytes) truncated = true;
    tail = chunk.length >= tailBytes ? chunk.subarray(-tailBytes) : Buffer.concat([tail.subarray(chunk.length - tailBytes), chunk]);
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);

  let killed = false;
  function killGroup() {
    if (killed || !child.pid) return;
    killed = true;
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  child.once('exit', () => {
    killGroup();
    // A process that deliberately leaves the group might still hold an output pipe open.
    setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 500).unref();
  });
  const completion = once(child, 'close');

  let reason, failure;
  function stop(state) {
    // The command can exit before its output pipes close. A later request cannot stop it.
    if (child.exitCode !== null || child.signalCode !== null) return;
    reason ??= state;
    killGroup();
  }
  function update() {
    try {
      if (existsSync(stopPath)) stop('stopped');
      record(reason ? 'stopping' : 'running');
    } catch (error) {
      failure = error;
      stop('failed');
    }
  }
  const interrupted = () => stop('interrupted');
  process.once('SIGTERM', interrupted);
  process.once('SIGHUP', interrupted);
  const timeout = setTimeout(() => stop('timed-out'), Number(lifetime) * 1000);
  const heartbeat = setInterval(update, 1000);
  try {
    update();
    const [exitCode, signal] = await completion;
    if (failure) throw failure;
    // A normal exit can also win the race before Node delivers the exit event.
    record(reason && signal === 'SIGKILL' ? reason : 'exited', { exitCode, signal });
  } finally {
    clearTimeout(timeout);
    clearInterval(heartbeat);
    process.off('SIGTERM', interrupted);
    process.off('SIGHUP', interrupted);
    killGroup();
  }
}

try { await supervise(); }
catch (error) { record('failed', { error: error.message }); }
