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

// Keeps the free instance awake so it does not spin down and lose the local files.
const self = process.env.SELF_PING_URL || 'https://wa-telegram-bot-zkad.onrender.com/';
setInterval(() => {
  fetch(self).catch(() => {});
}, 4 * 60 * 1000);

import('./src/index.js').catch((err) => {
  console.error('[fatal] bot failed to start', err);
  process.exit(1);
});
