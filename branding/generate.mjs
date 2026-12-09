import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

// Artwork lives in svg/. Web assets are exports; see README.md before editing.
const sourceDir = join(import.meta.dirname, 'svg');
const publicDir = resolve(import.meta.dirname, '../packages/web/public');
const darkColors = { '#5F7F64': '#A6C5A5', '#87A989': '#789B7D' };

function darkLogo(logo) {
  for (const [light, dark] of Object.entries(darkColors)) {
    if (!logo.includes(light)) throw new Error(`Update darkColors for the logo's new palette: missing ${light}.`);
    logo = logo.replaceAll(light, dark);
  }
  return logo.replace('<title id="title">Pipal logo</title>', '<title id="title">Pipal logo for dark backgrounds</title>');
}

function render(renderer, svg, size, extra = []) {
  try {
    return execFileSync(renderer, ['--format', 'png', '--width', String(size), '--height', String(size), ...extra], {
      input: svg,
      stdio: ['pipe', 'pipe', 'pipe']
    });
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error('PNG and ICO exports need rsvg-convert (librsvg). Use --renderer /path/to/rsvg-convert or --svg-only.');
    }
    throw new Error(`SVG rendering failed: ${error.stderr?.toString().trim() || error.message}`);
  }
}

function icon(frames) {
  // ICO directory followed by independent PNG frames at their native sizes.
  const header = Buffer.alloc(6 + frames.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  frames.forEach(({ size, png }, index) => {
    const entry = 6 + index * 16;
    header[entry] = size;
    header[entry + 1] = size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...frames.map(frame => frame.png)]);
}

function existing(path) {
  try {
    return readFileSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function main() {
  const { values } = parseArgs({ options: {
    check: { type: 'boolean' },
    'svg-only': { type: 'boolean' },
    out: { type: 'string' },
    renderer: { type: 'string', default: 'rsvg-convert' },
    help: { type: 'boolean' }
  } });
  if (values.help) {
    console.log('Usage: pnpm brand [--check] [--svg-only] [--out <public-dir>] [--renderer <path>]');
    return;
  }

  const destination = values.out ? resolve(values.out) : publicDir;
  const logo = readFileSync(join(sourceDir, 'logo.svg'), 'utf8');
  const favicon = readFileSync(join(sourceDir, 'favicon.svg'), 'utf8');
  const assets = new Map([
    ['brand/logo.svg', Buffer.from(logo)],
    ['brand/logo-dark.svg', Buffer.from(darkLogo(logo))],
    ['brand/favicon.svg', Buffer.from(favicon)]
  ]);

  // Render everything before writing, so a missing renderer leaves exports intact.
  if (!values['svg-only']) {
    for (const size of [180, 192, 512]) {
      assets.set(`brand/icon-${size}.png`, render(values.renderer, logo, size));
    }
    assets.set('brand/icon-maskable-512.png', render(values.renderer, logo, 320, [
      '--page-width', '512', '--page-height', '512', '--left', '96', '--top', '96', '--background-color', '#ffffff'
    ]));
    assets.set('favicon.ico', icon([16, 32, 48].map(size => ({
      size, png: render(values.renderer, favicon, size)
    }))));
  }

  const changed = [...assets].filter(([name, bytes]) => !existing(join(destination, name))?.equals(bytes));
  if (values.check) {
    if (changed.length) {
      throw new Error(`Brand exports differ or are missing in ${destination}:\n${changed.map(([name]) => `  ${name}`).join('\n')}\nRun pnpm brand with the same output and renderer options to regenerate.`);
    }
    console.log(`Checked ${assets.size} brand exports in ${destination}.`);
    return;
  }

  for (const [name, bytes] of changed) {
    const path = join(destination, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  console.log(`Updated ${changed.length} of ${assets.size} brand exports in ${destination}.`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
