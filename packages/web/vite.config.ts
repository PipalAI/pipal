import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig, type HtmlTagDescriptor, type Plugin } from 'vite';
import { bundledUiExtensions } from './src/lib/bundled-ui-extensions.ts';
import { extensionPreferencePrefix } from './src/lib/extension-preferences.ts';

function precompress(): Plugin {
  let outDir: string;
  let publicDir: string;
  let publicPaths: string[];
  let brotliQuality: number;
  const compressible = /\.(?:js|css|html)$/;
  const compressors = [
    ['.br', (source: Buffer) => brotliCompressSync(source, { params: { [constants.BROTLI_PARAM_QUALITY]: brotliQuality } })],
    ['.gz', (source: Buffer) => gzipSync(source, { level: 9 })]
  ] as const;
  const bundlePaths = (bundle: object, dir = outDir) =>
    Object.keys(bundle).filter(name => compressible.test(name)).map(name => join(dir, name));
  const files = (dir: string) => existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(entry => !entry.isDirectory() && compressible.test(entry.name))
      .map(entry => join(entry.parentPath, entry.name))
    : [];
  function removeSidecars(path: string) {
    for (const [suffix] of compressors) rmSync(path + suffix, { force: true });
  }
  return {
    name: 'pipal-precompress',
    apply: 'build',
    configResolved(config) {
      brotliQuality = config.build.watch || config.mode === 'test' ? 4 : 11;
      outDir = resolve(config.root, config.build.outDir);
      publicDir = config.build.copyPublicDir ? config.publicDir : '';
    },
    buildStart() {
      // Vite copies public files before rendering the bundle, including in watch mode.
      publicPaths = files(publicDir).map(path => join(outDir, path.slice(publicDir.length)));
      for (const path of publicPaths) removeSidecars(path);
    },
    generateBundle: {
      order: 'post',
      handler(options, bundle, isWrite) {
        if (!isWrite) return;
        for (const path of bundlePaths(bundle, options.dir)) removeSidecars(path);
      }
    },
    writeBundle(options, bundle) {
      for (const path of [...publicPaths, ...bundlePaths(bundle, options.dir)]) {
        try {
          const source = readFileSync(path);
          if (source.length < 1024) continue;
          for (const [suffix, compress] of compressors) {
            const temp = path + suffix + '.tmp';
            try {
              writeFileSync(temp, compress(source));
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
function themeRoots() {
  const roots: { path: string; extension: string }[] = [];
  const active = new URL('./src/.pipal-ui-active/', import.meta.url);
  const approved = existsSync(active) ? readdirSync(active).sort() : [];
  for (const file of approved) {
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
  // Explicit installs get first choice of preferred palette. A Git pin replaces its bundled copy.
  for (const extension of bundledUiExtensions) {
    if (!approved.includes(extension + '.js')) roots.push({ path: `/src/extensions/${extension}/themes`, extension });
  }
  return roots;
}

function workspaceAssets(): Plugin {
  const appearance = new URL('./src/appearance-init.js', import.meta.url);
  const schemes = ['light', 'dark'] as const;
  const sheets = new Map<string, { name: string; extension: string; files: string[] }>();
  let catalog: HtmlTagDescriptor[];
  let base: string;
  return {
    name: 'pipal-workspace-assets',
    apply: 'build',
    configResolved(config) {
      base = config.base;
      if (!/^\/(?:[\w-]+\/)*$/.test(base)) throw new Error('Build with an absolute URL path such as --base=/ai/.');
    },
    buildStart() {
      this.addWatchFile(fileURLToPath(appearance));
      this.emitFile({ type: 'asset', fileName: 'pipal-base-path.txt', source: base + '\n' });
      this.emitFile({ type: 'asset', name: 'appearance-init.js', source: readFileSync(appearance) });
      sheets.clear();
      catalog = [];
      const seen = new Set<string>();
      for (const { path: root, extension } of themeRoots()) {
        // Every active extension has a root here, even without themes. Read only its public
        // labels so Settings can describe it without importing disabled JavaScript.
        const manifest = new URL(`.${root}/../package.json`, import.meta.url);
        if (extension && existsSync(manifest)) {
          const { displayName, description } = JSON.parse(readFileSync(manifest, 'utf8').trim()) ?? {};
          const attrs: Record<string, string> = { name: 'pipal-extension', content: extension };
          if (typeof displayName === 'string') attrs['data-label'] = displayName.trim();
          if (typeof description === 'string') attrs['data-description'] = description.trim();
          if (attrs['data-label'] || attrs['data-description']) catalog.push({ tag: 'meta', injectTo: 'head', attrs });
        }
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
            if (/^\/\* Default theme \*\/$/m.test(css)) attrs['data-preferred'] = 'default';
            else if (/^\/\* Preferred theme \*\/$/m.test(css)) attrs['data-preferred'] = 'true';
            attrs['data-extension'] = extension;
            catalog.push({ tag: 'meta', injectTo: 'head', attrs });
            files.push(path + file);
          }
        }
        if (!files.length) continue;
        // One Vite-processed stylesheet per owner, including its @imports and assets.
        const name = `pipal-themes-${extension}.css`;
        const id = 'virtual:' + root + '/palettes.css';
        sheets.set(id, { name, extension, files });
        this.emitFile({ type: 'chunk', id, name });
      }
    },
    resolveId(id) { if (sheets.has(id)) return id; },
    load(id) { return sheets.get(id)?.files.map(file => `@import "${file}";`).join('\n'); },
    transformIndexHtml(_, { bundle }) {
      const assets = Object.values(bundle!);
      function assetUrl(name: string) {
        const file = assets.find(asset => asset.type === 'asset' && asset.names.includes(name));
        if (!file) throw new Error(`Missing workspace asset ${name}.`);
        return base + file.fileName;
      }
      const tags = [...catalog];
      for (const { name, extension } of sheets.values()) {
        // The head script enables only the selected extensions' stylesheets before paint.
        tags.push({ tag: 'link', injectTo: 'head', attrs: {
          rel: 'stylesheet', href: assetUrl(name), disabled: true, 'data-extension': extension, blocking: 'render'
        } });
      }
      tags.push({ tag: 'script', injectTo: 'head', attrs: { src: assetUrl('appearance-init.js'), 'data-extension-prefix': extensionPreferencePrefix(base) } });
      return tags;
    }
  };
}

export default defineConfig({
  plugins: [workspaceAssets(), precompress(), {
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
