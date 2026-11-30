import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig, type HtmlTagDescriptor, type Plugin } from 'vite';
import { extensionPreferencePrefix } from './src/lib/extension-preferences.ts';

function deploymentPath(): Plugin {
  let base: string;
  return {
    name: 'pipal-deployment-path',
    apply: 'build',
    configResolved(config) {
      base = config.base;
      if (!/^\/(?:[\w-]+\/)*$/.test(base)) throw new Error('Build with an absolute URL path such as --base=/ai/.');
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'pipal-base-path.txt', source: base + '\n' });
    }
  };
}

function precompress(): Plugin {
  let outDir: string;
  let publicDir: string;
  let written = false;
  const compressible = /\.(?:js|css|html)$/;
  const suffixes = ['.br', '.gz'] as const;
  const files = (dir: string) => existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(entry => !entry.isDirectory() && compressible.test(entry.name))
      .map(entry => join(entry.parentPath, entry.name))
    : [];
  function removeSidecars(path: string) {
    for (const suffix of suffixes) rmSync(path + suffix, { force: true });
  }
  return {
    name: 'pipal-precompress',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
      publicDir = config.build.copyPublicDir ? config.publicDir : '';
    },
    buildStart() {
      written = false;
      // Vite copies public files before rendering the bundle, including in watch mode.
      for (const path of files(publicDir)) removeSidecars(join(outDir, path.slice(publicDir.length)));
    },
    generateBundle: {
      order: 'post',
      handler(options, bundle, isWrite) {
        if (!isWrite) return;
        for (const name of Object.keys(bundle).filter(name => compressible.test(name))) {
          removeSidecars(join(options.dir ?? outDir, name));
        }
      }
    },
    writeBundle() { written = true; },
    closeBundle() {
      if (!written) return;
      written = false;
      const paths = files(outDir).sort((a, b) => Number(basename(a) === 'index.html') - Number(basename(b) === 'index.html'));
      for (const path of paths) {
        try {
          const { size, mtimeMs } = statSync(path);
          if (size < 1024) {
            removeSidecars(path);
            continue;
          }
          // Watch builds keep old hashed assets for open tabs.
          if (suffixes.every(suffix => {
            const sidecar = statSync(path + suffix, { throwIfNoEntry: false });
            return sidecar && sidecar.mtimeMs >= mtimeMs;
          })) continue;
          removeSidecars(path);
          const source = readFileSync(path);
          const brotli = brotliCompressSync(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
          const gzip = gzipSync(source, { level: 9 });
          for (const [suffix, compressed] of [['.br', brotli], ['.gz', gzip]] as const) {
            const temp = path + suffix + '.tmp';
            try {
              writeFileSync(temp, compressed);
              renameSync(temp, path + suffix);
            } finally {
              rmSync(temp, { force: true });
            }
          }
        } catch (error) {
          removeSidecars(path);
          this.warn(`Could not precompress ${path}: ${error}`);
        }
      }
    }
  };
}

// Read the activation records written by ui-extension. Old snapshots stay available for
// rollback, so discovering themes by scanning the snapshot directory would leak disabled CSS.
function themeRoots(): { path: string; extension?: string }[] {
  const roots: { path: string; extension?: string }[] = [{ path: '/src/themes' }];
  const active = new URL('./src/.pipal-ui-active/', import.meta.url);
  if (!existsSync(active)) return roots;
  for (const file of readdirSync(active).sort()) {
    if (!/^[a-z][a-z0-9._-]*\.js$/.test(file)) continue;
    const pointer = readFileSync(new URL(file, active), 'utf8');
    const record = /^export const provenance = (.*);$/m.exec(pointer);
    if (!record) continue;
    const { commit } = JSON.parse(record[1]);
    if (typeof commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) {
      const extension = file.slice(0, -3);
      roots.push({ path: `/src/.pipal-ui/${extension}-${commit}/themes`, extension });
    }
  }
  return roots;
}

function workspaceThemes(): Plugin {
  const appearance = new URL('./src/appearance-init.js', import.meta.url);
  const schemes = ['light', 'dark'] as const;
  const sheets = new Map<string, { name: string; extension?: string; files: string[] }>();
  let catalog: HtmlTagDescriptor[];
  let base: string;
  let build: boolean;
  return {
    name: 'pipal-themes',
    configResolved(config) { base = config.base; build = config.command === 'build'; },
    buildStart() {
      if (build) {
        this.addWatchFile(fileURLToPath(appearance));
        this.emitFile({ type: 'asset', name: 'appearance-init.js', source: readFileSync(appearance) });
      }
      sheets.clear();
      catalog = [];
      const seen = new Set<string>();
      for (const { path: root, extension } of themeRoots()) {
        const files: string[] = [];
        for (const scheme of schemes) {
          const path = `${root}/${scheme}/`;
          const directory = new URL('.' + path, import.meta.url);
          if (!existsSync(directory)) continue;
          this.addWatchFile(fileURLToPath(directory));
          for (const file of readdirSync(directory).filter(name => name.endsWith('.css')).sort()) {
            const id = file.slice(0, -4);
            if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
              throw new Error(`Theme filename must use lowercase kebab case: ${path}${file}`);
            }
            if (seen.has(scheme + '/' + id)) throw new Error(`Duplicate ${scheme} theme ID: ${id}`);
            seen.add(scheme + '/' + id);
            const css = readFileSync(new URL(file, directory), 'utf8');
            const label = css.match(/^\s*\/\*\s*Theme:\s*([^*\n]+?)\s*\*\//)?.[1]
              ?? id.split('-').map(word => word[0].toUpperCase() + word.slice(1)).join(' ');
            const attrs: Record<string, string> = { name: 'pipal-theme', content: id, 'data-scheme': scheme, 'data-label': label };
            if (/^\/\* Preferred theme \*\/$/m.test(css)) attrs['data-preferred'] = 'true';
            if (extension) attrs['data-extension'] = extension;
            catalog.push({ tag: 'meta', injectTo: 'head', attrs });
            files.push(path + file);
          }
        }
        if (!files.length) continue;
        // One Vite-processed stylesheet per owner, including its @imports and assets.
        const name = (extension ? 'pipal-themes-' + extension : 'pipal-themes') + '.css';
        const id = 'virtual:' + root + '/palettes.css';
        sheets.set(id, { name, extension, files });
        if (build) this.emitFile({ type: 'chunk', id, name });
      }
    },
    resolveId(id) { if (sheets.has(id)) return id; },
    load(id) { return sheets.get(id)?.files.map(file => `@import "${file}";`).join('\n'); },
    transformIndexHtml(_, { bundle }) {
      const tags = [...catalog];
      for (const { name, extension, files } of sheets.values()) {
        let paths = files;
        if (bundle) {
          const css = Object.values(bundle).find(asset => asset.type === 'asset' && asset.names.includes(name));
          if (!css) throw new Error(`Missing theme stylesheet ${name}.`);
          paths = ['/' + css.fileName];
        }
        for (const path of paths) {
          const attrs: HtmlTagDescriptor['attrs'] = { rel: 'stylesheet', href: base + path.slice(1) };
          if (extension) {
            tags.push({ tag: 'link', injectTo: 'head', attrs: { rel: 'preload', as: 'style', href: attrs.href } });
            Object.assign(attrs, { disabled: true, 'data-extension': extension, blocking: 'render' });
          }
          tags.push({ tag: 'link', injectTo: 'head', attrs });
        }
      }
      let script = 'src/appearance-init.js';
      if (bundle) {
        const asset = Object.values(bundle).find(asset => asset.type === 'asset' && asset.names.includes('appearance-init.js'));
        if (!asset) throw new Error('Missing appearance-init.js asset.');
        script = asset.fileName;
      }
      tags.push({ tag: 'script', injectTo: 'head', attrs: { src: base + script, 'data-extension-prefix': extensionPreferencePrefix(base) } });
      return tags;
    }
  };
}

export default defineConfig({
  plugins: [deploymentPath(), workspaceThemes(), precompress(), {
    name: 'pipal-watch-extension-approvals',
    enforce: 'pre',
    transform(_, id) {
      if (id.endsWith('/src/lib/load-ui-extensions.ts')) {
        this.addWatchFile(fileURLToPath(new URL('./src/.pipal-ui-active/', import.meta.url)));
      }
    }
  }, svelte()],
  build: { outDir: 'build' }
});
