import { defineConfig } from 'vite';

export default defineConfig({
  envDir: false,
  publicDir: false,
  ssr: { noExternal: true },
  build: {
    ssr: 'src/start.mjs',
    target: 'esnext',
    rolldownOptions: {
      // Native bindings, package-relative workers and optional heavy transports load from disk.
      external: [
        /^@earendil-works\/pi-codemode(?:\/|$)/, '@earendil-works/pi-mcp',
        '@earendil-works/pi-durable/images/pi-images/node', '@simplewebauthn/server', 'image-size',
        '@napi-rs/canvas', /^pdfjs-dist(?:\/|$)/, 'smol-toml'
      ],
      // All entry points resolve ../src/ workers from the same depth as the source modules.
      output: {
        entryFileNames: 'server.mjs', chunkFileNames: '[name]-[hash].mjs',
        // One emoji in a comment can make V8 store the entire chunk as two-byte text.
        charset: 'ascii', comments: { jsdoc: false }
      }
    }
  }
});
