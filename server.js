// Health listener only. The bot itself is untouched and runs from src/index.js.
// Hosting platforms route traffic to process.env.PORT and expect a reply there.
import http from 'http';

const port = Number(process.env.PORT) || 3000;
http
  .createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('ok');
  })
  .listen(port, () => console.log('[health] listening on ' + port));

import('./src/index.js').catch((err) => {
  console.error('[fatal] bot failed to start', err);
  process.exit(1);
});
