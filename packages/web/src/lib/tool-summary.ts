import { visibleArguments } from '@pipal/core/contracts';

function excerpt(value: string) {
  const plain = value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  const line = visibleArguments(plain).arguments.replace(/\s+/gu, ' ').trim();
  return line.length > 140 ? line.slice(0, 139) + '…' : line;
}

export function toolPurpose(name: string, args?: string) {
  if (!args) return '';
  try {
    const values = JSON.parse(args);
    const field = (key: string): string => typeof values?.[key] === 'string' ? values[key].trim() : '';
    switch (name) {
      case 'bash':
      case 'bash_background':
      case 'powershell': return excerpt(field('description') || field('command'));
      case 'background_jobs': return field('id') ? excerpt('Check job ' + field('id')) : 'List background jobs';
      case 'stop_background_job': return excerpt('Stop job ' + field('id'));
      case 'git_clone': return field('directory') && excerpt('Clone ' + field('directory'));
      case 'delegate': return excerpt(field('task'));
      case 'continue_delegate': return excerpt('Continue task ' + field('id') + ' · ' + field('task'));
      case 'wait_delegate': return excerpt('Wait for task ' + field('id'));
      case 'delegation_status': return excerpt('Check task ' + field('id'));
      case 'cancel_delegate': return excerpt('Stop task ' + field('id'));
      case 'read':
      case 'workspace_read': return field('path') && excerpt('Read ' + field('path'));
      case 'edit': return field('path') && excerpt('Edit ' + field('path'));
      case 'write': return field('path') && excerpt('Write ' + field('path'));
      case 'ls':
      case 'workspace_list': return excerpt('List ' + (field('path') || '.'));
      case 'find':
      case 'grep': return field('pattern') && excerpt('Find ' + field('pattern'));
      default: return '';
    }
  } catch { return ''; } // Older transcript clients can supply plain text arguments.
}

// A carriage return rewinds the cursor. Read updates from newest to oldest,
// keeping only the suffix left uncovered by later writes.
function progressLine(line: string) {
  let shown = '';
  let end = line.length;
  while (end > 0) {
    const start = line.lastIndexOf('\r', end - 1) + 1;
    shown += line.slice(start + shown.length, end);
    end = start - 1;
  }
  return shown;
}

export function toolText(body: string) {
  if (!body.includes('\r')) return body;
  if (!body.includes('\n')) return progressLine(body);
  // Normalize Windows line endings, then visit only lines with progress updates.
  const text = body.replace(/\r\n/g, '\n');
  let shown = '';
  let start = 0;
  for (let cr = text.indexOf('\r'); cr >= 0; cr = text.indexOf('\r', start)) {
    const line = text.lastIndexOf('\n', cr) + 1;
    const newline = text.indexOf('\n', cr);
    const end = newline < 0 ? text.length : newline;
    shown += text.slice(start, line);
    shown += progressLine(text.slice(line, end));
    start = end;
  }
  return shown + text.slice(start);
}

/** Show actual output when an exit code is the only diagnostic. Pi appends other
 * diagnostics (e.g. timeouts and file errors) in a final harness block. */
export function toolOutcome(name: string, text: string, failed: boolean) {
  text = text.trimEnd();
  const content = /[^\s[\]{}(),;]/;
  const substantive = (line: string) => content.test(line);
  const showTail = failed || name === 'bash' || name === 'powershell' || name === 'git_clone';
  // A successful command or file read usually needs just one line of the log.
  if (!failed && !text.endsWith('</harness>')) {
    const at = showTail ? text.length : text.search(content);
    const end = showTail ? -1 : text.indexOf('\n', at);
    const line = text.slice(text.lastIndexOf('\n', at) + 1, end < 0 ? undefined : end);
    if (substantive(line)) return excerpt(line);
  }
  const lines = text.split('\n');
  const block = lines.at(-1) === '</harness>' ? lines.lastIndexOf('<harness>') : -1;
  const output = block < 0 ? lines : lines.slice(0, block);
  const diagnostics = block < 0 ? [] : lines.slice(block + 1, -1);
  const diagnostic = (diagnostics.find(line => line.startsWith('[error] ')) ?? diagnostics[0])?.replace(/^\[\w+\] /, '');
  if (failed && diagnostic && !/^Project command exited with code \d+\.$/.test(diagnostic)) return excerpt(diagnostic);
  const error = failed && output.find(line => /\b(?:\w*error|fatal):\s/i.test(line));
  if (error) return excerpt(error);

  const line = showTail ? output.findLast(substantive) : output.find(substantive);
  return excerpt(line ?? output.find(line => line.trim()) ?? diagnostic ?? '');
}
