// Keep the service entry point stable when the build layout changes.
const entry = process.env.NODE_ENV === 'production' ? '../dist/server.mjs' : './start.mjs';
await import(entry);
