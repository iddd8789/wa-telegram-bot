import fs from 'fs';
import path from 'path';

export const DATA = path.resolve('data');
export const BACKUPS = path.resolve('backups');
const SESSIONS = path.resolve('sessions');
fs.mkdirSync(path.join(DATA, 'media'), { recursive: true });
fs.mkdirSync(BACKUPS, { recursive: true });
const FILE = path.join(DATA, 'db.json');

export const PERMS = {
  users: '👥 إدارة المستخدمين',
  stats: '📊 الإحصائيات العامة',
  audit: '🧾 سجل العمليات',
  backup: '💾 النسخ الاحتياطي',
  broadcast: '📢 الرسائل الجماعية',
  maintenance: '🛠 وضع الصيانة',
};

const blank = () => ({
  users: {},
  messages: [],
  audit: [],
  settings: { maintenance: false, seq: 0 },
});

function load() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    const b = blank();
    return { ...b, ...d, settings: { ...b.settings, ...(d.settings || {}) } };
  } catch {
    return blank();
  }
}

export let db = load();
export const reload = () => {
  db = load();
};

let timer = null;
export function save() {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    saveNow();
  }, 1000);
}
export function saveNow() {
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(db));
  fs.renameSync(FILE + '.tmp', FILE);
}

export function audit(actor, action, detail = '') {
  db.audit.push({ ts: Date.now(), actor, action, detail });
  if (db.audit.length > 3000) db.audit.splice(0, db.audit.length - 3000);
  save();
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

export function makeBackup() {
  saveNow();
  const name = stamp();
  const dir = path.join(BACKUPS, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(FILE, path.join(dir, 'db.json'));
  if (fs.existsSync(SESSIONS)) fs.cpSync(SESSIONS, path.join(dir, 'sessions'), { recursive: true });
  // نحتفظ بآخر 20 نسخة فقط
  for (const old of listBackups().slice(20)) fs.rmSync(path.join(BACKUPS, old), { recursive: true, force: true });
  return name;
}

export function listBackups() {
  return fs
    .readdirSync(BACKUPS, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();
}

export function restoreBackup(name) {
  const dir = path.join(BACKUPS, name);
  if (!fs.existsSync(path.join(dir, 'db.json'))) throw new Error('backup not found');
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  fs.copyFileSync(path.join(dir, 'db.json'), FILE);
  fs.rmSync(SESSIONS, { recursive: true, force: true });
  if (fs.existsSync(path.join(dir, 'sessions'))) fs.cpSync(path.join(dir, 'sessions'), SESSIONS, { recursive: true });
  reload();
}
