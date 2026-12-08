import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import { db, save, DATA } from './db.js';

const logger = pino({ level: 'silent' });
export const sessions = new Map(); // ownerId -> { sock, status, retries, dead }
let H = {};
export const setHooks = (h) => (H = h);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_MEDIA = 49 * 1024 * 1024; // حد تلجرام للبوتات 50MB

const WRAP = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
];
function unwrap(msg) {
  let cur = msg || {};
  for (let i = 0; i < 5; i++) {
    const k = WRAP.find((w) => cur?.[w]?.message);
    if (!k) break;
    cur = cur[k].message;
  }
  return cur || {};
}

function describe(msg) {
  if (msg.conversation) return { type: 'text', text: msg.conversation };
  if (msg.extendedTextMessage) return { type: 'text', text: msg.extendedTextMessage.text || '' };
  if (msg.imageMessage) return { type: 'image', text: msg.imageMessage.caption || '', media: msg.imageMessage, ext: 'jpg' };
  if (msg.videoMessage) return { type: 'video', text: msg.videoMessage.caption || '', media: msg.videoMessage, ext: 'mp4' };
  if (msg.audioMessage)
    return msg.audioMessage.ptt
      ? { type: 'voice', text: '', media: msg.audioMessage, ext: 'ogg' }
      : { type: 'audio', text: '', media: msg.audioMessage, ext: 'mp3' };
  if (msg.documentMessage) {
    const fn = msg.documentMessage.fileName || 'file';
    const ext = (fn.split('.').pop() || 'bin').replace(/[^\w]/g, '').slice(0, 8) || 'bin';
    return { type: 'document', text: msg.documentMessage.caption || '', media: msg.documentMessage, ext, filename: fn };
  }
  if (msg.stickerMessage) return { type: 'sticker', text: '', media: msg.stickerMessage, ext: 'webp' };
  if (msg.contactMessage) {
    const tel = /TEL[^:]*:([+\d\s-]+)/.exec(msg.contactMessage.vcard || '')?.[1]?.trim() || '';
    return { type: 'contact', text: `${msg.contactMessage.displayName || ''}\n${tel}`.trim() };
  }
  if (msg.contactsArrayMessage) return { type: 'contact', text: (msg.contactsArrayMessage.contacts || []).map((c) => c.displayName).join('، ') };
  if (msg.locationMessage) {
    const l = msg.locationMessage;
    return { type: 'location', text: `https://maps.google.com/?q=${l.degreesLatitude},${l.degreesLongitude}` };
  }
  return null; // تفاعلات (reactions) وغيرها نتجاهلها
}

function phoneOf(m) {
  const jid = m.key.remoteJidAlt || m.key.senderPn || m.key.remoteJid || '';
  const num = jid.split('@')[0].split(':')[0];
  return { phone: num, lid: jid.endsWith('@lid') };
}

async function handle(ownerId, sock, m) {
  const jid = m.key.remoteJid;
  if (!jid || m.key.fromMe || !m.message) return;
  if (jid === 'status@broadcast' || jid.endsWith('@g.us') || jid.endsWith('@broadcast') || jid.endsWith('@newsletter')) return;

  const msg = unwrap(m.message);

  // حذف / تعديل
  const pm = msg.protocolMessage;
  if (pm) {
    const t = pm.type;
    if (t === 0 || t === 'REVOKE') return H.onRevoke?.(ownerId, pm.key?.id);
    if (t === 14 || t === 'MESSAGE_EDIT') {
      const em = unwrap(pm.editedMessage || {});
      const d = describe(em);
      return H.onEdit?.(ownerId, pm.key?.id, d ? d.text : '');
    }
    return;
  }

  const d = describe(msg);
  if (!d) return;
  if (db.messages.slice(-300).some((x) => x.owner === ownerId && x.id === m.key.id)) return;

  const { phone, lid } = phoneOf(m);
  const rec = {
    n: ++db.settings.seq,
    id: m.key.id,
    owner: ownerId,
    jid,
    phone,
    lid,
    name: m.pushName || '',
    type: d.type,
    text: d.text || '',
    filename: d.filename,
    ts: (Number(m.messageTimestamp) || Math.floor(Date.now() / 1000)) * 1000,
    deleted: false,
    edited: false,
    edits: [],
    media: null,
  };

  if (d.media) {
    const size = Number(d.media.fileLength || 0);
    if (size && size > MAX_MEDIA) {
      rec.tooBig = true;
    } else {
      try {
        const buf = await downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
        const rel = `${ownerId}/${rec.n}.${d.ext}`;
        fs.mkdirSync(path.join(DATA, 'media', String(ownerId)), { recursive: true });
        fs.writeFileSync(path.join(DATA, 'media', rel), buf);
        rec.media = rel;
      } catch (e) {
        rec.mediaError = true;
        console.error('media download failed:', e?.message);
      }
    }
  }

  db.messages.push(rec);
  save();
  await H.onMessage?.(ownerId, rec);

  // رد تلقائي (مرة كل 6 ساعات لكل شخص)
  const u = db.users[ownerId];
  if (u?.auto?.on && u.auto.text && !db.settings.maintenance) {
    u.replied ||= {};
    if (Date.now() - (u.replied[jid] || 0) > 6 * 3600e3) {
      u.replied[jid] = Date.now();
      save();
      await sleep(1500);
      await sock.sendMessage(jid, { text: u.auto.text }).catch(() => {});
    }
  }
}

export async function startSession(ownerId, phone = null) {
  const prev = sessions.get(ownerId);
  if (prev) {
    prev.dead = true;
    try {
      prev.sock.end(undefined);
    } catch {}
    sessions.delete(ownerId);
  }

  const dir = path.resolve('sessions', String(ownerId));
  if (phone) fs.rmSync(dir, { recursive: true, force: true }); // ربط جديد من الصفر

  const { state, saveCreds } = await useMultiFileAuthState(dir);
  if (!state.creds.registered && !phone) {
    fs.rmSync(dir, { recursive: true, force: true });
    return null;
  }

  const { version } = await fetchLatestBaileysVersion().catch(() => ({}));
  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: Browsers.ubuntu('Chrome'),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  const s = { sock, status: 'connecting', retries: 0, dead: false };
  sessions.set(ownerId, s);
  const alive = () => !s.dead && sessions.get(ownerId) === s;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
    if (!alive()) return;
    if (connection === 'open') {
      s.status = 'open';
      s.retries = 0;
      const me = (sock.user?.id || '').split(':')[0].split('@')[0];
      const u = db.users[ownerId];
      const isNew = !!u?.wa?.linking;
      if (u) {
        u.wa = { phone: me };
        save();
      }
      H.onOpen?.(ownerId, me, isNew);
    }
    if (connection === 'close') {
      s.status = 'closed';
      const code = lastDisconnect?.error?.output?.statusCode;
      const registered = sock.authState.creds.registered;
      if (code === DisconnectReason.loggedOut) {
        sessions.delete(ownerId);
        fs.rmSync(dir, { recursive: true, force: true });
        const u = db.users[ownerId];
        if (u) u.wa = null;
        save();
        H.onLoggedOut?.(ownerId);
      } else if (!registered) {
        sessions.delete(ownerId);
        fs.rmSync(dir, { recursive: true, force: true });
        const u = db.users[ownerId];
        if (u) u.wa = null;
        save();
        H.onPairFail?.(ownerId);
      } else {
        const wait = Math.min(30000, 2000 * ++s.retries);
        setTimeout(() => {
          if (alive()) startSession(ownerId).catch((e) => console.error('reconnect failed', e?.message));
        }, wait);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!alive() || type !== 'notify') return;
    for (const m of messages) {
      try {
        await handle(ownerId, sock, m);
      } catch (e) {
        console.error('handle error:', e);
      }
    }
  });

  let code = null;
  if (!state.creds.registered) {
    await sleep(2500);
    code = await sock.requestPairingCode(phone);
  }
  return code;
}

export async function stopSession(ownerId, logout = false) {
  const s = sessions.get(ownerId);
  if (s) {
    s.dead = true;
    sessions.delete(ownerId);
    try {
      if (logout) await s.sock.logout();
      else s.sock.end(undefined);
    } catch {}
  }
  if (logout) {
    fs.rmSync(path.resolve('sessions', String(ownerId)), { recursive: true, force: true });
    const u = db.users[ownerId];
    if (u) u.wa = null;
    save();
  }
}

export async function startAll() {
  for (const u of Object.values(db.users)) {
    if (u.status !== 'approved') continue;
    if (!fs.existsSync(path.resolve('sessions', String(u.id), 'creds.json'))) continue;
    try {
      await startSession(u.id);
    } catch (e) {
      console.error('startAll failed for', u.id, e?.message);
    }
    await sleep(1500);
  }
}

export async function stopAll() {
  for (const id of [...sessions.keys()]) await stopSession(id, false);
}
