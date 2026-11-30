self.addEventListener('fetch', event => {
  const { request } = event;
  // Only the installed app's launch URL needs an offline response.
  if (request.method !== 'GET' || request.mode !== 'navigate' || request.url !== self.registration.scope) return;

  event.respondWith(fetch(request).catch(() => new Response(
    `<!doctype html>
    <html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Pipal is offline</title><main><h1>Can't reach Pipal</h1>
    <p>Check your connection to the workspace server.</p><a href="">Try again</a></main></html>`,
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
  )));
});
