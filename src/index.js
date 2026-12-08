import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { Telegraf, Markup } from 'telegraf';
import { db, save, saveNow, audit, PERMS, DATA, makeBackup, listBackups, restoreBackup } from './db.js';
import { sessions, startSession, stopSession, startAll, stopAll, setHooks } from './wa.js';

// ───────────────────────── الإعدادات ─────────────────────────
const OWNER = Number(process.env.OWNER_ID);
const PASS = process.env.ADMIN_PASSWORD || '';
const TZ = process.env.TZ_NAME || 'Africa/Cairo';
if (!process.env.BOT_TOKEN || !OWNER || !PASS) {
  console.error('❌ لازم تظبط BOT_TOKEN و OWNER_ID و ADMIN_PASSWORD في ملف .env');
  process.exit(1);
}
const bot = new Telegraf(process.env.BOT_TOKEN);
const tg = bot.telegram;
const state = new Map(); // userId -> { a: action, ... }
const panel = new Map(); // userId -> expiry (جلسة لوحة الإدارة)
const fails = new Map(); // userId -> { n, until }
const startedAt = Date.now();
const DEFAULT_AUTO = 'أهلاً! 👋 أنا مش متاح دلوقتي وهرد عليك في أقرب وقت.';

// ───────────────────────── أدوات ─────────────────────────
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
const fmt = (ts) => new Date(ts).toLocaleString('en-GB', { timeZone: TZ, hour12: false }).replace(',', '');
const dayKey = (ts) => new Date(ts).toLocaleDateString('en-CA', { timeZone: TZ });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const B = Markup.button.callback;
const kb = (rows) => Markup.inlineKeyboard(rows);
const BACK = B('🔙 القائمة الرئيسية', 'home');

const TYPE = {
  text: '💬 نص',
  image: '🖼 صورة',
  video: '🎬 فيديو',
  voice: '🎤 رسالة صوتية',
  audio: '🎵 ملف صوتي',
  document: '📄 ملف',
  sticker: '😀 ملصق',
  contact: '👤 جهة اتصال',
  location: '📍 موقع',
};

const isOwner = (id) => id === OWNER;
const isStaff = (u) => !!u && (u.id === OWNER || u.role === 'mod');
const can = (u, perm) => u.id === OWNER || (u.role === 'mod' && (u.perms || []).includes(perm));
const inPanel = (id) => (panel.get(id) || 0) > Date.now();
const staffIds = (perm) => [OWNER, ...Object.values(db.users).filter((x) => x.role === 'mod' && (x.perms || []).includes(perm)).map((x) => x.id)];
const mine = (id) => db.messages.filter((m) => m.owner === id);

function waStatus(id) {
  const s = sessions.get(id);
  if (s?.status === 'open') return `🟢 متصل (+${db.users[id]?.wa?.phone || '?'})`;
  if (s) return '🟡 جاري الاتصال...';
  return '🔴 غير مرتبط';
}

async function show(ctx, text, markup) {
  const extra = { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...(markup || {}) };
  if (ctx.callbackQuery) {
    try {
      return await ctx.editMessageText(text, extra);
    } catch (e) {
      if (String(e.description || e.message).includes('not modified')) return;
    }
  }
  return ctx.reply(text, extra);
}

// ───────────────────────── إرسال رسائل واتساب لتلجرام ─────────────────────────
async function sendMedia(chatId, rec, file, caption, extra) {
  const src = () => ({ source: fs.createReadStream(file) });
  const o = { ...extra, caption };
  const fn = { image: 'sendPhoto', video: 'sendVideo', voice: 'sendVoice', audio: 'sendAudio' }[rec.type];
  try {
    if (fn) return await tg[fn](chatId, src(), o);
  } catch (e) {
    console.error(fn, 'failed, falling back to document:', e?.message);
  }
  return tg.sendDocument(chatId, { source: fs.createReadStream(file), filename: rec.filename || path.basename(file) }, o);
}

async function sendBody(chatId, rec, html, silent) {
  if (html.length <= 3900) return tg.sendMessage(chatId, html, { parse_mode: 'HTML', disable_notification: silent });
  // نص طويل جدًا: نبعته عادي مقسّم
  const t = rec.text || '';
  for (let i = 0; i < t.length; i += 4000) await tg.sendMessage(chatId, t.slice(i, i + 4000), { disable_notification: silent });
}

async function pushMessage(chatId, rec, { title = '📩 رسالة جديدة', silent = false, media = true } = {}) {
  let head = [
    `<b>${title}</b>`,
    '',
    `👤 <b>الاسم:</b> ${esc(rec.name || 'غير معروف')}`,
    `📱 <b>الرقم:</b> ${rec.lid ? `⚠️ مخفي (<code>${rec.phone}</code>)` : `<code>+${rec.phone}</code>`}`,
    `🕐 <b>الوقت:</b> ${fmt(rec.ts)}`,
    `📌 <b>النوع:</b> ${TYPE[rec.type] || rec.type}`,
  ].join('\n');
  if (rec.edited) head += `\n✏️ <b>اتعدلت:</b> ${fmt(rec.edits.at(-1)?.ts || rec.ts)}`;
  if (rec.deleted) head += `\n🗑 <b>اتمسحت:</b> ${fmt(rec.deletedAt || Date.now())}`;
  if (rec.tooBig) head += '\n⚠️ الملف أكبر من 50MB ومتبعتش.';
  if (rec.mediaError) head += '\n⚠️ تعذر تحميل الملف.';

  let body = '';
  if (rec.text) {
    const label = rec.type === 'text' ? 'الرسالة' : ['contact', 'location'].includes(rec.type) ? 'التفاصيل' : 'التعليق';
    body = `\n\n<b>💬 ${label}:</b>\n${esc(rec.text)}`;
  }
  if (rec.edits?.length) body += `\n\n<b>📝 النسخة الأصلية قبل التعديل:</b>\n${esc(clip(rec.edits[0].old || '(فاضية)', 1500))}`;

  const row = [];
  if (!rec.lid && rec.phone) row.push(Markup.button.url('💬 فتح واتساب', `https://wa.me/${rec.phone}`));
  row.push(B('🔎 كل رسائله', `L:ph:${rec.phone}:0`));
  const extra = { parse_mode: 'HTML', disable_notification: silent, ...kb([row]) };

  const file = media && rec.media ? path.join(DATA, 'media', rec.media) : null;
  const hasFile = file && fs.existsSync(file);

  try {
    if (hasFile && rec.type === 'sticker') {
      await tg.sendMessage(chatId, head + body, extra);
      await tg.sendSticker(chatId, { source: fs.createReadStream(file) }, { disable_notification: silent });
    } else if (hasFile) {
      const full = head + body;
      const cap = full.length <= 1000 ? full : head;
      await sendMedia(chatId, rec, file, cap, extra);
      if (full !== cap && rec.text) await sendBody(chatId, rec, `<b>💬 النص الكامل:</b>\n${esc(rec.text)}`, silent);
    } else if ((head + body).length <= 3900) {
      await tg.sendMessage(chatId, head + body, extra);
    } else {
      await tg.sendMessage(chatId, head, extra);
      await sendBody(chatId, rec, '', silent);
    }
  } catch (e) {
    console.error('pushMessage failed:', e?.message);
  }
}

// ───────────────────────── Hooks من واتساب ─────────────────────────
setHooks({
  onMessage: async (ownerId, rec) => {
    const u = db.users[ownerId];
    if (!u) return;
    if (db.settings.maintenance && !isStaff(u)) {
      rec.held = true; // هتتبعت بعد انتهاء الصيانة
      save();
      return;
    }
    await pushMessage(ownerId, rec, { silent: u.notify === false });
  },
  onRevoke: async (ownerId, waId) => {
    const rec = db.messages.find((m) => m.owner === ownerId && m.id === waId);
    if (!rec || rec.deleted) return;
    rec.deleted = true;
    rec.deletedAt = Date.now();
    save();
    await pushMessage(ownerId, rec, { title: '🗑 رسالة اتمسحت', silent: db.users[ownerId]?.notify === false });
  },
  onEdit: async (ownerId, waId, newText) => {
    const rec = db.messages.find((m) => m.owner === ownerId && m.id === waId);
    if (!rec || rec.text === newText) return;
    rec.edits.push({ ts: Date.now(), old: rec.text });
    rec.text = newText;
    rec.edited = true;
    save();
    await pushMessage(ownerId, rec, { title: '✏️ رسالة اتعدلت', silent: db.users[ownerId]?.notify === false, media: false });
  },
  onOpen: async (id, phone, isNew) => {
    if (!isNew) return;
    audit(id, 'wa_link', `+${phone}`);
    const u = db.users[id];
    await tg
      .sendMessage(
        id,
        `✅ <b>تم ربط واتساب بنجاح!</b>\n📱 +${phone}\n\nأي رسالة تيجي على الرقم ده هتوصلك هنا فورًا 📩\n\n🔐 لو انت مش اللي ربطت الجهاز، افصله فورًا من واتساب ← الأجهزة المرتبطة.`,
        { parse_mode: 'HTML', ...mainMenu(u) },
      )
      .catch(() => {});
    if (id !== OWNER) {
      tg.sendMessage(OWNER, `🔐 <b>تنبيه: جهاز واتساب جديد اتربط</b>\n👤 ${esc(u?.name)} (<code>${id}</code>)\n📱 +${phone}\n🕐 ${fmt(Date.now())}`, { parse_mode: 'HTML' }).catch(() => {});
    }
  },
  onLoggedOut: (id) =>
    tg.sendMessage(id, '⚠️ <b>اتفصل واتساب</b> (غالبًا فصلت الجهاز من الموبايل).\nاربطه من جديد من القائمة.', { parse_mode: 'HTML', ...kb([[B('🔗 ربط واتساب', 'pair')]]) }).catch(() => {}),
  onPairFail: (id) =>
    tg.sendMessage(id, '⌛ انتهت مهلة الربط أو الكود اتلغى. جرب تاني.', kb([[B('🔗 ربط واتساب', 'pair')]])).catch(() => {}),
});

async function deliverHeld() {
  const held = db.messages.filter((m) => m.held).sort((a, b) => a.ts - b.ts);
  for (const rec of held) {
    delete rec.held;
    await pushMessage(rec.owner, rec, { title: '📩 رسالة (وصلت أثناء الصيانة)', silent: db.users[rec.owner]?.notify === false });
    await sleep(400);
  }
  save();
}

// ───────────────────────── القوائم ─────────────────────────
function mainMenu(u) {
  const on = u.notify !== false;
  const rows = [
    [B('🔗 ربط واتساب', 'pair'), B('📡 حالة الاتصال', 'status')],
    [B('📥 آخر الرسائل', 'L:all::0'), B('🔎 بحث برقم', 'search')],
    [B('🗑 المحذوفة والمعدلة', 'L:de::0'), B('👥 جهات الاتصال', 'contacts')],
    [B('📈 الإحصائيات', 'stats'), B('📤 تصدير السجل', 'export')],
    [B('🤖 الرد التلقائي', 'auto'), B(on ? '🔔 الإشعارات: مفعّلة' : '🔕 الإشعارات: صامتة', 'notif')],
    [B('🧹 مسح السجل', 'clear'), B('🔌 فصل واتساب', 'logout')],
    [B('📞 تواصل مع المالك', 'contact'), B('📜 الأوامر', 'cmds')],
  ];
  if (isStaff(u)) rows.push([B('🛠 لوحة الإدارة', 'admin')]);
  return kb(rows);
}

async function home(ctx) {
  const u = ctx.state.u;
  if (u.status === 'pending') {
    return show(
      ctx,
      `⏳ <b>أهلاً ${esc(u.name)}!</b>\n\nطلبك وصل للمالك وفي انتظار الموافقة. هيجيلك إشعار أول ما يتم قبولك ✅\nتقدر تكلمه من الزرار تحت 👇`,
      kb([[B('📞 تواصل مع المالك', 'contact')]]),
    );
  }
  return show(
    ctx,
    `🏠 <b>القائمة الرئيسية</b>\n\n👋 أهلاً ${esc(u.name)}\n📡 واتساب: ${waStatus(u.id)}\n📨 رسائلك المسجلة: <b>${mine(u.id).length}</b>`,
    mainMenu(u),
  );
}

const COMMANDS = [
  ['start', 'بدء البوت / القائمة'],
  ['menu', 'القائمة الرئيسية'],
  ['status', 'حالة اتصال واتساب'],
  ['stats', 'الإحصائيات'],
  ['search', 'بحث برقم: /search 2010...'],
  ['contact', 'تواصل مع المالك'],
  ['admin', 'لوحة الإدارة (للمشرفين)'],
  ['cancel', 'إلغاء العملية الحالية'],
  ['help', 'قائمة الأوامر'],
];

// ───────────────────────── Middleware ─────────────────────────
bot.use(async (ctx, next) => {
  if (ctx.chat?.type !== 'private' || !ctx.from) return;
  const f = ctx.from;
  let u = db.users[f.id];
  let created = false;
  if (!u) {
    created = true;
    u = db.users[f.id] = {
      id: f.id,
      role: f.id === OWNER ? 'owner' : 'guest',
      status: f.id === OWNER ? 'approved' : 'pending',
      perms: [],
      notify: true,
      auto: { on: false, text: DEFAULT_AUTO },
      wa: null,
      createdAt: Date.now(),
    };
  }
  u.name = [f.first_name, f.last_name].filter(Boolean).join(' ') || 'مستخدم';
  u.username = f.username || '';
  ctx.state.u = u;
  save();
  if (ctx.callbackQuery) ctx.answerCbQuery().catch(() => {});

  if (created && u.status === 'pending') {
    const k = kb([[B('✅ قبول', `ok:${u.id}`), B('❌ رفض', `no:${u.id}`)]]);
    for (const id of staffIds('users')) {
      tg.sendMessage(id, `🆕 <b>طلب استخدام جديد</b>\n\n👤 ${esc(u.name)}\n🔗 ${u.username ? '@' + esc(u.username) : '—'}\n🆔 <code>${u.id}</code>`, { parse_mode: 'HTML', ...k }).catch(() => {});
    }
  }

  if (u.status === 'blocked') return ctx.reply('🚫 تم حظرك من استخدام البوت.');
  if (db.settings.maintenance && !isStaff(u)) return ctx.reply('🛠 البوت تحت الصيانة دلوقتي، جرب بعد شوية.');
  if (u.status === 'pending') {
    const cb = ctx.callbackQuery?.data;
    const txt = ctx.message?.text || '';
    const st = state.get(u.id);
    if (txt.startsWith('/start') || txt.startsWith('/contact') || txt.startsWith('/cancel') || ['home', 'contact'].includes(cb) || st?.a === 'contact') return next();
    return home(ctx);
  }
  return next();
});

// ───────────────────────── الأوامر ─────────────────────────
bot.start((ctx) => home(ctx));
bot.command('menu', (ctx) => home(ctx));
bot.command('cancel', (ctx) => {
  state.delete(ctx.from.id);
  return ctx.reply('✅ تم الإلغاء.', mainMenu(ctx.state.u));
});
bot.command('help', (ctx) => showCmds(ctx));
bot.command('status', (ctx) => showStatus(ctx));
bot.command('stats', (ctx) => showStats(ctx));
bot.command('contact', (ctx) => startContact(ctx));
bot.command('admin', (ctx) => openAdmin(ctx));
bot.command('search', (ctx) => {
  const arg = (ctx.message.text.split(/\s+/)[1] || '').replace(/\D/g, '');
  if (!arg) return startSearch(ctx);
  return listView(ctx, 'ph', arg, 0);
});

function showCmds(ctx) {
  return show(ctx, `📜 <b>قائمة الأوامر</b>\n\n${COMMANDS.map(([c, d]) => `/${c} — ${d}`).join('\n')}`, kb([[BACK]]));
}
bot.action('cmds', (ctx) => showCmds(ctx));
bot.action('home', (ctx) => {
  state.delete(ctx.from.id);
  return home(ctx);
});

// ───────────────────────── حالة الاتصال والربط ─────────────────────────
function showStatus(ctx) {
  const u = ctx.state.u;
  return show(ctx, `📡 <b>حالة واتساب</b>\n\n${waStatus(u.id)}\n📨 الرسائل المسجلة: <b>${mine(u.id).length}</b>`, kb([[B('🔗 ربط', 'pair'), B('🔌 فصل', 'logout')], [BACK]]));
}
bot.action('status', (ctx) => showStatus(ctx));

bot.action('pair', (ctx) => {
  const u = ctx.state.u;
  if (sessions.get(u.id)?.status === 'open') {
    return show(ctx, '✅ واتساب مربوط بالفعل.\nافصله الأول لو عايز تربط رقم تاني.', kb([[B('🔌 فصل واتساب', 'logout')], [BACK]]));
  }
  state.set(u.id, { a: 'pair' });
  return show(
    ctx,
    '📱 <b>ربط واتساب بكود</b>\n\nابعتلي رقم واتساب اللي عايز تربطه بالصيغة الدولية بدون +\nمثال: <code>201012345678</code>\n(أو اكتبه 01012345678 وأنا أظبطه)',
    kb([[B('❌ إلغاء', 'home')]]),
  );
});

bot.action('logout', (ctx) =>
  show(ctx, '🔌 متأكد إنك عايز تفصل واتساب؟\nهيتم تسجيل الخروج من الجلسة.', kb([[B('✅ أيوه، افصل', 'logout:yes'), B('❌ لا', 'home')]])),
);
bot.action('logout:yes', async (ctx) => {
  await stopSession(ctx.from.id, true);
  audit(ctx.from.id, 'wa_logout');
  return show(ctx, '✅ تم فصل واتساب.', kb([[B('🔗 ربط من جديد', 'pair')], [BACK]]));
});

// ───────────────────────── عرض الرسائل والبحث ─────────────────────────
function filt(id, kind, arg) {
  let a = mine(id);
  if (kind === 'ph') a = a.filter((m) => String(m.phone).includes(arg));
  if (kind === 'de') a = a.filter((m) => m.deleted || m.edited);
  return a.sort((x, y) => y.ts - x.ts);
}

async function listView(ctx, kind, arg, page) {
  const id = ctx.from.id;
  const all = filt(id, kind, arg);
  const PER = 8;
  const pages = Math.max(1, Math.ceil(all.length / PER));
  page = Math.min(Math.max(0, page), pages - 1);
  const slice = all.slice(page * PER, page * PER + PER);
  const title = { all: '📥 آخر الرسائل', ph: `🔎 نتائج البحث: ${esc(arg)}`, de: '🗑 المحذوفة والمعدلة' }[kind];
  if (!all.length) return show(ctx, `<b>${title}</b>\n\n📭 مفيش رسائل.`, kb([[BACK]]));

  const lines = slice.map((m, i) => {
    const flag = m.deleted ? '🗑' : m.edited ? '✏️' : '';
    const snip = m.text ? clip(m.text.replace(/\s+/g, ' '), 40) : TYPE[m.type] || m.type;
    return `<b>${i + 1}.</b> ${flag} ${esc(m.name || '؟')} • <code>+${m.phone}</code>\n   ${esc(snip)} — <i>${fmt(m.ts)}</i>`;
  });
  const nums = slice.map((m, i) => B(String(i + 1), `m:${m.n}`));
  const rows = [nums.slice(0, 4), nums.slice(4)].filter((r) => r.length);
  const nav = [];
  if (page > 0) nav.push(B('⬅️ السابق', `L:${kind}:${arg}:${page - 1}`));
  nav.push(B(`${page + 1}/${pages}`, 'noop'));
  if (page < pages - 1) nav.push(B('التالي ➡️', `L:${kind}:${arg}:${page + 1}`));
  rows.push(nav, [BACK]);
  return show(ctx, `<b>${title}</b> (${all.length})\n\n${lines.join('\n\n')}\n\n👇 اضغط رقم لعرض الرسالة كاملة`, kb(rows));
}
bot.action(/^L:(\w+):([^:]*):(\d+)$/, (ctx) => listView(ctx, ctx.match[1], ctx.match[2], Number(ctx.match[3])));
bot.action('noop', () => {});

bot.action(/^m:(\d+)$/, async (ctx) => {
  const rec = db.messages.find((m) => m.n === Number(ctx.match[1]) && m.owner === ctx.from.id);
  if (!rec) return ctx.reply('❌ الرسالة مش موجودة.');
  return pushMessage(ctx.from.id, rec, { title: rec.deleted ? '🗑 رسالة محذوفة' : rec.edited ? '✏️ رسالة معدلة' : '📨 الرسالة' });
});

function startSearch(ctx) {
  state.set(ctx.from.id, { a: 'search' });
  return show(ctx, '🔎 ابعت رقم الهاتف (أو جزء منه) للبحث عن رسائله:', kb([[B('❌ إلغاء', 'home')]]));
}
bot.action('search', (ctx) => startSearch(ctx));

bot.action('contacts', (ctx) => {
  const g = {};
  for (const m of mine(ctx.from.id)) {
    const x = (g[m.phone] ||= { phone: m.phone, name: m.name, count: 0, last: 0 });
    x.count++;
    if (m.ts >= x.last) {
      x.last = m.ts;
      if (m.name) x.name = m.name;
    }
  }
  const arr = Object.values(g).sort((a, b) => b.count - a.count).slice(0, 14);
  if (!arr.length) return show(ctx, '👥 مفيش جهات اتصال لسه.', kb([[BACK]]));
  const lines = arr.map((x, i) => `<b>${i + 1}.</b> ${esc(x.name || '؟')} • <code>+${x.phone}</code> — <b>${x.count}</b> رسالة`);
  const btns = arr.map((x) => B(`${clip(x.name || '+' + x.phone, 14)} (${x.count})`, `L:ph:${x.phone}:0`));
  const rows = [];
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  rows.push([BACK]);
  return show(ctx, `👥 <b>الأشخاص الأكثر مراسلة</b>\n\n${lines.join('\n')}`, kb(rows));
});

// ───────────────────────── الإحصائيات ─────────────────────────
function showStats(ctx) {
  const id = ctx.from.id;
  const a = mine(id);
  const now = Date.now();
  const days = [];
  for (let i = 6; i >= 0; i--) days.push(dayKey(now - i * 864e5));
  const per = Object.fromEntries(days.map((d) => [d, 0]));
  const types = {};
  const people = new Set();
  for (const m of a) {
    const k = dayKey(m.ts);
    if (k in per) per[k]++;
    types[m.type] = (types[m.type] || 0) + 1;
    people.add(m.phone);
  }
  const max = Math.max(1, ...Object.values(per));
  const week = Object.values(per).reduce((x, y) => x + y, 0);
  const bars = days.map((d) => `${d.slice(5)} ${'█'.repeat(Math.round((per[d] / max) * 10)) || '▫️'} ${per[d]}`).join('\n');
  const tl = Object.entries(types).map(([t, n]) => `${TYPE[t] || t}: ${n}`).join('\n') || '—';
  const text =
    `📈 <b>إحصائياتك</b>\n\n` +
    `📨 الإجمالي: <b>${a.length}</b>\n📅 النهارده: <b>${per[days[6]]}</b>\n🗓 آخر 7 أيام: <b>${week}</b>\n` +
    `👥 أشخاص مختلفين: <b>${people.size}</b>\n🗑 محذوفة: <b>${a.filter((m) => m.deleted).length}</b> | ✏️ معدلة: <b>${a.filter((m) => m.edited).length}</b>\n\n` +
    `<b>آخر 7 أيام:</b>\n<pre>${bars}</pre>\n<b>حسب النوع:</b>\n${tl}`;
  return show(ctx, text, kb([[B('👥 جهات الاتصال', 'contacts')], [BACK]]));
}
bot.action('stats', (ctx) => showStats(ctx));

// ───────────────────────── تصدير / مسح ─────────────────────────
bot.action('export', (ctx) => show(ctx, '📤 <b>تصدير سجل الرسائل</b>\nاختار الصيغة:', kb([[B('📊 CSV (إكسل)', 'exp:csv'), B('🧩 JSON', 'exp:json')], [BACK]])));
bot.action(/^exp:(csv|json)$/, async (ctx) => {
  const rows = mine(ctx.from.id).sort((a, b) => a.ts - b.ts);
  if (!rows.length) return ctx.reply('📭 مفيش رسائل للتصدير.');
  const name = `messages-${dayKey(Date.now())}`;
  let buf;
  if (ctx.match[1] === 'csv') {
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const head = ['الوقت', 'الرقم', 'الاسم', 'النوع', 'النص', 'محذوفة', 'معدلة'];
    const lines = rows.map((m) => [fmt(m.ts), '+' + m.phone, m.name, m.type, m.text, m.deleted ? 'نعم' : '', m.edited ? 'نعم' : ''].map(q).join(','));
    buf = Buffer.from('\ufeff' + [head.map(q).join(','), ...lines].join('\n'), 'utf8');
  } else {
    buf = Buffer.from(JSON.stringify(rows.map(({ owner, jid, media, ...r }) => ({ ...r, time: fmt(r.ts) })), null, 2), 'utf8');
  }
  audit(ctx.from.id, 'export', ctx.match[1]);
  return ctx.replyWithDocument({ source: buf, filename: `${name}.${ctx.match[1]}` });
});

bot.action('clear', (ctx) => show(ctx, '🧹 <b>مسح سجل الرسائل؟</b>\nهيتم حذف كل رسائلك المسجلة والصور/الملفات المحفوظة، ومفيش رجوع.', kb([[B('✅ أيوه، امسح', 'clear:yes'), B('❌ لا', 'home')]])));
bot.action('clear:yes', async (ctx) => {
  const id = ctx.from.id;
  const n = mine(id).length;
  db.messages = db.messages.filter((m) => m.owner !== id);
  fs.rmSync(path.join(DATA, 'media', String(id)), { recursive: true, force: true });
  save();
  audit(id, 'clear_log', `${n} messages`);
  return show(ctx, `✅ تم مسح ${n} رسالة.`, kb([[BACK]]));
});

// ───────────────────────── رد تلقائي / إشعارات ─────────────────────────
function showAuto(ctx) {
  const u = ctx.state.u;
  return show(
    ctx,
    `🤖 <b>الرد التلقائي</b>\n\nالحالة: ${u.auto.on ? '🟢 شغال' : '🔴 مقفول'}\n\n<b>نص الرد:</b>\n${esc(u.auto.text)}\n\nℹ️ بيرد مرة واحدة كل 6 ساعات على نفس الشخص عشان ما يبقاش سبام.`,
    kb([[B(u.auto.on ? '🔴 إيقاف' : '🟢 تشغيل', 'ar:toggle'), B('✏️ تغيير النص', 'ar:set')], [BACK]]),
  );
}
bot.action('auto', (ctx) => showAuto(ctx));
bot.action('ar:toggle', (ctx) => {
  ctx.state.u.auto.on = !ctx.state.u.auto.on;
  save();
  audit(ctx.from.id, 'autoreply', String(ctx.state.u.auto.on));
  return showAuto(ctx);
});
bot.action('ar:set', (ctx) => {
  state.set(ctx.from.id, { a: 'autotext' });
  return show(ctx, '✏️ ابعت نص الرد التلقائي الجديد:', kb([[B('❌ إلغاء', 'auto')]]));
});
bot.action('notif', (ctx) => {
  const u = ctx.state.u;
  u.notify = u.notify === false;
  save();
  return home(ctx);
});

// ───────────────────────── تواصل مع المالك ─────────────────────────
function startContact(ctx) {
  state.set(ctx.from.id, { a: 'contact' });
  return show(ctx, '📞 <b>تواصل مع المالك</b>\n\nاكتب رسالتك وهتتبعت له فورًا:', kb([[B('❌ إلغاء', 'home')]]));
}
bot.action('contact', (ctx) => startContact(ctx));
bot.action(/^rp:(\d+)$/, (ctx) => {
  state.set(ctx.from.id, { a: 'reply', to: Number(ctx.match[1]) });
  return ctx.reply('✉️ اكتب ردك دلوقتي (أو /cancel):');
});

// ───────────────────────── قبول / رفض المستخدمين ─────────────────────────
function userLine(u) {
  return `👤 ${esc(u.name)}${u.username ? ' (@' + esc(u.username) + ')' : ''}\n🆔 <code>${u.id}</code>`;
}
async function setStatus(ctx, id, status) {
  const actor = ctx.state.u;
  const u = db.users[id];
  if (!u || id === OWNER) return null;
  u.status = status;
  save();
  audit(actor.id, status === 'approved' ? 'approve' : 'block', `${u.id} ${u.name}`);
  if (status === 'approved') {
    tg.sendMessage(id, '🎉 <b>تم قبولك!</b>\nتقدر دلوقتي تستخدم البوت 👇', { parse_mode: 'HTML', ...mainMenu(u) }).catch(() => {});
  } else {
    await stopSession(id, false);
    tg.sendMessage(id, '🚫 تم رفض/حظر استخدامك للبوت.').catch(() => {});
  }
  return u;
}
bot.action(/^(ok|no):(\d+)$/, async (ctx) => {
  const actor = ctx.state.u;
  if (!isStaff(actor) || !can(actor, 'users')) return ctx.reply('🚫 ما عندكش صلاحية.');
  const approve = ctx.match[1] === 'ok';
  const u = await setStatus(ctx, Number(ctx.match[2]), approve ? 'approved' : 'blocked');
  if (!u) return;
  return show(ctx, `${userLine(u)}\n\n${approve ? '✅ تم القبول' : '❌ تم الرفض'} بواسطة ${esc(actor.name)}`, kb([[B('👤 فتح الملف', `u:${u.id}`)]]));
});

// ───────────────────────── لوحة الإدارة ─────────────────────────
function guard(ctx, perm) {
  const u = ctx.state.u;
  if (!isStaff(u)) {
    ctx.reply('🚫 للمشرفين فقط.');
    return false;
  }
  if (!inPanel(u.id)) {
    show(ctx, '🔒 لازم تسجل دخول لوحة الإدارة الأول.', kb([[B('🔐 تسجيل الدخول', 'admin')]]));
    return false;
  }
  if (perm && !can(u, perm)) {
    ctx.reply('🚫 ما عندكش صلاحية لده.');
    return false;
  }
  return true;
}

async function openAdmin(ctx) {
  const u = ctx.state.u;
  if (!isStaff(u)) return ctx.reply('🚫 للمشرفين فقط.');
  if (inPanel(u.id)) return adminHome(ctx);
  const f = fails.get(u.id);
  if (f?.until > Date.now()) return ctx.reply('⛔ محاولات كتير غلط. جرب بعد شوية.');
  state.set(u.id, { a: 'adminpw' });
  return show(ctx, '🔐 <b>تسجيل دخول الإدارة</b>\n\nابعت كلمة المرور:', kb([[B('❌ إلغاء', 'home')]]));
}
bot.action('admin', (ctx) => openAdmin(ctx));

function adminHome(ctx) {
  const u = ctx.state.u;
  const pend = Object.values(db.users).filter((x) => x.status === 'pending').length;
  const rows = [];
  if (can(u, 'users')) rows.push([B('👥 المستخدمون', 'a:users:0'), B(`📋 طلبات الانتظار (${pend})`, 'a:pend')]);
  const r2 = [];
  if (can(u, 'stats')) r2.push(B('📊 إحصائيات عامة', 'a:stats'));
  if (can(u, 'audit')) r2.push(B('🧾 سجل العمليات', 'a:audit'));
  if (r2.length) rows.push(r2);
  const r3 = [];
  if (can(u, 'backup')) r3.push(B('💾 النسخ الاحتياطي', 'a:bk'));
  if (can(u, 'maintenance')) r3.push(B(db.settings.maintenance ? '🟢 إنهاء الصيانة' : '🛠 تفعيل الصيانة', 'a:mnt'));
  if (r3.length) rows.push(r3);
  const r4 = [];
  if (can(u, 'broadcast')) r4.push(B('📢 رسالة جماعية', 'a:bc'));
  if (isOwner(u.id)) r4.push(B('🛡 المشرفون', 'a:mods'));
  if (r4.length) rows.push(r4);
  rows.push([B('🚪 تسجيل خروج', 'a:out'), BACK]);
  return show(ctx, `🛠 <b>لوحة الإدارة</b>\n\n👑 ${isOwner(u.id) ? 'المالك' : 'مشرف'}: ${esc(u.name)}\n🛠 الصيانة: ${db.settings.maintenance ? '🔴 مفعّلة' : '🟢 مقفولة'}`, kb(rows));
}
bot.action('a:home', (ctx) => guard(ctx) && adminHome(ctx));
bot.action('a:out', (ctx) => {
  panel.delete(ctx.from.id);
  audit(ctx.from.id, 'panel_logout');
  return home(ctx);
});

const ICON = (u) => (u.id === OWNER ? '👑' : u.role === 'mod' ? '🛡' : { approved: '✅', pending: '⏳', blocked: '🚫' }[u.status] || '•');

bot.action('a:pend', (ctx) => {
  if (!guard(ctx, 'users')) return;
  const p = Object.values(db.users).filter((x) => x.status === 'pending');
  if (!p.length) return show(ctx, '📋 مفيش طلبات انتظار.', kb([[B('🔙 رجوع', 'a:home')]]));
  const rows = p.slice(0, 10).map((x) => [B(`✅ ${clip(x.name, 14)}`, `ok:${x.id}`), B('❌ رفض', `no:${x.id}`), B('👤', `u:${x.id}`)]);
  rows.push([B('🔙 رجوع', 'a:home')]);
  return show(ctx, `📋 <b>طلبات الانتظار (${p.length})</b>\n\n${p.slice(0, 10).map(userLine).join('\n\n')}`, kb(rows));
});

bot.action(/^a:users:(\d+)$/, (ctx) => {
  if (!guard(ctx, 'users')) return;
  const all = Object.values(db.users).sort((a, b) => b.createdAt - a.createdAt);
  const PER = 10;
  const pages = Math.max(1, Math.ceil(all.length / PER));
  const page = Math.min(Number(ctx.match[1]), pages - 1);
  const rows = all.slice(page * PER, page * PER + PER).map((x) => [B(`${ICON(x)} ${clip(x.name, 22)}`, `u:${x.id}`)]);
  const nav = [];
  if (page > 0) nav.push(B('⬅️', `a:users:${page - 1}`));
  nav.push(B(`${page + 1}/${pages}`, 'noop'));
  if (page < pages - 1) nav.push(B('➡️', `a:users:${page + 1}`));
  rows.push(nav, [B('🔙 رجوع', 'a:home')]);
  return show(ctx, `👥 <b>المستخدمون (${all.length})</b>\n\n👑 مالك  🛡 مشرف  ✅ مقبول  ⏳ انتظار  🚫 محظور`, kb(rows));
});

function userCard(ctx, id) {
  const actor = ctx.state.u;
  const u = db.users[id];
  if (!u) return ctx.reply('❌ المستخدم مش موجود.');
  const st = { approved: '✅ مقبول', pending: '⏳ في الانتظار', blocked: '🚫 محظور' }[u.status];
  let text = `${ICON(u)} <b>${esc(u.name)}</b>\n${u.username ? '@' + esc(u.username) + '\n' : ''}🆔 <code>${u.id}</code>\n` +
    `📌 الحالة: ${st}${u.role === 'mod' ? ' | 🛡 مشرف' : ''}\n📡 واتساب: ${waStatus(u.id)}\n📨 الرسائل: <b>${mine(u.id).length}</b>\n📅 انضم: ${fmt(u.createdAt)}`;
  const rows = [];
  if (u.id !== OWNER) {
    if (u.status === 'pending') rows.push([B('✅ قبول', `ok:${u.id}`), B('❌ رفض', `no:${u.id}`)]);
    if (u.status === 'approved') rows.push([B('🚫 حظر', `ub:${u.id}`)]);
    if (u.status === 'blocked') rows.push([B('♻️ فك الحظر', `uu:${u.id}`)]);
    rows.push([B('🔌 فصل واتساب', `uw:${u.id}`), B('🗑 مسح رسائله', `ud:${u.id}`)]);
    if (isOwner(actor.id)) {
      if (u.role === 'mod') {
        text += '\n\n<b>🛡 الصلاحيات:</b>';
        for (const [k, label] of Object.entries(PERMS)) rows.push([B(`${(u.perms || []).includes(k) ? '✅' : '⬜'} ${label}`, `mp:${u.id}:${k}`)]);
        rows.push([B('⬇️ إزالة الإشراف', `ux:${u.id}`)]);
      } else if (u.status === 'approved') {
        rows.push([B('⭐ ترقية لمشرف', `um:${u.id}`)]);
      }
    }
  }
  rows.push([B('🔙 المستخدمون', 'a:users:0')]);
  return show(ctx, text, kb(rows));
}
bot.action(/^u:(\d+)$/, (ctx) => guard(ctx, 'users') && userCard(ctx, Number(ctx.match[1])));

function targetAction(re, perm, fn) {
  bot.action(re, async (ctx) => {
    if (!guard(ctx, perm)) return;
    const id = Number(ctx.match[1]);
    if (id === OWNER || !db.users[id]) return ctx.reply('🚫 العملية دي مش متاحة على المالك.');
    await fn(ctx, id, db.users[id]);
    return userCard(ctx, id);
  });
}
targetAction(/^ub:(\d+)$/, 'users', (ctx, id) => setStatus(ctx, id, 'blocked'));
targetAction(/^uu:(\d+)$/, 'users', (ctx, id) => setStatus(ctx, id, 'approved'));
targetAction(/^uw:(\d+)$/, 'users', async (ctx, id) => {
  await stopSession(id, true);
  audit(ctx.from.id, 'force_logout', String(id));
  tg.sendMessage(id, '🔌 تم فصل واتساب بواسطة الإدارة.').catch(() => {});
});
targetAction(/^ud:(\d+)$/, 'users', (ctx, id) => {
  db.messages = db.messages.filter((m) => m.owner !== id);
  fs.rmSync(path.join(DATA, 'media', String(id)), { recursive: true, force: true });
  save();
  audit(ctx.from.id, 'clear_user_log', String(id));
});
function ownerOnlyTarget(re, fn) {
  bot.action(re, async (ctx) => {
    if (!guard(ctx) || !isOwner(ctx.from.id)) return ctx.reply('🚫 للمالك فقط.');
    const id = Number(ctx.match[1]);
    if (id === OWNER || !db.users[id]) return;
    fn(ctx, id, db.users[id]);
    save();
    return userCard(ctx, id);
  });
}
ownerOnlyTarget(/^um:(\d+)$/, (ctx, id, u) => {
  u.role = 'mod';
  u.perms = ['users', 'stats'];
  audit(ctx.from.id, 'promote_mod', String(id));
  tg.sendMessage(id, '🛡 تمت ترقيتك لمشرف! هتلاقي زرار «لوحة الإدارة» في القائمة.', mainMenu(u)).catch(() => {});
});
ownerOnlyTarget(/^ux:(\d+)$/, (ctx, id, u) => {
  u.role = 'guest';
  u.perms = [];
  panel.delete(id);
  audit(ctx.from.id, 'demote_mod', String(id));
});
bot.action(/^mp:(\d+):(\w+)$/, (ctx) => {
  if (!guard(ctx) || !isOwner(ctx.from.id)) return ctx.reply('🚫 للمالك فقط.');
  const u = db.users[Number(ctx.match[1])];
  const p = ctx.match[2];
  if (!u || u.role !== 'mod' || !(p in PERMS)) return;
  u.perms = u.perms.includes(p) ? u.perms.filter((x) => x !== p) : [...u.perms, p];
  save();
  audit(ctx.from.id, 'perm_toggle', `${u.id} ${p}`);
  return userCard(ctx, u.id);
});
bot.action('a:mods', (ctx) => {
  if (!guard(ctx) || !isOwner(ctx.from.id)) return ctx.reply('🚫 للمالك فقط.');
  const mods = Object.values(db.users).filter((x) => x.role === 'mod');
  const rows = mods.map((x) => [B(`🛡 ${clip(x.name, 24)}`, `u:${x.id}`)]);
  rows.push([B('➕ إضافة مشرف', 'a:users:0')], [B('🔙 رجوع', 'a:home')]);
  return show(ctx, `🛡 <b>المشرفون (${mods.length})</b>\n\nلإضافة مشرف: افتح «المستخدمون» ← اختار الشخص ← ⭐ ترقية.\nالمشرف بيدخل اللوحة بنفس كلمة المرور، وبتتحكم انت في صلاحياته.`, kb(rows));
});

bot.action('a:stats', (ctx) => {
  if (!guard(ctx, 'stats')) return;
  const us = Object.values(db.users);
  const today = dayKey(Date.now());
  const up = Math.floor((Date.now() - startedAt) / 60000);
  const text =
    `📊 <b>إحصائيات عامة</b>\n\n👥 المستخدمين: <b>${us.length}</b> (✅ ${us.filter((x) => x.status === 'approved').length} | ⏳ ${us.filter((x) => x.status === 'pending').length} | 🚫 ${us.filter((x) => x.status === 'blocked').length})\n` +
    `📡 جلسات واتساب متصلة: <b>${[...sessions.values()].filter((s) => s.status === 'open').length}</b>\n` +
    `📨 إجمالي الرسائل: <b>${db.messages.length}</b>\n📅 رسائل النهارده: <b>${db.messages.filter((m) => dayKey(m.ts) === today).length}</b>\n` +
    `🗑 محذوفة: <b>${db.messages.filter((m) => m.deleted).length}</b> | ✏️ معدلة: <b>${db.messages.filter((m) => m.edited).length}</b>\n⏱ مدة التشغيل: <b>${Math.floor(up / 60)}س ${up % 60}د</b>`;
  const top = us.map((x) => [x, mine(x.id).length]).sort((a, b) => b[1] - a[1]).slice(0, 5).filter((x) => x[1]);
  return show(ctx, text + (top.length ? `\n\n<b>🏆 الأكثر استقبالًا:</b>\n${top.map(([x, n]) => `${esc(x.name)}: ${n}`).join('\n')}` : ''), kb([[B('🔙 رجوع', 'a:home')]]));
});

bot.action('a:audit', (ctx) => {
  if (!guard(ctx, 'audit')) return;
  const last = db.audit.slice(-25).reverse();
  const lines = last.map((a) => `<code>${fmt(a.ts)}</code>\n${esc(db.users[a.actor]?.name || a.actor)} ← <b>${esc(a.action)}</b> ${esc(a.detail)}`);
  return show(ctx, `🧾 <b>آخر عمليات الإدارة</b>\n\n${lines.join('\n\n') || 'فاضي'}`, kb([[B('🔙 رجوع', 'a:home')]]));
});

bot.action('a:mnt', async (ctx) => {
  if (!guard(ctx, 'maintenance')) return;
  db.settings.maintenance = !db.settings.maintenance;
  save();
  audit(ctx.from.id, 'maintenance', String(db.settings.maintenance));
  await adminHome(ctx);
  if (!db.settings.maintenance) deliverHeld().catch(console.error);
});

bot.action('a:bc', (ctx) => {
  if (!guard(ctx, 'broadcast')) return;
  state.set(ctx.from.id, { a: 'broadcast' });
  return show(ctx, '📢 ابعت نص الرسالة الجماعية (هتتبعت لكل المستخدمين المقبولين):', kb([[B('❌ إلغاء', 'a:home')]]));
});

// النسخ الاحتياطي
bot.action('a:bk', (ctx) => {
  if (!guard(ctx, 'backup')) return;
  const l = listBackups();
  return show(ctx, `💾 <b>النسخ الاحتياطي</b>\n\nنسخ محفوظة: <b>${l.length}</b>\nآخر نسخة: <code>${l[0] || 'لا يوجد'}</code>\n⏱ بيتعمل نسخ تلقائي كل 6 ساعات.\nℹ️ النسخة بتشمل قاعدة البيانات وجلسات واتساب (من غير الصور/الملفات).`, kb([[B('💾 نسخة الآن', 'bk:new'), B('♻️ استعادة', 'bk:list')], [B('🔙 رجوع', 'a:home')]]));
});
bot.action('bk:new', (ctx) => {
  if (!guard(ctx, 'backup')) return;
  const n = makeBackup();
  audit(ctx.from.id, 'backup', n);
  return show(ctx, `✅ تم عمل نسخة احتياطية:\n<code>${n}</code>`, kb([[B('🔙 رجوع', 'a:bk')]]));
});
bot.action('bk:list', (ctx) => {
  if (!guard(ctx, 'backup')) return;
  const l = listBackups().slice(0, 8);
  if (!l.length) return show(ctx, 'مفيش نسخ.', kb([[B('🔙 رجوع', 'a:bk')]]));
  return show(ctx, '♻️ اختار النسخة اللي تستعيدها:', kb([...l.map((n) => [B(n.replace('T', ' '), `rst:${n}`)]), [B('🔙 رجوع', 'a:bk')]]));
});
bot.action(/^rst:([\w-]+)$/, (ctx) => {
  if (!guard(ctx, 'backup')) return;
  return show(ctx, `⚠️ <b>استعادة النسخة</b>\n<code>${ctx.match[1]}</code>\n\nهتستبدل البيانات الحالية وجلسات واتساب (وبنعمل نسخة أمان قبلها). متأكد؟`, kb([[B('✅ استعادة', `rstok:${ctx.match[1]}`), B('❌ لا', 'bk:list')]]));
});
bot.action(/^rstok:([\w-]+)$/, async (ctx) => {
  if (!guard(ctx, 'backup')) return;
  try {
    const safety = makeBackup();
    await stopAll();
    restoreBackup(ctx.match[1]);
    audit(ctx.from.id, 'restore', `${ctx.match[1]} (safety: ${safety})`);
    startAll().catch(console.error);
    return show(ctx, `✅ تمت الاستعادة من <code>${ctx.match[1]}</code>\n(نسخة الأمان: <code>${safety}</code>)\nجاري إعادة تشغيل جلسات واتساب...`, kb([[B('🔙 رجوع', 'a:home')]]));
  } catch (e) {
    return ctx.reply('❌ فشلت الاستعادة: ' + e.message);
  }
});

// ───────────────────────── معالج النصوص (حسب الحالة) ─────────────────────────
bot.on('text', async (ctx) => {
  const u = ctx.state.u;
  const text = ctx.message.text;
  if (text.startsWith('/')) return;
  const st = state.get(u.id);
  if (!st) return home(ctx);
  state.delete(u.id);

  switch (st.a) {
    case 'pair': {
      let p = text.replace(/\D/g, '');
      if (p.startsWith('00')) p = p.slice(2);
      if (/^01\d{9}$/.test(p)) p = '2' + p;
      if (p.length < 8 || p.length > 15) {
        state.set(u.id, st);
        return ctx.reply('❌ الرقم غير صحيح. ابعته بالصيغة الدولية مثل 201012345678');
      }
      await ctx.reply('⏳ جاري توليد كود الربط...');
      u.wa = { phone: p, linking: true };
      save();
      try {
        const code = await startSession(u.id, p);
        const pretty = code ? `${code.slice(0, 4)}-${code.slice(4)}` : '';
        return ctx.reply(
          `🔑 <b>كود الربط:</b>\n\n<code>${pretty}</code>\n\n` +
            `1️⃣ افتح واتساب على الرقم <b>+${p}</b>\n2️⃣ الإعدادات ← الأجهزة المرتبطة ← ربط جهاز\n3️⃣ اختار «الربط برقم الهاتف بدلاً من ذلك»\n4️⃣ ادخل الكود ده\n\n⏳ الكود صالح لدقائق قليلة، وهيجيلك إشعار أول ما يتم الربط.`,
          { parse_mode: 'HTML', ...kb([[B('❌ إلغاء الربط', 'logout:yes')]]) },
        );
      } catch (e) {
        console.error('pairing failed:', e);
        await stopSession(u.id, false);
        u.wa = null;
        save();
        return ctx.reply('❌ فشل توليد الكود. اتأكد من الرقم وجرب تاني بعد دقيقة.', kb([[B('🔗 حاول تاني', 'pair')]]));
      }
    }
    case 'search': {
      const arg = text.replace(/\D/g, '');
      if (!arg) return ctx.reply('❌ ابعت أرقام بس.');
      return listView(ctx, 'ph', arg, 0);
    }
    case 'autotext':
      u.auto.text = clip(text, 1000);
      save();
      audit(u.id, 'autoreply_text');
      return showAuto(ctx);
    case 'contact': {
      const k = kb([[B('✉️ رد', `rp:${u.id}`)], ...(u.status === 'pending' ? [[B('✅ قبول', `ok:${u.id}`), B('❌ رفض', `no:${u.id}`)]] : [])]);
      await tg.sendMessage(OWNER, `📞 <b>رسالة من مستخدم</b>\n\n${userLine(u)}\n📌 ${u.status}\n\n💬 ${esc(clip(text, 3000))}`, { parse_mode: 'HTML', ...k });
      return ctx.reply('✅ وصلت رسالتك للمالك، هيرد عليك قريب.', kb([[BACK]]));
    }
    case 'reply':
      await tg.sendMessage(st.to, `📨 <b>رد المالك:</b>\n\n${esc(text)}`, { parse_mode: 'HTML', ...kb([[B('📞 رد عليه', 'contact')]]) }).catch(() => ctx.reply('❌ تعذر الإرسال.'));
      return ctx.reply('✅ تم إرسال ردك.');
    case 'adminpw': {
      ctx.deleteMessage().catch(() => {});
      const f = fails.get(u.id) || { n: 0, until: 0 };
      if (text === PASS) {
        fails.delete(u.id);
        panel.set(u.id, Date.now() + 12 * 3600e3);
        audit(u.id, 'panel_login');
        if (u.id !== OWNER) tg.sendMessage(OWNER, `🔐 <b>تسجيل دخول للوحة الإدارة</b>\n👤 ${esc(u.name)} (<code>${u.id}</code>)\n🕐 ${fmt(Date.now())}`, { parse_mode: 'HTML' }).catch(() => {});
        return adminHome(ctx);
      }
      f.n++;
      if (f.n >= 5) {
        f.until = Date.now() + 10 * 60e3;
        f.n = 0;
        tg.sendMessage(OWNER, `⚠️ <b>محاولات دخول فاشلة للوحة الإدارة</b>\n👤 ${esc(u.name)} (<code>${u.id}</code>)`, { parse_mode: 'HTML' }).catch(() => {});
      }
      fails.set(u.id, f);
      audit(u.id, 'panel_login_failed');
      return ctx.reply('❌ كلمة المرور غلط.');
    }
    case 'broadcast': {
      if (!can(u, 'broadcast') || !inPanel(u.id)) return;
      const targets = Object.values(db.users).filter((x) => x.status === 'approved' && x.id !== u.id);
      let ok = 0;
      for (const t of targets) {
        try {
          await tg.sendMessage(t.id, `📢 <b>إعلان من الإدارة</b>\n\n${esc(text)}`, { parse_mode: 'HTML' });
          ok++;
        } catch {}
        await sleep(60);
      }
      audit(u.id, 'broadcast', `${ok}/${targets.length}`);
      return ctx.reply(`✅ اتبعتت لـ ${ok} من ${targets.length}.`, kb([[B('🔙 رجوع', 'a:home')]]));
    }
  }
});

bot.catch((err, ctx) => console.error('bot error for', ctx.updateType, err));

// ───────────────────────── التشغيل ─────────────────────────
(async () => {
  await tg.setMyCommands(COMMANDS.map(([command, description]) => ({ command, description }))).catch(() => {});
  const me = await tg.getMe();
  console.log(`✅ البوت شغال: @${me.username}`);
  startAll().catch((e) => console.error('startAll error', e));
  setInterval(() => {
    try {
      makeBackup();
    } catch (e) {
      console.error('auto backup failed', e);
    }
  }, 6 * 3600e3);
  bot.launch();
})();

const shutdown = async (sig) => {
  console.log('stopping', sig);
  saveNow();
  await stopAll();
  bot.stop(sig);
  process.exit(0);
};
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
