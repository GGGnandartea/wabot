import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.join(__dirname, '..', 'data');
const REMINDERS_FILE = path.join(DATA_DIR, 'reminders.json');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

let remindersData = {
  nextId: 1,
  reminders: []
};

export function formatWibDateTime(ms) {
  return (
    new Date(ms).toLocaleString('id-ID', {
      timeZone: 'Asia/Jakarta',
      weekday: 'short',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }) + ' WIB'
  );
}

/**
 * Helper to get current Jakarta (WIB) wall-clock parts { year, month (1-12), day, hour, minute, dayOfWeek (0=Sun..6=Sat) }
 */
function getWibParts(ms = Date.now()) {
  const shifted = new Date(ms + WIB_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    dayOfWeek: shifted.getUTCDay()
  };
}

/**
 * Converts Jakarta (WIB) wall-clock components into UTC epoch milliseconds
 */
function wibPartsToEpochMs({ year, month, day, hour, minute, second = 0 }) {
  return Date.UTC(year, month - 1, day, hour, minute, second) - WIB_OFFSET_MS;
}

export function loadRemindersStore() {
  try {
    if (fs.existsSync(REMINDERS_FILE)) {
      const raw = fs.readFileSync(REMINDERS_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.reminders)) {
        remindersData = {
          nextId:
            Number(parsed.nextId) ||
            parsed.reminders.reduce((max, r) => Math.max(max, Number(r.id) || 0), 0) + 1,
          reminders: parsed.reminders
        };
      }
    } else {
      saveRemindersStore();
    }
  } catch (err) {
    console.error('[ReminderStore] Gagal memuat reminders.json:', err.message);
  }
  return remindersData;
}

export function saveRemindersStore() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(REMINDERS_FILE, JSON.stringify(remindersData, null, 2), 'utf-8');
  } catch (err) {
    console.error('[ReminderStore] Gagal menyimpan reminders.json:', err.message);
  }
}

export function addReminder({
  chatId,
  chatName = 'Grup',
  message,
  scheduledAt,
  repeat = 'none',
  createdBy = 'Anggota',
  creatorJid = ''
}) {
  const now = Date.now();
  const ts = Number(scheduledAt);
  if (!ts || Number.isNaN(ts)) {
    throw new Error('Waktu jadwal pengingat tidak valid.');
  }
  const cleanMessage = String(message || '').trim() || 'Pengingat terjadwal';
  const cleanRepeat = ['daily', 'weekly'].includes(repeat) ? repeat : 'none';

  const reminder = {
    id: remindersData.nextId++,
    chatId: String(chatId || ''),
    chatName: String(chatName || chatId || 'Grup'),
    message: cleanMessage,
    scheduledAt: ts,
    formattedSchedule: formatWibDateTime(ts),
    repeat: cleanRepeat,
    createdBy: String(createdBy || 'Anggota'),
    creatorJid: String(creatorJid || ''),
    createdAt: now,
    status: 'pending',
    sentAt: null
  };

  remindersData.reminders.push(reminder);
  remindersData.reminders.sort((a, b) => a.scheduledAt - b.scheduledAt);
  saveRemindersStore();
  return reminder;
}

export function getRemindersForChat(chatId, includeSent = false) {
  return remindersData.reminders.filter((r) => {
    const matchChat = !chatId || r.chatId === chatId;
    const matchStatus = includeSent ? true : r.status === 'pending';
    return matchChat && matchStatus;
  });
}

export function getAllReminders(includeSent = false) {
  return remindersData.reminders.filter((r) => (includeSent ? true : r.status === 'pending'));
}

export function getDueReminders(nowMs = Date.now()) {
  return remindersData.reminders.filter(
    (r) => r.status === 'pending' && Number(r.scheduledAt) <= nowMs
  );
}

/**
 * Marks a reminder as sent (or advances its schedule to next day/week if repeating)
 */
export function markReminderTriggered(id, nowMs = Date.now()) {
  const numId = Number(id);
  const item = remindersData.reminders.find((r) => Number(r.id) === numId);
  if (!item) return null;

  item.sentAt = nowMs;
  if (item.repeat === 'daily') {
    let nextTs = Number(item.scheduledAt) + 24 * 60 * 60 * 1000;
    while (nextTs <= nowMs) {
      nextTs += 24 * 60 * 60 * 1000;
    }
    item.scheduledAt = nextTs;
    item.formattedSchedule = formatWibDateTime(nextTs);
    item.status = 'pending';
  } else if (item.repeat === 'weekly') {
    let nextTs = Number(item.scheduledAt) + 7 * 24 * 60 * 60 * 1000;
    while (nextTs <= nowMs) {
      nextTs += 7 * 24 * 60 * 60 * 1000;
    }
    item.scheduledAt = nextTs;
    item.formattedSchedule = formatWibDateTime(nextTs);
    item.status = 'pending';
  } else {
    item.status = 'sent';
  }

  // Keep only last 30 sent reminders to prevent unbounded growth
  const sentItems = remindersData.reminders.filter((r) => r.status === 'sent');
  if (sentItems.length > 30) {
    const toDrop = new Set(sentItems.slice(0, sentItems.length - 30).map((r) => r.id));
    remindersData.reminders = remindersData.reminders.filter((r) => !toDrop.has(r.id));
  }

  remindersData.reminders.sort((a, b) => a.scheduledAt - b.scheduledAt);
  saveRemindersStore();
  return item;
}

export function deleteReminderById(id) {
  const numId = Number(id);
  const idx = remindersData.reminders.findIndex((r) => Number(r.id) === numId);
  if (idx === -1) return null;
  const [removed] = remindersData.reminders.splice(idx, 1);
  saveRemindersStore();
  return removed;
}

export function deleteReminderByQuery(chatId, queryText = '', quotedText = '') {
  const list = getRemindersForChat(chatId, false);
  if (list.length === 0) return null;

  const idMatch =
    String(queryText || '').match(/(?:#|no(?:mor)?\s*|id\s*)(\d+)/i) ||
    String(queryText || '').match(/\b(\d+)\b/) ||
    String(quotedText || '').match(/#(\d+)/);

  if (idMatch) {
    const found = list.find((r) => Number(r.id) === Number(idMatch[1]));
    if (found) return deleteReminderById(found.id);
  }

  const cleanQ = String(queryText || '')
    .toLowerCase()
    .replace(
      /\b(tolong|hapus|hapuskan|batal|batalkan|cancel|delete|buang|pengingat|reminder|jadwal|pesan|terjadwal|yang|ini|itu|tersebut|ya|dong|bot)\b/gi,
      ' '
    )
    .trim();

  const words = cleanQ.split(/\s+/).filter((w) => w.length >= 3);
  if (words.length > 0) {
    let best = null;
    let bestScore = 0;
    for (const r of list) {
      const hay = `${r.message} ${r.formattedSchedule}`.toLowerCase();
      let score = 0;
      for (const w of words) {
        if (hay.includes(w)) score++;
      }
      if (score > bestScore) {
        bestScore = score;
        best = r;
      }
    }
    if (best && bestScore > 0) return deleteReminderById(best.id);
  }

  if (/\b(tersebut|ini|itu|tadi|terakhir)\b/i.test(queryText) || list.length === 1) {
    return deleteReminderById(list[list.length - 1].id);
  }

  return null;
}

export function formatRemindersListText(chatId) {
  const list = getRemindersForChat(chatId, false);
  if (list.length === 0) {
    return '⏰ *Belum ada jadwal pengingat aktif di chat ini.*\n\nContoh cara buat pengingat:\n• `ai ingetin besok jam 10 pergi beli makan`\n• `ai ingetin 15 menit lagi angkat jemuran`\n• `ai ingetin setiap hari jam 07.00 sarapan`';
  }

  let out = `⏰ *DAFTAR PENGINGAT TERJADWAL (${list.length} Aktif)*\n\n`;
  for (const r of list) {
    const repeatTag =
      r.repeat === 'daily'
        ? ' 🔁 _(Setiap Hari)_'
        : r.repeat === 'weekly'
        ? ' 🔁 _(Mingguan)_'
        : '';
    out += `*#${r.id}* — *${r.message}*${repeatTag}\n`;
    out += `   🕒 ${r.formattedSchedule}\n`;
    out += `   👤 _Oleh ${r.createdBy}_\n\n`;
  }
  out += `💡 _Ketik \`ai hapus pengingat #ID\` untuk membatalkan pengingat._`;
  return out;
}

const DAY_NAME_MAP = {
  minggu: 0,
  ahad: 0,
  senin: 1,
  selasa: 2,
  rabu: 3,
  kamis: 4,
  jumat: 5,
  "jum'at": 5,
  sabtu: 6
};

const MONTH_NAME_MAP = {
  januari: 1,
  jan: 1,
  februari: 2,
  feb: 2,
  maret: 3,
  mar: 3,
  april: 4,
  apr: 4,
  mei: 5,
  juni: 6,
  jun: 6,
  juli: 7,
  jul: 7,
  agustus: 8,
  agu: 8,
  ags: 8,
  september: 9,
  sep: 9,
  sept: 9,
  oktober: 10,
  okt: 10,
  november: 11,
  nov: 11,
  desember: 12,
  des: 12
};

/**
 * Parses Indonesian natural language reminder/schedule commands.
 * Examples:
 * - "ingetin besok pergi beli makan jam 10"
 * - "tolong ingatkan saya besok jam 10.30 beli makan"
 * - "ingetin 10 menit lagi matiin kompor"
 * - "ingetin setiap hari jam 7 pagi sarapan"
 * - "jadwalin pesan jam 20.00 rapat tim"
 */
export function parseReminderCommand(questionText = '', quotedText = '', nowMs = Date.now()) {
  const raw = String(questionText || '').trim();
  const lower = raw.toLowerCase();

  // 1. Check LIST reminders
  if (
    /\b(?:list|daftar|lihat|cek|tampilkan|apa\s+aja|apa\s+saja)\s+(?:jadwal\s+)?(?:pengingat|ingatan|reminder|reminders|pesan\s+terjadwal)\b/i.test(
      lower
    )
  ) {
    return { action: 'list' };
  }

  // 2. Check DELETE / CANCEL reminder
  if (
    /\b(?:hapus|hapuskan|batal|batalkan|cancel|delete|buang)\b.*\b(?:pengingat|reminder|jadwal\s+pengingat|pesan\s+terjadwal)\b/i.test(
      lower
    )
  ) {
    return { action: 'delete', targetQuery: raw };
  }

  // 3. Check CREATE reminder intent
  const hasReminderKeyword =
    /\b(inget(?:in|kan)?|ingat(?:in|kan)?|remind(?:er)?|schedule(?:kan)?|jadwal(?:in|kan)?\s+(?:pesan|kirim|pengingat)|kirim\s+pesan\s+(?:jam|pukul|besok|lusa|nanti|tanggal|\d+\s+(?:menit|jam))|alarm)\b/i.test(
      lower
    );

  // Also detect phrasing like "catatan besok pergi beli makan jam 10 ... ingetin" or "besok jam 10 ... ingetin"
  if (!hasReminderKeyword) {
    return { action: 'none' };
  }

  // Avoid catching pure questions about how reminder works without any time indicator
  const hasRelativeTime = /\b(\d+)\s*(detik|menit|jam|hari)\s*(?:lagi|ke\s*depan|dari\s+sekarang)\b/i.test(
    lower
  );
  const hasClockTime = /\b(?:jam|pukul|pkl\.?)\s*(\d{1,2})(?:[:.](\d{2}))?\s*(pagi|siang|sore|malam|wib)?\b/i.test(
    lower
  );
  const hasColonTime = /\b([01]?\d|2[0-3]):([0-5]\d)\s*(wib|pagi|siang|sore|malam)?\b/i.test(lower);
  const hasDayPartOnly = /\b(besok|lusa|setiap\s+hari|tiap\s+hari|tiap\s+pagi|setiap\s+pagi|tiap\s+malam|setiap\s+malam)\s+(pagi|siang|sore|malam)\b/i.test(
    lower
  );

  if (!hasRelativeTime && !hasClockTime && !hasColonTime && !hasDayPartOnly) {
    return { action: 'none' };
  }

  let repeat = 'none';
  if (/\b(setiap\s+hari|tiap\s+hari|tiap\s+pagi|setiap\s+pagi|tiap\s+siang|setiap\s+siang|tiap\s+sore|setiap\s+sore|tiap\s+malam|setiap\s+malam|harian|daily)\b/i.test(lower)) {
    repeat = 'daily';
  } else if (/\b(setiap|tiap)\s+(senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad|minggu\s+sekali|pekan)\b/i.test(lower)) {
    repeat = 'weekly';
  }

  let scheduledAt = null;
  let stripped = raw;

  // CASE A: Relative duration ("10 menit lagi", "2 jam lagi", "30 detik lagi", "2 hari lagi")
  const relMatch = raw.match(/\b(\d+)\s*(detik|menit|jam|hari)\s*(?:lagi|ke\s*depan|dari\s+sekarang)\b/i);
  if (relMatch) {
    const qty = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    const mult =
      unit === 'detik'
        ? 1000
        : unit === 'menit'
        ? 60 * 1000
        : unit === 'jam'
        ? 60 * 60 * 1000
        : 24 * 60 * 60 * 1000;
    scheduledAt = nowMs + qty * mult;
    stripped = stripped.replace(relMatch[0], ' ');
  } else {
    // CASE B: Specific clock time & optional date/day in Asia/Jakarta (WIB)
    const nowWib = getWibParts(nowMs);
    let targetYear = nowWib.year;
    let targetMonth = nowWib.month;
    let targetDay = nowWib.day;
    let explicitDateOffset = false;

    // Detect "besok" / "lusa" / "hari ini"
    if (/\blusa\b/i.test(lower)) {
      const shifted = new Date(
        wibPartsToEpochMs({ year: targetYear, month: targetMonth, day: targetDay, hour: 12, minute: 0 }) +
          2 * 24 * 60 * 60 * 1000
      );
      const p = getWibParts(shifted.getTime());
      targetYear = p.year;
      targetMonth = p.month;
      targetDay = p.day;
      explicitDateOffset = true;
      stripped = stripped.replace(/\blusa\b/gi, ' ');
    } else if (/\bbesok\b/i.test(lower)) {
      const shifted = new Date(
        wibPartsToEpochMs({ year: targetYear, month: targetMonth, day: targetDay, hour: 12, minute: 0 }) +
          24 * 60 * 60 * 1000
      );
      const p = getWibParts(shifted.getTime());
      targetYear = p.year;
      targetMonth = p.month;
      targetDay = p.day;
      explicitDateOffset = true;
      stripped = stripped.replace(/\bbesok\b/gi, ' ');
    } else if (/\bhari\s+ini\b/i.test(lower)) {
      explicitDateOffset = true;
      stripped = stripped.replace(/\bhari\s+ini\b/gi, ' ');
    } else {
      // Detect explicit date: "tanggal 15", "tgl 15 desember", "15/12"
      const dateSlashMatch = raw.match(/\b(?:tanggal|tgl\.?)?\s*(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/i);
      const dateWordMatch = raw.match(
        /\b(?:tanggal|tgl\.?)\s*(\d{1,2})(?:\s+(januari|jan|februari|feb|maret|mar|april|apr|mei|juni|jun|juli|jul|agustus|agu|ags|september|sep|sept|oktober|okt|november|nov|desember|des))?(?:\s+(\d{4}))?\b/i
      );
      const weekdayMatch = raw.match(
        /\b(?:hari\s+|setiap\s+|tiap\s+)?(senin|selasa|rabu|kamis|jum'?at|sabtu|minggu|ahad)\b/i
      );

      if (dateSlashMatch) {
        targetDay = Number(dateSlashMatch[1]);
        targetMonth = Number(dateSlashMatch[2]);
        if (dateSlashMatch[3]) {
          const y = Number(dateSlashMatch[3]);
          targetYear = y < 100 ? 2000 + y : y;
        }
        explicitDateOffset = true;
        stripped = stripped.replace(dateSlashMatch[0], ' ');
      } else if (dateWordMatch) {
        targetDay = Number(dateWordMatch[1]);
        if (dateWordMatch[2]) {
          targetMonth = MONTH_NAME_MAP[dateWordMatch[2].toLowerCase()] || targetMonth;
        }
        if (dateWordMatch[3]) {
          targetYear = Number(dateWordMatch[3]);
        }
        explicitDateOffset = true;
        stripped = stripped.replace(dateWordMatch[0], ' ');
      } else if (weekdayMatch) {
        const wantedDow = DAY_NAME_MAP[weekdayMatch[1].toLowerCase()];
        if (wantedDow !== undefined) {
          let diff = (wantedDow - nowWib.dayOfWeek + 7) % 7;
          if (diff === 0 && !/\bhari\s+ini\b/i.test(lower)) {
            diff = 7;
          }
          const shifted = new Date(
            wibPartsToEpochMs({ year: targetYear, month: targetMonth, day: targetDay, hour: 12, minute: 0 }) +
              diff * 24 * 60 * 60 * 1000
          );
          const p = getWibParts(shifted.getTime());
          targetYear = p.year;
          targetMonth = p.month;
          targetDay = p.day;
          explicitDateOffset = true;
          stripped = stripped.replace(weekdayMatch[0], ' ');
        }
      }
    }

    // Parse hour & minute
    let hour = 8;
    let minute = 0;

    const clockMatch = raw.match(
      /\b(?:jam|pukul|pkl\.?)\s*(\d{1,2})(?:[:.](\d{2}))?\s*(pagi|siang|sore|malam|wib)?\b/i
    );
    const colonMatch = !clockMatch
      ? raw.match(/\b([01]?\d|2[0-3]):([0-5]\d)\s*(pagi|siang|sore|malam|wib)?\b/i)
      : null;

    if (clockMatch) {
      hour = Number(clockMatch[1]);
      minute = clockMatch[2] ? Number(clockMatch[2]) : 0;
      const period = (clockMatch[3] || '').toLowerCase();
      if (period === 'sore' && hour >= 1 && hour <= 7) hour += 12;
      else if (period === 'malam' && hour >= 1 && hour <= 11) hour += 12;
      else if (period === 'siang' && hour >= 1 && hour <= 4) hour += 12;
      else if (period === 'pagi' && hour === 12) hour = 0;
      stripped = stripped.replace(clockMatch[0], ' ');
    } else if (colonMatch) {
      hour = Number(colonMatch[1]);
      minute = Number(colonMatch[2]);
      const period = (colonMatch[3] || '').toLowerCase();
      if (period === 'sore' && hour >= 1 && hour <= 7) hour += 12;
      else if (period === 'malam' && hour >= 1 && hour <= 11) hour += 12;
      stripped = stripped.replace(colonMatch[0], ' ');
    } else {
      // Day-part default ("besok pagi" -> 07:00, "siang" -> 12:00, "sore" -> 16:00, "malam" -> 20:00)
      if (/\bpagi\b/i.test(lower)) hour = 7;
      else if (/\bsiang\b/i.test(lower)) hour = 12;
      else if (/\bsore\b/i.test(lower)) hour = 16;
      else if (/\bmalam\b/i.test(lower)) hour = 20;
    }

    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      return { action: 'none' };
    }

    scheduledAt = wibPartsToEpochMs({
      year: targetYear,
      month: targetMonth,
      day: targetDay,
      hour,
      minute
    });

    // If no explicit future date was given and the time already passed today, schedule for tomorrow
    if (!explicitDateOffset && scheduledAt <= nowMs) {
      scheduledAt += 24 * 60 * 60 * 1000;
    }
  }

  // Clean up reminder message text so it reads naturally (e.g. "pergi beli makan")
  let reminderMessage = stripped
    .replace(/\b(setiap\s+hari|tiap\s+hari|tiap\s+pagi|setiap\s+pagi|tiap\s+siang|setiap\s+siang|tiap\s+sore|setiap\s+sore|tiap\s+malam|setiap\s+malam|setiap|tiap)\b/gi, ' ')
    .replace(
      /\b(tolong|bantu|coba|minta|mohon|please|dong|ya|yah|deh|nih|bot|nanbot|nanti|entar|buat|untuk|buatkan|bikinin|catat(?:an|kan)?|save(?:kan)?|simpan(?:kan)?|inget(?:in|kan)?|ingat(?:in|kan)?|remind(?:er)?|schedule(?:kan)?|jadwal(?:in|kan)?|kirim(?:kan)?\s+pesan|saya|aku|kami|kita|di\s+grup\s+ini|di\s+sini|kesini|ke\s+sini|ke\s+grup)\b/gi,
      ' '
    )
    .replace(/^\s*[,.:;-]+|[,.:;-]+\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!reminderMessage && quotedText && quotedText.trim()) {
    reminderMessage = quotedText.trim();
  }
  if (!reminderMessage) {
    reminderMessage = raw;
  }

  return {
    action: 'create',
    message: reminderMessage,
    scheduledAt,
    formattedSchedule: formatWibDateTime(scheduledAt),
    repeat
  };
}

loadRemindersStore();
