import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  downloadMediaMessage,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  proto,
  Browsers
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { fileURLToPath } from 'url';
import { getConfig, saveConfig, normalizePhoneNumber } from './config.js';
import {
  addGroupMessage,
  upsertGroupMetadata,
  getTotalMessagesCount,
  getGroupsSummary
} from './chatStore.js';
import {
  addSavedNote,
  deleteSavedNoteByQuery,
  findSavedFileNoteToSend,
  getAllSavedNotes,
  formatNotesListText,
  parseNoteCommand,
  SAVED_DOCS_DIR
} from './notesStore.js';
import {
  uploadBufferToGoogleDrive,
  downloadBufferFromGoogleDrive,
  MAX_FILE_SIZE_BYTES
} from './driveService.js';
import {
  createWhatsAppSticker,
  createBratSticker,
  createQcSticker,
  parseStickerCommand,
  parseBratCommand,
  parseQcCommand
} from './stickerService.js';
import {
  downloadInstagramMedia,
  downloadTikTokVideo,
  downloadYouTubeMp3,
  parseMediaDownloadCommand,
  parsePlayMusicCommand,
  searchAndDownloadYouTubeMusic,
  searchYouTubeTrackInfo
} from './mediaDownloader.js';
import {
  OWNER_ONLY_DENIAL_TEXT,
  buildOwnerDefenseReply,
  buildServerUptimeReport,
  createAnimatedStickerFromVideo,
  createSoundStickerAssetsFromVideo,
  createVideoNoteFromVideo,
  detectOwnerInsult,
  extractVoiceStickerFromVideo,
  parseOwnerOnlyCommand,
  patchSoundStickerProtobuf,
  runOoklaSpeedtest
} from './ownerFeatures.js';

patchSoundStickerProtobuf(proto);
import {
  addReminder,
  deleteReminderByQuery,
  formatRemindersListText,
  getAllReminders,
  getDueReminders,
  markReminderTriggered,
  parseReminderCommand
} from './reminderStore.js';
import {
  editAIImage,
  generateAIImage,
  parseImageEditCommand,
  parseImageGenCommand
} from './imageGenService.js';
import {
  fetchCryptoPriceReport,
  fetchGoldPriceReport
} from './externalInfoService.js';
import { generateGroupAIReply } from './aiService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const AUTH_DIR = path.join(__dirname, '..', 'data', 'auth_info');

export const botEvents = new EventEmitter();

let sock = null;
let connectionStatus = 'disconnected'; // 'disconnected' | 'connecting' | 'qr' | 'connected'
let qrDataUrl = null;
let qrRaw = null;
let botInfo = {
  phoneNumber: null,
  jid: null,
  lid: null,
  name: null
};
let reconnectTimer = null;
let isStarting = false;
let reminderSchedulerTimer = null;
let isCheckingReminders = false;
let isSpeedtestRunning = false;
const botStartedAt = Date.now();
const lidToPhoneMap = new Map();

function indexGroupParticipants(meta) {
  if (!meta || !Array.isArray(meta.participants)) return;
  const config = getConfig();
  const ownerPhone = normalizePhoneNumber(config.ownerNumber || '6282116847292');
  for (const p of meta.participants) {
    const idNum = getIdNumber(p.id);
    const phoneNum = getIdNumber(p.phoneNumber || (p.id?.endsWith('@s.whatsapp.net') ? p.id : ''));
    const lidNum = getIdNumber(p.lid || (p.id?.endsWith('@lid') ? p.id : ''));
    if (lidNum && phoneNum) {
      lidToPhoneMap.set(lidNum, phoneNum);
      if (phoneNum === ownerPhone && config.ownerLid !== lidNum) {
        saveConfig({ ownerLid: lidNum });
      }
    } else if (idNum && phoneNum && idNum !== phoneNum) {
      lidToPhoneMap.set(idNum, phoneNum);
    }
  }
}

function isMessageFromOwner(msg, senderJid) {
  const config = getConfig();
  const ownerPhone = normalizePhoneNumber(config.ownerNumber || '6282116847292');
  const ownerLid = String(config.ownerLid || '').replace(/[^0-9]/g, '');

  const candidates = [
    msg?.key?.participantAlt,
    msg?.key?.participant,
    msg?.key?.remoteJidAlt,
    msg?.key?.remoteJid,
    msg?.participant,
    senderJid
  ]
    .filter(Boolean)
    .map((j) => getIdNumber(j))
    .filter(Boolean);

  for (const num of candidates) {
    if (normalizePhoneNumber(num) === ownerPhone) return true;
    if (ownerLid && num === ownerLid) return true;
    const mappedPhone = lidToPhoneMap.get(num);
    if (mappedPhone && normalizePhoneNumber(mappedPhone) === ownerPhone) return true;
  }
  return false;
}

async function processDueReminders() {
  if (isCheckingReminders || !sock || connectionStatus !== 'connected') return;
  const dueList = getDueReminders(Date.now());
  if (dueList.length === 0) return;

  isCheckingReminders = true;
  try {
    const config = getConfig();
    for (const r of dueList) {
      if (!r.chatId) {
        markReminderTriggered(r.id);
        continue;
      }

      const repeatLabel =
        r.repeat === 'daily'
          ? '\n🔁 _Pengingat Harian (besok akan diingatkan lagi di jam yang sama)_'
          : r.repeat === 'weekly'
          ? '\n🔁 _Pengingat Mingguan_'
          : '';

      const reminderText =
        `⏰ *PENGINGAT OTOMATIS — ${config.botName || 'NANBOT'}*\n\n` +
        `Halo *${r.createdBy || 'Teman'}*! Waktunya untuk:\n` +
        `📌 *${r.message}*\n\n` +
        `🕒 Jadwal: ${r.formattedSchedule}${repeatLabel}`;

      try {
        const msgPayload = { text: reminderText };
        if (r.chatId.endsWith('@g.us') && r.creatorJid) {
          msgPayload.mentions = [r.creatorJid];
        }

        const sent = await sock.sendMessage(r.chatId, msgPayload);
        markReminderTriggered(r.id);

        if (r.chatId.endsWith('@g.us')) {
          addGroupMessage({
            id: sent?.key?.id,
            groupId: r.chatId,
            groupName: r.chatName || r.chatId,
            senderJid: botInfo.jid || 'bot',
            senderName: `${config.botName || 'Bot AI'}`,
            text: reminderText,
            quotedText: '',
            quotedSender: '',
            timestamp: Date.now(),
            isBot: true
          });
        }

        addActivityLog(
          'save',
          `⏰ Pengingat #${r.id} Terkirim (${r.chatName || r.chatId})`,
          `${r.message} — untuk ${r.createdBy}`
        );
        emitStatusUpdate();
      } catch (sendErr) {
        console.error(`[ReminderScheduler] Gagal mengirim pengingat #${r.id}:`, sendErr.message);
        addActivityLog('error', `Gagal Kirim Pengingat #${r.id}`, sendErr.message);
      }
    }
  } finally {
    isCheckingReminders = false;
  }
}

function ensureReminderSchedulerRunning() {
  if (reminderSchedulerTimer) return;
  reminderSchedulerTimer = setInterval(() => {
    processDueReminders().catch(() => {});
  }, 15000);
}

// Caches for readable names
const groupNamesCache = new Map();
const contactNamesCache = new Map();
const activityLogs = [];
const processedMsgIds = new Set();

export function addActivityLog(type, title, detail = '') {
  const item = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    time: new Date().toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta' }),
    timestamp: Date.now(),
    type, // 'info' | 'mention' | 'reply' | 'error' | 'message' | 'save'
    title,
    detail
  };
  activityLogs.unshift(item);
  if (activityLogs.length > 100) {
    activityLogs.pop();
  }
  botEvents.emit('activity', item);
  return item;
}

export function getBotState() {
  return {
    status: connectionStatus,
    qrDataUrl,
    botInfo,
    totalMessages: getTotalMessagesCount(),
    savedNotesCount: getAllSavedNotes().length,
    remindersCount: getAllReminders(false).length,
    groupsCount: getGroupsSummary().length,
    logs: activityLogs.slice(0, 50)
  };
}

export function emitStatusUpdate() {
  botEvents.emit('status', getBotState());
}

/**
 * Unwraps ephemeral (disappearing), viewOnce, or edited message wrappers
 */
function unwrapMessageContent(msgContent) {
  if (!msgContent) return null;
  if (msgContent.ephemeralMessage?.message) {
    return unwrapMessageContent(msgContent.ephemeralMessage.message);
  }
  if (msgContent.viewOnceMessage?.message) {
    return unwrapMessageContent(msgContent.viewOnceMessage.message);
  }
  if (msgContent.viewOnceMessageV2?.message) {
    return unwrapMessageContent(msgContent.viewOnceMessageV2.message);
  }
  if (msgContent.viewOnceMessageV2Extension?.message) {
    return unwrapMessageContent(msgContent.viewOnceMessageV2Extension.message);
  }
  if (msgContent.documentWithCaptionMessage?.message) {
    return unwrapMessageContent(msgContent.documentWithCaptionMessage.message);
  }
  if (msgContent.editedMessage?.message?.protocolMessage?.editedMessage) {
    return unwrapMessageContent(msgContent.editedMessage.message.protocolMessage.editedMessage);
  }
  return msgContent;
}

/**
 * Extracts text, contextInfo, and media descriptor from an unwrapped Baileys message object
 */
function extractTextAndContext(rawMsgContent) {
  const m = unwrapMessageContent(rawMsgContent);
  if (!m) return { text: '', contextInfo: null, mediaInfo: null, unwrapped: null };

  const docMsg = m.documentMessage;
  const imgMsg = m.imageMessage;
  const vidMsg = m.videoMessage;

  let text =
    m.conversation ||
    m.extendedTextMessage?.text ||
    imgMsg?.caption ||
    vidMsg?.caption ||
    docMsg?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    m.templateButtonReplyMessage?.selectedDisplayText ||
    '';

  if (!text && docMsg?.fileName) {
    text = `[Dokumen: ${docMsg.fileName}]`;
  }

  const contextInfo =
    m.extendedTextMessage?.contextInfo ||
    imgMsg?.contextInfo ||
    vidMsg?.contextInfo ||
    docMsg?.contextInfo ||
    null;

  let mediaInfo = null;
  if (docMsg) {
    mediaInfo = {
      mediaType: 'document',
      originalName: docMsg.fileName || `dokumen-${Date.now()}.bin`,
      mimeType: docMsg.mimetype || 'application/octet-stream',
      fileLength: Number(docMsg.fileLength || 0)
    };
  } else if (imgMsg) {
    const ext = (imgMsg.mimetype || 'image/jpeg').split('/')[1]?.split(';')[0] || 'jpg';
    mediaInfo = {
      mediaType: 'image',
      originalName: `foto-${Date.now()}.${ext}`,
      mimeType: imgMsg.mimetype || 'image/jpeg',
      fileLength: Number(imgMsg.fileLength || 0)
    };
  } else if (vidMsg) {
    const ext = (vidMsg.mimetype || 'video/mp4').split('/')[1]?.split(';')[0] || 'mp4';
    mediaInfo = {
      mediaType: 'video',
      originalName: `video-${Date.now()}.${ext}`,
      mimeType: vidMsg.mimetype || 'video/mp4',
      fileLength: Number(vidMsg.fileLength || 0)
    };
  }

  return { text: text.trim(), contextInfo, mediaInfo, unwrapped: m };
}

async function downloadRawMediaBuffer(messageWrapper) {
  if (!messageWrapper) return null;
  const buffer = await downloadMediaMessage(
    messageWrapper,
    'buffer',
    {},
    {
      logger: pino({ level: 'silent' }),
      reuploadRequest: sock?.updateMediaMessage
    }
  );
  return buffer || null;
}

/**
 * Downloads media from WhatsApp, uploads to Google Drive if configured (and deletes local temporary buffer),
 * or stores in local data/saved_docs/ if Google Drive is not configured.
 */
async function downloadAndSaveMedia(messageWrapper, mediaInfo, customTitle = '') {
  if (!messageWrapper || !mediaInfo) return null;

  if (mediaInfo.fileLength && mediaInfo.fileLength > MAX_FILE_SIZE_BYTES) {
    throw new Error(
      `Ukuran file terlalu besar (${(mediaInfo.fileLength / (1024 * 1024)).toFixed(
        1
      )} MB). Bot hanya menyimpan file ringan maksimal 15 MB.`
    );
  }

  const buffer = await downloadRawMediaBuffer(messageWrapper);
  if (!buffer) return null;

  if (buffer.length > MAX_FILE_SIZE_BYTES) {
    throw new Error(
      `Ukuran file (${(buffer.length / (1024 * 1024)).toFixed(
        1
      )} MB) melebihi batas maksimal 15 MB.`
    );
  }

  const config = getConfig();
  const extMatch = String(mediaInfo.originalName || '').match(/(\.[a-zA-Z0-9]{2,5})$/);
  const ext = extMatch ? extMatch[1] : mediaInfo.mediaType === 'image' ? '.jpg' : '';

  // If user specified a realistic title (e.g. "jadwal dinas Nandar"), use it for the file name too!
  let displayFileName = mediaInfo.originalName || `file${ext}`;
  if (
    customTitle &&
    customTitle !== 'Catatan Penting' &&
    (/^foto-\d+/i.test(displayFileName) || /^dokumen-\d+/i.test(displayFileName))
  ) {
    displayFileName = `${customTitle}${ext}`;
  }

  const safeOriginal = String(displayFileName)
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(-80);
  const tempFileName = `${Date.now()}-${safeOriginal}`;
  const tempFilePath = path.join(SAVED_DOCS_DIR, tempFileName);

  // Save temporarily on disk first
  fs.writeFileSync(tempFilePath, buffer);

  // If Google Drive is enabled & Script URL is configured, upload to Google Drive and delete local temp file!
  if (config.googleDriveEnabled !== false && (config.googleDriveScriptUrl || '').trim()) {
    try {
      const driveResult = await uploadBufferToGoogleDrive({
        buffer,
        fileName: displayFileName,
        mimeType: mediaInfo.mimeType
      });

      if (driveResult?.driveFileId) {
        // Delete temporary local file immediately after uploading to Google Drive
        try {
          if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
        } catch {
          // Ignore unlink error
        }

        return {
          mediaType: mediaInfo.mediaType || 'document',
          originalName: displayFileName,
          mimeType: mediaInfo.mimeType,
          sizeBytes: buffer.length,
          storage: 'gdrive',
          driveFileId: driveResult.driveFileId,
          driveViewUrl: driveResult.driveViewUrl,
          driveDownloadUrl: driveResult.driveDownloadUrl,
          savedFileName: null
        };
      }
    } catch (err) {
      console.error('[WABot] Gagal upload ke Google Drive, menyimpan di lokal sebagai cadangan:', err.message);
      addActivityLog('error', 'Upload Google Drive Gagal (Disimpan Lokal)', err.message);
    }
  }

  return {
    mediaType: mediaInfo.mediaType || 'document',
    originalName: displayFileName,
    mimeType: mediaInfo.mimeType,
    sizeBytes: buffer.length,
    storage: 'local',
    savedFileName: tempFileName
  };
}

function getIdNumber(jid) {
  if (!jid) return '';
  const norm = jidNormalizedUser(jid);
  return norm.split('@')[0].split(':')[0];
}

function resolveSenderName(jid, pushName) {
  if (pushName && pushName.trim()) {
    if (jid) contactNamesCache.set(jidNormalizedUser(jid), pushName.trim());
    return pushName.trim();
  }
  if (!jid) return 'Anggota';
  const norm = jidNormalizedUser(jid);
  if (contactNamesCache.has(norm)) {
    return contactNamesCache.get(norm);
  }
  const num = getIdNumber(norm);
  return num ? `+${num}` : 'Anggota';
}

async function resolveGroupName(groupId) {
  if (!groupId || !groupId.endsWith('@g.us')) return groupId;
  if (groupNamesCache.has(groupId)) {
    return groupNamesCache.get(groupId);
  }
  if (sock) {
    try {
      const meta = await sock.groupMetadata(groupId);
      indexGroupParticipants(meta);
      if (meta?.subject) {
        groupNamesCache.set(groupId, meta.subject);
        upsertGroupMetadata(groupId, meta.subject);
        return meta.subject;
      }
    } catch {
      // Ignore metadata fetch error
    }
  }
  return groupId;
}

/**
 * Checks if the message mentions or triggers the bot, and returns the cleaned question
 */
function checkBotTrigger(text, contextInfo) {
  const config = getConfig();
  const botPhoneNum = getIdNumber(botInfo.jid);
  const botLidNum = getIdNumber(botInfo.lid);

  const mentionedJids = contextInfo?.mentionedJid || [];
  const normalizedMentions = mentionedJids.map((j) => getIdNumber(j)).filter(Boolean);

  // 1. Check @mention in mentionedJid array or @number in text
  let isMentioned = false;
  if (config.replyOnMention !== false) {
    if (botPhoneNum && (normalizedMentions.includes(botPhoneNum) || text.includes(`@${botPhoneNum}`))) {
      isMentioned = true;
    }
    if (botLidNum && (normalizedMentions.includes(botLidNum) || text.includes(`@${botLidNum}`))) {
      isMentioned = true;
    }
  }

  // 2. Check if user replied/quoted the bot's own message
  let isQuotingBot = false;
  if (config.replyOnQuoteBot !== false && contextInfo?.participant) {
    const quotedAuthorNum = getIdNumber(contextInfo.participant);
    if (
      (botPhoneNum && quotedAuthorNum === botPhoneNum) ||
      (botLidNum && quotedAuthorNum === botLidNum)
    ) {
      isQuotingBot = true;
    }
  }

  // 3. Check custom prefixes (e.g. @bot, !ai, /ai, ai)
  let matchedPrefix = null;
  const rawPrefixes = Array.isArray(config.customPrefixes)
    ? config.customPrefixes
    : ['@bot', '!ai', '/ai', 'ai'];
  const prefixes = rawPrefixes
    .flatMap((item) => String(item || '').split(/[,;\s]+/))
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const lowerText = text.toLowerCase();
  for (const cleanP of prefixes) {
    if (
      lowerText === cleanP ||
      lowerText.startsWith(`${cleanP} `) ||
      lowerText.startsWith(`${cleanP}\n`) ||
      lowerText.startsWith(`${cleanP}:`) ||
      lowerText.startsWith(`${cleanP},`)
    ) {
      matchedPrefix = cleanP;
      break;
    }
  }

  // 4. Direct commands: .menu / .play / .brat / .qc / .rangkum / .crypto / .emas / .edit / .ytmp3 / .tt / .ig / .sticker / .ptv / .uptime / .speedtest / .gambar
  const isDirectSpecialCmd =
    /^(?:[.!/])?(?:stik?ker|sticker|stik?ker\s*suara|sticker\s*suara|stik?ker\s*vid(?:eo|io)|sticker\s*vid(?:eo|io))\b/i.test(text.trim()) ||
    /^[.!/](?:menu|help|play|playvn|playmp3|playcard|lagu|musik|song|brat|bratgreen|brathijau|brat2|qc|rangkum|summary|crypto|koin|coin|emas|gold|edit|editfoto|editgambar|ubahfoto|gantifoto|ytmp3|ytmusic|ytaudio|tt|tiktok|ttdl|ig|igdl|instagram|reels|ptv|uptime|speedtest|suara|vn|voicenote|audio|sound|menuowner|ownermenu|cek|gambar|img|image|imagine|draw|lukis)\b/i.test(text.trim());

  const triggered = isMentioned || isQuotingBot || Boolean(matchedPrefix) || isDirectSpecialCmd;
  if (!triggered) {
    return { triggered: false, cleanQuestion: '' };
  }

  // Strip @botPhoneNum, @botLidNum, and custom prefix from the question text
  let cleaned = text;
  if (botPhoneNum) {
    cleaned = cleaned.replace(new RegExp(`@${botPhoneNum}\\b`, 'gi'), '');
  }
  if (botLidNum) {
    cleaned = cleaned.replace(new RegExp(`@${botLidNum}\\b`, 'gi'), '');
  }
  if (matchedPrefix) {
    const escaped = matchedPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(`^${escaped}[\\s:,]*`, 'i'), '');
  }
  cleaned = cleaned.trim();

  return {
    triggered: true,
    cleanQuestion: cleaned,
    triggerType: isMentioned
      ? 'mention'
      : isQuotingBot
      ? 'reply'
      : matchedPrefix
      ? 'prefix'
      : 'command'
  };
}

export async function startWhatsAppBot() {
  if (isStarting) return;
  isStarting = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  try {
    if (!fs.existsSync(AUTH_DIR)) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    }

    connectionStatus = 'connecting';
    ensureReminderSchedulerRunning();
    emitStatusUpdate();

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    let version = [2, 3000, 1023223821];
    try {
      const latest = await fetchLatestBaileysVersion();
      if (latest?.version) {
        version = latest.version;
      }
    } catch {
      // Fallback to default version
    }

    const logger = pino({ level: 'silent' });

    sock = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: true,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        qrRaw = qr;
        connectionStatus = 'qr';
        try {
          qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 1 });
        } catch (err) {
          console.error('[WABot] Gagal generate QR Data URL:', err.message);
        }
        addActivityLog('info', 'QR Code Baru Tersedia', 'Silakan scan QR Code di Web Dashboard menggunakan WhatsApp Anda.');
        emitStatusUpdate();
      }

      if (connection === 'open') {
        qrDataUrl = null;
        qrRaw = null;
        connectionStatus = 'connected';

        const rawId = sock.user?.id || '';
        const rawLid = sock.user?.lid || '';
        const normJid = rawId ? jidNormalizedUser(rawId) : null;
        const normLid = rawLid ? jidNormalizedUser(rawLid) : null;

        botInfo = {
          jid: normJid,
          lid: normLid,
          phoneNumber: getIdNumber(normJid),
          name: sock.user?.name || sock.user?.verifiedName || 'Bot WhatsApp'
        };

        addActivityLog(
          'info',
          'WhatsApp Terhubung!',
          `Nomor Bot: +${botInfo.phoneNumber} (${botInfo.name})`
        );
        emitStatusUpdate();
        ensureReminderSchedulerRunning();
        setTimeout(() => processDueReminders().catch(() => {}), 3000);

        try {
          const groups = await sock.groupFetchAllParticipating();
          for (const [gId, meta] of Object.entries(groups)) {
            indexGroupParticipants(meta);
            if (meta?.subject) {
              groupNamesCache.set(gId, meta.subject);
              upsertGroupMetadata(gId, meta.subject);
            }
          }
          emitStatusUpdate();
        } catch (err) {
          console.error('[WABot] Gagal memuat daftar grup awal:', err.message);
        }
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

        qrDataUrl = null;
        qrRaw = null;
        connectionStatus = 'disconnected';
        emitStatusUpdate();

        if (statusCode === DisconnectReason.loggedOut) {
          addActivityLog('error', 'Sesi WhatsApp Logout', 'Sesi telah keluar. Menghapus sesi lama & menyiapkan QR baru...');
          await logoutWhatsAppBot(true);
        } else if (shouldReconnect) {
          addActivityLog('info', 'Koneksi Terputus Sementara', `Mencoba menghubungkan ulang dalam 4 detik... (Kode: ${statusCode || 'unknown'})`);
          reconnectTimer = setTimeout(() => {
            startWhatsAppBot();
          }, 4000);
        }
      }
    });

    // Sync historical group messages when WhatsApp connects
    sock.ev.on('messaging-history.set', async ({ messages, contacts, chats }) => {
      if (Array.isArray(chats)) {
        for (const c of chats) {
          if (c.id?.endsWith('@g.us') && c.name) {
            groupNamesCache.set(c.id, c.name);
            upsertGroupMetadata(c.id, c.name);
          }
        }
      }
      if (Array.isArray(contacts)) {
        for (const c of contacts) {
          const name = c.notify || c.name || c.verifiedName;
          if (c.id && name) {
            contactNamesCache.set(jidNormalizedUser(c.id), name);
          }
        }
      }
      if (Array.isArray(messages)) {
        let importedCount = 0;
        for (const msg of messages) {
          const remoteJid = msg.key?.remoteJid;
          if (!remoteJid || !remoteJid.endsWith('@g.us')) continue;
          const { text, contextInfo } = extractTextAndContext(msg.message);
          if (!text) continue;

          const senderJid = msg.key?.participant || msg.participant || '';
          const senderName = resolveSenderName(senderJid, msg.pushName);
          const groupName = groupNamesCache.get(remoteJid) || remoteJid;
          const { text: quotedText } = extractTextAndContext(contextInfo?.quotedMessage);
          const quotedSender = contextInfo?.participant
            ? resolveSenderName(contextInfo.participant, null)
            : '';

          const added = addGroupMessage({
            id: msg.key?.id,
            groupId: remoteJid,
            groupName,
            senderJid,
            senderName,
            text,
            quotedText,
            quotedSender,
            timestamp: Number(msg.messageTimestamp) || Date.now(),
            isBot: Boolean(msg.key?.fromMe)
          });
          if (added) importedCount++;
        }
        if (importedCount > 0) {
          addActivityLog('info', 'Sinkronisasi Riwayat Grup', `Berhasil menyimpan ${importedCount} pesan riwayat grup dari WhatsApp.`);
          emitStatusUpdate();
        }
      }
    });

    // Listen to incoming messages
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (!Array.isArray(messages)) return;

      for (const msg of messages) {
        try {
          if (!msg.message) continue;
          const remoteJid = msg.key?.remoteJid;
          if (!remoteJid || remoteJid === 'status@broadcast') continue;

          const msgId = msg.key?.id;
          if (msgId && processedMsgIds.has(msgId)) continue;
          if (msgId) {
            processedMsgIds.add(msgId);
            if (processedMsgIds.size > 2000) {
              const first = processedMsgIds.values().next().value;
              processedMsgIds.delete(first);
            }
          }

          const isGroup = remoteJid.endsWith('@g.us');
          const { text, contextInfo, mediaInfo } = extractTextAndContext(msg.message);
          if (!text && !mediaInfo) continue;

          const senderJid = isGroup
            ? msg.key?.participant || msg.participant || ''
            : remoteJid;
          const senderName = resolveSenderName(senderJid, msg.pushName);

          let groupName = remoteJid;
          if (isGroup) {
            groupName = await resolveGroupName(remoteJid);
          }

          const {
            text: quotedText,
            mediaInfo: quotedMediaInfo,
            unwrapped: quotedUnwrapped
          } = extractTextAndContext(contextInfo?.quotedMessage);
          const quotedSender = contextInfo?.participant
            ? resolveSenderName(contextInfo.participant, null)
            : '';

          // 1. Always store group messages into temporary chatStore
          if (isGroup && text) {
            addGroupMessage({
              id: msgId,
              groupId: remoteJid,
              groupName,
              senderJid,
              senderName,
              text,
              quotedText,
              quotedSender,
              timestamp: Number(msg.messageTimestamp) || Date.now(),
              isBot: Boolean(msg.key?.fromMe)
            });
            emitStatusUpdate();
          }

          // Only respond to live incoming messages ('notify') and ignore bot's own messages
          if (type !== 'notify' || msg.key?.fromMe) continue;

          const config = getConfig();
          const isOwner = isMessageFromOwner(msg, senderJid);

          // Anti-insult guard: nobody (other than owner) may insult Bos Nandar!
          if (!isOwner && detectOwnerInsult(text)) {
            const defenseMsg = buildOwnerDefenseReply(senderName);
            await sock.sendMessage(remoteJid, { text: defenseMsg }, { quoted: msg });
            addActivityLog(
              'info',
              `🛡️ Membela Bos Nandar di "${groupName}"`,
              `Menegur ${senderName} karena menghina pemilik bot`
            );
            emitStatusUpdate();
            continue;
          }

          // Allow Owner to always use private chat commands even if allowPrivateChat is off
          if (!isGroup && !config.allowPrivateChat && !isOwner) continue;
          if (
            isGroup &&
            Array.isArray(config.allowedGroups) &&
            config.allowedGroups.length > 0 &&
            !config.allowedGroups.includes(remoteJid)
          ) {
            continue;
          }

          const checkPrivateChatTrigger = (rawMsg) => {
            const trimmed = String(rawMsg || '').trim();
            if (!trimmed) return { triggered: false, cleanQuestion: '' };
            if (/^\.[a-zA-Z]/.test(trimmed)) {
              return { triggered: true, cleanQuestion: trimmed, triggerType: 'private-dot' };
            }
            if (/^ai(?:$|[\s:,\n])/i.test(trimmed)) {
              return {
                triggered: true,
                cleanQuestion: trimmed.replace(/^ai[\s:,\n]*/i, '').trim(),
                triggerType: 'private-ai'
              };
            }
            return { triggered: false, cleanQuestion: '' };
          };

          const triggerCheck = isGroup
            ? checkBotTrigger(text, contextInfo)
            : checkPrivateChatTrigger(text);

          if (!triggerCheck.triggered) continue;

          const question = triggerCheck.cleanQuestion;
          addActivityLog(
            'mention',
            `Pesan dari ${senderName}${isOwner ? ' 👑 (Owner)' : ''} di "${groupName}"`,
            question || '(Lampiran / Tanpa teks)'
          );

          try {
            await sock.sendPresenceUpdate('composing', remoteJid);
          } catch {
            // Ignore presence error
          }

          // ==========================================================
          // A0. PUBLIC .menu / .help COMMAND (OPEN FOR EVERYONE)
          // ==========================================================
          if (/^[.!/]?(?:menu|help)\b$/i.test(text.trim()) || /^[.!/]?(?:menu|help)\b$/i.test(question.trim())) {
            const botLabel = config.botName || 'NANBOT';
            const publicMenuText =
              `🤖 *DAFTAR MENU & PERINTAH — ${botLabel}*\n` +
              `Halo *${senderName}*! Berikut semua fitur yang tersedia:\n\n` +
              `💬 *1. Tanya AI, Baca Foto & Rangkum Grup*\n` +
              `   • \`ai <pertanyaan>\` atau tag/reply pesan bot\n` +
              `   • Kirim/reply foto + \`ai jelaskan/baca foto ini\` (AI Vision 👁️)\n` +
              `   • \`.rangkum\` — Rangkum otomatis obrolan terbaru di grup\n\n` +
              `📥 *2. Musik & Downloader Media Sosial*\n` +
              `   • \`.play <judul lagu>\` atau \`ai putar lagu <judul>\` — Buka Web Music Player di dalam WA 🎵\n` +
              `   • \`.playmp3 <judul>\` / \`.playvn <judul>\` — Download lagu jadi MP3 / Voice Note\n` +
              `   • \`.tt <link TikTok>\` — Download video TikTok tanpa watermark\n` +
              `   • \`.ig <link IG/Reels>\` — Download video/Reels Instagram\n` +
              `   • \`.ytmp3 <link YouTube>\` — Download lagu/audio MP3 YouTube\n\n` +
              `🎨 *3. Buat & Edit Gambar AI + Stiker*\n` +
              `   • \`.gambar <deskripsi>\` atau \`ai buatkan gambar <deskripsi>\`\n` +
              `   • Kirim/reply foto + \`ai ubah bajunya jadi warna putih\` atau \`.edit <perintah>\`\n` +
              `   • \`.brat <kata-kata>\` / \`.bratgreen <kata-kata>\` — Stiker teks Brat\n` +
              `   • \`.qc <kata-kata>\` — Stiker bubble chat WA (bisa reply chat orang)\n\n` +
              `⏰ *4. Jadwal Pengingat Otomatis (WIB)*\n` +
              `   • \`ai ingetin besok jam 10 pergi beli makan\`\n` +
              `   • \`ai ingetin 15 menit lagi angkat jemuran\`\n` +
              `   • \`ai ingetin setiap hari jam 07.00 sarapan\`\n` +
              `   • \`ai list pengingat\` | \`ai hapus pengingat #ID\`\n\n` +
              `📌 *5. Simpan Catatan & File Permanen (Google Drive)*\n` +
              `   • Kirim/reply file (.pdf/.docx/.xlsx/foto) + \`ai tolong save judulnya ...\`\n` +
              `   • Minta kirim ulang: \`ai kirim <nama file/catatan>\`\n` +
              `   • \`ai list catatan\` | \`ai hapus catatan #ID\`\n\n` +
              `🌐 *6. Info Real-Time (Crypto, Emas, Cuaca, Berita, Kurs)*\n` +
              `   • \`.crypto <coin>\` — Cek harga BTC, ETH, SOL, DOGE, dll.\n` +
              `   • \`.emas\` — Cek harga emas 24K/22K/18K per gram hari ini\n` +
              `   • \`ai cuaca di Bandung hari ini?\` | \`ai berita terbaru\`\n\n` +
              `👑 *7. Menu Khusus Owner (Bos Nandar Only)*\n` +
              `   • \`.sticker\` — Foto jadi stiker / Video jadi stiker suara (maks 30 dtk)\n` +
              `   • \`.ptv\` — Video jadi Video Note bulat bersuara\n` +
              `   • \`.vn\` / \`.suara\` — Video jadi Voice Note\n` +
              `   • \`.uptime\` — Cek status, lama online & OS server\n` +
              `   • \`.speedtest\` — Cek kecepatan internet server (Ookla)\n\n` +
              `💡 _Ketik \`.menu\` kapan saja untuk menampilkan daftar ini lagi._`;

            await sock.sendMessage(remoteJid, { text: publicMenuText }, { quoted: msg });
            addActivityLog('reply', `📋 Menampilkan .menu untuk ${senderName} (${groupName})`, '');
            emitStatusUpdate();
            continue;
          }

          // ==========================================================
          // A1. PUBLIC .brat / .bratgreen STICKER COMMAND (OPEN FOR EVERYONE)
          // ==========================================================
          const bratCmd = parseBratCommand(text, question);
          if (bratCmd.isBrat) {
            const targetBratText = bratCmd.text || quotedText;
            if (!targetBratText) {
              await sock.sendMessage(
                remoteJid,
                {
                  text: `🟩 Halo ${senderName}! Ketik kata-katanya setelah \`.brat\` ya.\nContoh:\n• \`.brat lagi sibuk bos jangan ganggu\`\n• \`.bratgreen otw tapi boong\``
                },
                { quoted: msg }
              );
              continue;
            }
            try {
              const bratBuf = await createBratSticker({
                text: targetBratText,
                variant: bratCmd.variant,
                packName: `${config.botName || 'NANBOT'} Brat`,
                author: 'Bos Nandar'
              });
              await sock.sendMessage(
                remoteJid,
                { sticker: bratBuf },
                { quoted: msg }
              );
              addActivityLog(
                'reply',
                `🟩 Stiker Brat (${bratCmd.variant}) dibuat untuk ${senderName} (${groupName})`,
                targetBratText.slice(0, 80)
              );
              emitStatusUpdate();
              continue;
            } catch (bratErr) {
              await sock.sendMessage(
                remoteJid,
                { text: `⚠️ Maaf ${senderName}, gagal membuat stiker brat: ${bratErr.message}` },
                { quoted: msg }
              );
              continue;
            }
          }

          // ==========================================================
          // A1b. PUBLIC .qc (QUOTED CHAT STICKER) COMMAND
          // ==========================================================
          const qcCmd = parseQcCommand(text, question);
          if (qcCmd.isQc) {
            const targetText = qcCmd.text || quotedText;
            if (!targetText) {
              await sock.sendMessage(
                remoteJid,
                {
                  text: `💬 Halo ${senderName}! Ketik kata-katanya setelah \`.qc\` atau reply chat orang lalu ketik \`.qc\`.\nContoh: \`.qc ngopi dulu biar ga panik\``
                },
                { quoted: msg }
              );
              continue;
            }
            try {
              // If user replied to someone else without custom text (or with custom text), use quoted author's name & avatar
              const useQuotedAuthor = Boolean(contextInfo?.participant && quotedText);
              const targetJid = useQuotedAuthor ? contextInfo.participant : senderJid;
              const targetName = useQuotedAuthor ? quotedSender || senderName : senderName;

              let avatarUrl = null;
              if (targetJid) {
                try {
                  avatarUrl = await sock.profilePictureUrl(targetJid, 'image');
                } catch {
                  avatarUrl = null;
                }
              }

              const qcBuf = await createQcSticker({
                text: targetText,
                senderName: targetName,
                avatarUrl,
                packName: `${config.botName || 'NANBOT'} QC`,
                author: 'Bos Nandar'
              });

              await sock.sendMessage(remoteJid, { sticker: qcBuf }, { quoted: msg });
              addActivityLog(
                'reply',
                `💬 Stiker .qc dibuat untuk ${senderName} (${groupName})`,
                `${targetName}: "${targetText.slice(0, 70)}"`
              );
              emitStatusUpdate();
              continue;
            } catch (qcErr) {
              await sock.sendMessage(
                remoteJid,
                { text: `⚠️ Maaf ${senderName}, gagal membuat stiker .qc: ${qcErr.message}` },
                { quoted: msg }
              );
              continue;
            }
          }

          // ==========================================================
          // A1c. PUBLIC .rangkum (SUMMARIZE GROUP CHAT WITH AI)
          // ==========================================================
          const rangkumMatch =
            text.trim().match(/^[.!/](?:rangkum|summary)(?:\s+(\d+))?\b/i) ||
            question.trim().match(/^(?:[.!/])?(?:rangkum|summary)(?:\s+(\d+))?\b/i);
          if (rangkumMatch) {
            if (!isGroup) {
              await sock.sendMessage(
                remoteJid,
                { text: '📝 Perintah `.rangkum` hanya berlaku di dalam grup WhatsApp ya!' },
                { quoted: msg }
              );
              continue;
            }
            try {
              const requestedCount = Math.min(120, Math.max(15, Number(rangkumMatch[1]) || 60));
              const summaryPrompt = `Tolong buatkan rangkuman yang sangat rapi, jelas, dan poin-poin dari ${requestedCount} obrolan terbaru di grup "${groupName}". Kelompokkan topik-topik pentingnya, sebutkan siapa yang membahas apa jika relevan, dan tulis dalam Bahasa Indonesia yang santai namun informatif.`;

              const summaryReply = await generateGroupAIReply({
                groupId: remoteJid,
                groupName,
                senderName,
                question: summaryPrompt,
                onFallbackLog: (fallbackMsg) => {
                  addActivityLog('info', '🔄 Auto-Fallback Model AI', fallbackMsg);
                }
              });

              await sock.sendMessage(remoteJid, { text: summaryReply }, { quoted: msg });
              addActivityLog('reply', `📝 Rangkuman Grup (${groupName})`, `Diminta oleh ${senderName}`);
              emitStatusUpdate();
              continue;
            } catch (sumErr) {
              await sock.sendMessage(
                remoteJid,
                { text: `⚠️ Maaf ${senderName}, gagal merangkum obrolan grup: ${sumErr.message}` },
                { quoted: msg }
              );
              continue;
            }
          }

          // ==========================================================
          // A1c2. PUBLIC MUSIC SEARCH & PLAY (.play, .lagu, .playvn, ai putar lagu ...)
          // ==========================================================
          const playCmd = parsePlayMusicCommand(text, question, quotedText);
          if (playCmd.isPlay) {
            if (!playCmd.query) {
              await sock.sendMessage(
                remoteJid,
                {
                  text: `🎵 Halo ${senderName}! Ketik judul lagu atau nama penyanyinya ya.\nContoh:\n• \`.play dewa 19 kangen\`\n• \`.playvn komang raim laode\`\n• \`ai putar lagu komang\``
                },
                { quoted: msg }
              );
              continue;
            }

            try {
              if (playCmd.mode === 'web') {
                const track = await searchYouTubeTrackInfo(playCmd.query);
                const baseUrl = String(
                  config.playerBaseUrl || process.env.PLAYER_BASE_URL || 'https://play.nandar.my.id'
                ).replace(/\/+$/, '');
                const playerUrl = `${baseUrl}/v/${track.videoId}`;

                let headerImageMedia = null;
                try {
                  if (track.thumbnailUrl) {
                    const thumbRes = await fetch(track.thumbnailUrl, { signal: AbortSignal.timeout(8000) });
                    if (thumbRes.ok) {
                      const thumbBuf = Buffer.from(await thumbRes.arrayBuffer());
                      headerImageMedia = await prepareWAMessageMedia(
                        { image: thumbBuf },
                        { upload: sock.waUploadToServer }
                      );
                    }
                  }
                } catch {}

                const bodyText =
                  `🎵 *${track.title}*\n` +
                  `👤 ${track.channel}\n` +
                  `⏱️ Durasi: ${track.durationString}\n\n` +
                  `Klik tombol di bawah untuk langsung memutar di dalam WhatsApp tanpa download!\n` +
                  `🔗 ${playerUrl}`;

                try {
                  const interactiveMessage = proto.Message.InteractiveMessage.create({
                    header: proto.Message.InteractiveMessage.Header.create({
                      title: 'NOW PLAYING',
                      subtitle: track.channel,
                      hasMediaAttachment: Boolean(headerImageMedia?.imageMessage),
                      ...(headerImageMedia?.imageMessage
                        ? { imageMessage: headerImageMedia.imageMessage }
                        : {})
                    }),
                    body: proto.Message.InteractiveMessage.Body.create({
                      text: bodyText
                    }),
                    footer: proto.Message.InteractiveMessage.Footer.create({
                      text: 'PLAYING INSIDE WHATSAPP'
                    }),
                    nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
                      buttons: [
                        {
                          name: 'open_webview',
                          buttonParamsJson: JSON.stringify({
                            title: '▶️ Play Inside WhatsApp',
                            link: {
                              in_app_webview: true,
                              url: playerUrl,
                              merchant_url: playerUrl
                            }
                          })
                        }
                      ]
                    })
                  });

                  const waMsg = generateWAMessageFromContent(
                    remoteJid,
                    {
                      viewOnceMessage: {
                        message: {
                          messageContextInfo: {
                            deviceListMetadata: {},
                            deviceListMetadataVersion: 2
                          },
                          interactiveMessage
                        }
                      }
                    },
                    { quoted: msg, userJid: sock.user?.id }
                  );

                  await sock.relayMessage(remoteJid, waMsg.message, {
                    messageId: waMsg.key.id,
                    additionalNodes: [
                      {
                        tag: 'biz',
                        attrs: {},
                        content: [
                          {
                            tag: 'interactive',
                            attrs: { type: 'native_flow', v: '1' },
                            content: [
                              {
                                tag: 'native_flow',
                                attrs: { name: 'open_webview' }
                              }
                            ]
                          }
                        ]
                      }
                    ]
                  });
                } catch (interactiveErr) {
                  console.warn('[WABot] Fallback .play web link:', interactiveErr.message);
                  await sock.sendMessage(
                    remoteJid,
                    { text: bodyText },
                    { quoted: msg }
                  );
                }

                addActivityLog(
                  'reply',
                  `🎵 .play (WebView) dikirim ke ${senderName} (${groupName})`,
                  `${track.title} -> ${playerUrl}`
                );
                emitStatusUpdate();
                continue;
              }

              await sock.sendMessage(
                remoteJid,
                {
                  text: `🔍 Mencari & menyiapkan lagu *"${playCmd.query}"*... Tunggu sebentar ya ${senderName}! 🎵`
                },
                { quoted: msg }
              );

              const musicRes = await searchAndDownloadYouTubeMusic(playCmd.query, {
                mode: playCmd.mode
              });

              if (musicRes.mediaType === 'video') {
                const videoCaption =
                  `🎵 *${musicRes.title}*\n` +
                  `👤 ${musicRes.channel} • ⏱️ ${musicRes.durationString}\n` +
                  `🔗 ${musicRes.videoUrl}`;
                await sock.sendMessage(
                  remoteJid,
                  {
                    video: musicRes.buffer,
                    mimetype: 'video/mp4',
                    caption: videoCaption
                  },
                  { quoted: msg }
                );
              } else {
                const infoCaption =
                  `🎵 *${musicRes.title}*\n` +
                  `👤 Channel: ${musicRes.channel}\n` +
                  `⏱️ Durasi: ${musicRes.durationString}\n` +
                  `🔗 ${musicRes.videoUrl}\n\n` +
                  `_Tinggal klik ▶️ Play pada audio di bawah ini ya!_`;

                if (musicRes.thumbBuffer) {
                  await sock.sendMessage(
                    remoteJid,
                    {
                      image: musicRes.thumbBuffer,
                      caption: infoCaption
                    },
                    { quoted: msg }
                  );
                } else {
                  await sock.sendMessage(
                    remoteJid,
                    { text: infoCaption },
                    { quoted: msg }
                  );
                }

                await sock.sendMessage(
                  remoteJid,
                  {
                    audio: musicRes.buffer,
                    mimetype: musicRes.mimeType,
                    fileName: musicRes.fileName,
                    ptt: musicRes.ptt
                  },
                  { quoted: msg }
                );
              }

              addActivityLog(
                'reply',
                `🎵 .play (${playCmd.mode}) dikirim ke ${senderName} (${groupName})`,
                `${musicRes.title} (${musicRes.durationString})`
              );
              emitStatusUpdate();
              continue;
            } catch (playErr) {
              console.error('[WABot] Gagal .play:', playErr.message);
              await sock.sendMessage(
                remoteJid,
                { text: `⚠️ Maaf ${senderName}, gagal mencari/memutar lagu: ${playErr.message}` },
                { quoted: msg }
              );
              addActivityLog('error', 'Gagal Putar Lagu (.play)', playErr.message);
              continue;
            }
          }

          // ==========================================================
          // A1d. PUBLIC MEDIA DOWNLOADERS (.ytmp3, .tt, .ig)
          // ==========================================================
          const dlCmd = parseMediaDownloadCommand(text, question, quotedText);
          if (dlCmd.type !== 'none') {
            if (!dlCmd.url) {
              const usageMap = {
                ytmp3: '`.ytmp3 https://youtu.be/...`',
                tt: '`.tt https://vt.tiktok.com/...`',
                ig: '`.ig https://www.instagram.com/reel/...`'
              };
              await sock.sendMessage(
                remoteJid,
                {
                  text: `📥 Halo ${senderName}! Sertakan link-nya ya.\nContoh: ${usageMap[dlCmd.type]}`
                },
                { quoted: msg }
              );
              continue;
            }

            try {
              const labelMap = {
                ytmp3: '🎵 YouTube MP3',
                tt: '📱 Video TikTok (Tanpa Watermark)',
                ig: '📸 Video/Reels Instagram'
              };
              await sock.sendMessage(
                remoteJid,
                {
                  text: `⏳ Sedang mengunduh *${labelMap[dlCmd.type]}*... Mohon tunggu sebentar ya ${senderName}!`
                },
                { quoted: msg }
              );

              if (dlCmd.type === 'ytmp3') {
                const ytRes = await downloadYouTubeMp3(dlCmd.url);
                await sock.sendMessage(
                  remoteJid,
                  {
                    audio: ytRes.buffer,
                    mimetype: ytRes.mimeType,
                    fileName: ytRes.fileName,
                    ptt: false
                  },
                  { quoted: msg }
                );
                addActivityLog('reply', `🎵 .ytmp3 dikirim ke ${senderName} (${groupName})`, ytRes.title);
              } else if (dlCmd.type === 'tt') {
                const ttRes = await downloadTikTokVideo(dlCmd.url);
                const ttCaption =
                  `📱 *TikTok Tanpa Watermark*\n` +
                  (ttRes.author ? `👤 @${ttRes.author}\n` : '') +
                  (ttRes.title ? `📝 ${ttRes.title}` : '');
                await sock.sendMessage(
                  remoteJid,
                  {
                    video: ttRes.buffer,
                    mimetype: ttRes.mimeType,
                    caption: ttCaption
                  },
                  { quoted: msg }
                );
                addActivityLog('reply', `📱 .tt dikirim ke ${senderName} (${groupName})`, ttRes.title);
              } else if (dlCmd.type === 'ig') {
                const igRes = await downloadInstagramMedia(dlCmd.url);
                const igCaption = `📸 *Instagram Downloader*\n📝 ${igRes.title}`;
                if (igRes.mediaType === 'image') {
                  await sock.sendMessage(
                    remoteJid,
                    { image: igRes.buffer, mimetype: igRes.mimeType, caption: igCaption },
                    { quoted: msg }
                  );
                } else {
                  await sock.sendMessage(
                    remoteJid,
                    { video: igRes.buffer, mimetype: igRes.mimeType, caption: igCaption },
                    { quoted: msg }
                  );
                }
                addActivityLog('reply', `📸 .ig dikirim ke ${senderName} (${groupName})`, igRes.title);
              }
              emitStatusUpdate();
              continue;
            } catch (dlErr) {
              console.error(`[WABot] Gagal .${dlCmd.type}:`, dlErr.message);
              await sock.sendMessage(
                remoteJid,
                { text: `⚠️ Maaf ${senderName}, gagal mengunduh ${dlCmd.type.toUpperCase()}: ${dlErr.message}` },
                { quoted: msg }
              );
              addActivityLog('error', `Gagal Download .${dlCmd.type}`, dlErr.message);
              continue;
            }
          }

          // ==========================================================
          // A1e. PUBLIC .crypto <coin> & .emas COMMANDS
          // ==========================================================
          const cryptoMatch =
            text.trim().match(/^[.!/](?:crypto|koin|coin)\b(?:\s+([a-zA-Z0-9-]+))?/i) ||
            question.trim().match(/^(?:[.!/])?(?:crypto|koin|coin)\b(?:\s+([a-zA-Z0-9-]+))?/i);
          if (cryptoMatch) {
            const coinQuery = (cryptoMatch[1] || 'btc').trim();
            try {
              const report = await fetchCryptoPriceReport(coinQuery);
              await sock.sendMessage(remoteJid, { text: report }, { quoted: msg });
              addActivityLog('reply', `🪙 .crypto ${coinQuery} (${groupName})`, `Diminta oleh ${senderName}`);
              emitStatusUpdate();
            } catch (cErr) {
              await sock.sendMessage(
                remoteJid,
                { text: `⚠️ Maaf ${senderName}, gagal cek harga crypto: ${cErr.message}` },
                { quoted: msg }
              );
            }
            continue;
          }

          if (/^[.!/](?:emas|gold)\b/i.test(text.trim()) || /^(?:[.!/])?(?:emas|gold)\b$/i.test(question.trim())) {
            try {
              const report = await fetchGoldPriceReport();
              await sock.sendMessage(remoteJid, { text: report }, { quoted: msg });
              addActivityLog('reply', `🥇 .emas (${groupName})`, `Diminta oleh ${senderName}`);
              emitStatusUpdate();
            } catch (gErr) {
              await sock.sendMessage(
                remoteJid,
                { text: `⚠️ Maaf ${senderName}, gagal cek harga emas: ${gErr.message}` },
                { quoted: msg }
              );
            }
            continue;
          }

          // ==========================================================
          // A. OWNER-ONLY COMMANDS (.sticker, video -> stiker suara, .uptime, .menuowner)
          // ==========================================================
          const hasImageMedia =
            mediaInfo?.mediaType === 'image' || quotedMediaInfo?.mediaType === 'image';
          const hasVideoMedia =
            mediaInfo?.mediaType === 'video' || quotedMediaInfo?.mediaType === 'video';
          const ownerCmd = parseOwnerOnlyCommand(text, question, {
            hasImage: hasImageMedia,
            hasVideo: hasVideoMedia
          });

          if (ownerCmd.type !== 'none') {
            if (!isOwner) {
              await sock.sendMessage(
                remoteJid,
                { text: OWNER_ONLY_DENIAL_TEXT },
                { quoted: msg }
              );
              addActivityLog(
                'info',
                `🚫 Akses Ditolak (${ownerCmd.type}) — ${senderName}`,
                `Bukan pemilik bot (${groupName})`
              );
              emitStatusUpdate();
              continue;
            }

            if (ownerCmd.type === 'speedtest') {
              if (isSpeedtestRunning) {
                await sock.sendMessage(
                  remoteJid,
                  { text: '⏳ Speedtest Ookla sedang berjalan Bos Nandar, mohon tunggu sampai selesai dulu ya!' },
                  { quoted: msg }
                );
                continue;
              }
              isSpeedtestRunning = true;
              try {
                await sock.sendMessage(
                  remoteJid,
                  { text: '⚡ Sedang menjalankan *Speedtest Ookla* di server STB... Tunggu sekitar 15–30 detik ya Bos Nandar! ⏳' },
                  { quoted: msg }
                );
                const result = await runOoklaSpeedtest({
                  botName: config.botName || 'NANBOT'
                });
                if (result.imageBuffer) {
                  await sock.sendMessage(
                    remoteJid,
                    {
                      image: result.imageBuffer,
                      mimetype: 'image/png',
                      caption: result.reportText
                    },
                    { quoted: msg }
                  );
                } else {
                  await sock.sendMessage(
                    remoteJid,
                    { text: result.reportText },
                    { quoted: msg }
                  );
                }
                addActivityLog('reply', `⚡ Speedtest Ookla selesai (${groupName})`, result.summary);
                emitStatusUpdate();
              } catch (stErr) {
                await sock.sendMessage(
                  remoteJid,
                  { text: `⚠️ Maaf Bos Nandar, Speedtest Ookla gagal dijalankan: ${stErr.message}` },
                  { quoted: msg }
                );
                addActivityLog('error', 'Speedtest Ookla Gagal', stErr.message);
              } finally {
                isSpeedtestRunning = false;
              }
              continue;
            }

            if (ownerCmd.type === 'uptime') {
              const uptimeText = buildServerUptimeReport({
                botStartedAt,
                botName: config.botName || 'NANBOT',
                botInfo,
                groupsCount: getGroupsSummary().length,
                notesCount: getAllSavedNotes().length,
                remindersCount: getAllReminders(false).length
              });
              await sock.sendMessage(remoteJid, { text: uptimeText }, { quoted: msg });
              addActivityLog('reply', `🖥️ Status Server (.uptime) dikirim ke Bos Nandar`, groupName);
              emitStatusUpdate();
              continue;
            }

            if (ownerCmd.type === 'inspect_quoted') {
              const qm = contextInfo?.quotedMessage;
              if (!qm) {
                await sock.sendMessage(
                  remoteJid,
                  { text: 'Reply pesan/stiker yang mau dicek formatnya lalu ketik `.cek`' },
                  { quoted: msg }
                );
                continue;
              }
              const safeDump = JSON.stringify(
                qm,
                (k, v) =>
                  v && (v.type === 'Buffer' || v instanceof Uint8Array)
                    ? `<Buf ${v.length || v.data?.length || 0}B>`
                    : v,
                2
              );
              try {
                fs.writeFileSync('/tmp/quoted_inspect.json', safeDump);
              } catch {}
              await sock.sendMessage(
                remoteJid,
                { text: `🔍 *Format Pesan:*\n\`\`\`\n${safeDump.slice(0, 1500)}\n\`\`\`` },
                { quoted: msg }
              );
              continue;
            }

            if (ownerCmd.type === 'owner_menu') {
              const ownerMenuText =
                `👑 *MENU KHUSUS OWNER — BOS NANDAR*\n\n` +
                `1. 🖼️ *Foto jadi Stiker:*\n` +
                `   Kirim/reply foto dengan caption \`.sticker\`\n` +
                `2. 🎬 *Video jadi Stiker Suara (Kotak Auto-Play + Ikon 🔊):*\n` +
                `   Kirim/reply video dengan caption \`.sticker\` atau \`.stikersuara\`\n` +
                `3. ⚪ *Video jadi Video Note Bulat Bersuara:*\n` +
                `   Kirim/reply video dengan caption \`.ptv\`\n` +
                `4. 🔊 *Video jadi Voice Note (Audio saja):*\n` +
                `   Kirim/reply video dengan caption \`.vn\` atau \`.suara\`\n` +
                `5. 🖥️ *Cek Status & Uptime Server:*\n` +
                `   Ketik \`.uptime\`\n` +
                `6. ⚡ *Speedtest Internet Server (Ookla):*\n` +
                `   Ketik \`.speedtest\`\n\n` +
                `_Semua menu di atas terkunci khusus untuk nomor Owner (+${config.ownerNumber})._`;
              await sock.sendMessage(remoteJid, { text: ownerMenuText }, { quoted: msg });
              continue;
            }

            if (ownerCmd.type === 'video_sticker') {
              if (!hasVideoMedia) {
                await sock.sendMessage(
                  remoteJid,
                  {
                    text: '🎞️ Bos Nandar, kirim atau reply sebuah *video* dengan caption `.sticker` untuk menjadikannya stiker bergerak (Animated WebP)!'
                  },
                  { quoted: msg }
                );
                continue;
              }
              try {
                let vidBuf = null;
                if (mediaInfo?.mediaType === 'video') {
                  vidBuf = await downloadRawMediaBuffer(msg);
                } else if (quotedMediaInfo?.mediaType === 'video' && quotedUnwrapped) {
                  const fakeQuotedMsg = {
                    key: {
                      remoteJid,
                      id: contextInfo?.stanzaId || `quoted-${Date.now()}`,
                      participant: contextInfo?.participant
                    },
                    message: quotedUnwrapped
                  };
                  vidBuf = await downloadRawMediaBuffer(fakeQuotedMsg);
                }

                const { webpBuffer, audioBuffer } = await createSoundStickerAssetsFromVideo(vidBuf, {
                  packName: `${config.botName || 'NANBOT'} Sticker`,
                  author: 'Bos Nandar'
                });

                if (audioBuffer) {
                  const [stickerMedia, audioMedia] = await Promise.all([
                    prepareWAMessageMedia(
                      { sticker: webpBuffer },
                      { upload: sock.waUploadToServer }
                    ),
                    prepareWAMessageMedia(
                      {
                        audio: audioBuffer,
                        mimetype: 'audio/ogg; codecs=opus',
                        ptt: false
                      },
                      { upload: sock.waUploadToServer }
                    )
                  ]);

                  stickerMedia.stickerMessage.isAnimated = true;
                  const waMsg = generateWAMessageFromContent(
                    remoteJid,
                    { stickerMessage: stickerMedia.stickerMessage },
                    { quoted: msg, userJid: sock.user?.id }
                  );
                  waMsg.message.stickerMessage.audioMessage =
                    proto.Message.AudioMessage.fromObject(audioMedia.audioMessage);

                  await sock.relayMessage(remoteJid, waMsg.message, {
                    messageId: waMsg.key.id
                  });
                  addActivityLog(
                    'reply',
                    `🔊🎞️ Stiker Suara (WebP + Opus) dibuat untuk Bos Nandar`,
                    groupName
                  );
                } else {
                  await sock.sendMessage(
                    remoteJid,
                    { sticker: webpBuffer },
                    { quoted: msg }
                  );
                  addActivityLog(
                    'reply',
                    `🎞️ Stiker Video Animasi (WebP) dibuat untuk Bos Nandar`,
                    groupName
                  );
                }
                emitStatusUpdate();
                continue;
              } catch (vidErr) {
                await sock.sendMessage(
                  remoteJid,
                  { text: `⚠️ Maaf Bos Nandar, gagal membuat stiker animasi dari video: ${vidErr.message}` },
                  { quoted: msg }
                );
                continue;
              }
            }

            if (ownerCmd.type === 'video_note') {
              if (!hasVideoMedia) {
                await sock.sendMessage(
                  remoteJid,
                  {
                    text: '🎬 Bos Nandar, kirim atau reply sebuah *video* dengan caption `.stikersuara` atau `.ptv` untuk membuat stiker video bulat yang bisa di-play bersuara!'
                  },
                  { quoted: msg }
                );
                continue;
              }
              try {
                let vidBuf = null;
                if (mediaInfo?.mediaType === 'video') {
                  vidBuf = await downloadRawMediaBuffer(msg);
                } else if (quotedMediaInfo?.mediaType === 'video' && quotedUnwrapped) {
                  const fakeQuotedMsg = {
                    key: {
                      remoteJid,
                      id: contextInfo?.stanzaId || `quoted-${Date.now()}`,
                      participant: contextInfo?.participant
                    },
                    message: quotedUnwrapped
                  };
                  vidBuf = await downloadRawMediaBuffer(fakeQuotedMsg);
                }

                const ptvBuf = await createVideoNoteFromVideo(vidBuf);
                await sock.sendMessage(
                  remoteJid,
                  {
                    video: ptvBuf,
                    mimetype: 'video/mp4',
                    ptv: true
                  },
                  { quoted: msg }
                );
                addActivityLog(
                  'reply',
                  `🎬 Video Note Bersuara (PTV) dibuat untuk Bos Nandar`,
                  groupName
                );
                emitStatusUpdate();
                continue;
              } catch (ptvErr) {
                await sock.sendMessage(
                  remoteJid,
                  { text: `⚠️ Maaf Bos Nandar, gagal membuat stiker video bersuara (PTV): ${ptvErr.message}` },
                  { quoted: msg }
                );
                continue;
              }
            }

            if (ownerCmd.type === 'voice_sticker') {
              if (!hasVideoMedia) {
                await sock.sendMessage(
                  remoteJid,
                  {
                    text: '🎬 Bos Nandar, kirim atau reply sebuah *video* dengan caption `.sticker` / `.suara` / `.vn` untuk mengubahnya menjadi stiker suara!'
                  },
                  { quoted: msg }
                );
                continue;
              }
              try {
                let vidBuf = null;
                if (mediaInfo?.mediaType === 'video') {
                  vidBuf = await downloadRawMediaBuffer(msg);
                } else if (quotedMediaInfo?.mediaType === 'video' && quotedUnwrapped) {
                  const fakeQuotedMsg = {
                    key: {
                      remoteJid,
                      id: contextInfo?.stanzaId || `quoted-${Date.now()}`,
                      participant: contextInfo?.participant
                    },
                    message: quotedUnwrapped
                  };
                  vidBuf = await downloadRawMediaBuffer(fakeQuotedMsg);
                }

                const audioBuf = await extractVoiceStickerFromVideo(vidBuf);
                await sock.sendMessage(
                  remoteJid,
                  {
                    audio: audioBuf,
                    mimetype: 'audio/ogg; codecs=opus',
                    ptt: true
                  },
                  { quoted: msg }
                );
                addActivityLog(
                  'reply',
                  `🔊 Stiker Suara (VN) dari Video dibuat untuk Bos Nandar`,
                  groupName
                );
                emitStatusUpdate();
                continue;
              } catch (vidErr) {
                await sock.sendMessage(
                  remoteJid,
                  { text: `⚠️ Maaf Bos Nandar, gagal membuat stiker suara dari video: ${vidErr.message}` },
                  { quoted: msg }
                );
                continue;
              }
            }

            if (ownerCmd.type === 'photo_sticker') {
              if (!hasImageMedia && !ownerCmd.stickerText) {
                await sock.sendMessage(
                  remoteJid,
                  {
                    text: '🖼️ Bos Nandar, kirim atau reply sebuah *foto* dengan caption `.sticker` untuk menjadikannya stiker!'
                  },
                  { quoted: msg }
                );
                continue;
              }
              try {
                let imgBuf = null;
                if (mediaInfo?.mediaType === 'image') {
                  imgBuf = await downloadRawMediaBuffer(msg);
                } else if (quotedMediaInfo?.mediaType === 'image' && quotedUnwrapped) {
                  const fakeQuotedMsg = {
                    key: {
                      remoteJid,
                      id: contextInfo?.stanzaId || `quoted-${Date.now()}`,
                      participant: contextInfo?.participant
                    },
                    message: quotedUnwrapped
                  };
                  imgBuf = await downloadRawMediaBuffer(fakeQuotedMsg);
                }

                const stickerBuffer = await createWhatsAppSticker({
                  imageBuffer: imgBuf,
                  text: ownerCmd.stickerText,
                  packName: `${config.botName || 'NANBOT'} Sticker`,
                  author: 'Bos Nandar'
                });

                await sock.sendMessage(
                  remoteJid,
                  { sticker: stickerBuffer },
                  { quoted: msg }
                );

                addActivityLog(
                  'reply',
                  `✨ Stiker Dibuat untuk Bos Nandar (${groupName})`,
                  imgBuf
                    ? ownerCmd.stickerText
                      ? `Foto + Teks: "${ownerCmd.stickerText}"`
                      : 'Foto -> Stiker'
                    : `Stiker Kata-Kata: "${ownerCmd.stickerText}"`
                );
                emitStatusUpdate();
                continue;
              } catch (stickerErr) {
                await sock.sendMessage(
                  remoteJid,
                  { text: `⚠️ Maaf Bos Nandar, gagal membuat stiker: ${stickerErr.message}` },
                  { quoted: msg }
                );
                continue;
              }
            }
          }

          // ==========================================================
          // A2a. CHECK AI IMAGE EDITING COMMAND (SEND/REPLY PHOTO + EDIT INSTRUCTION)
          // ==========================================================
          const imgEditCmd = parseImageEditCommand(text, question, hasImageMedia);
          if (imgEditCmd.isImageEdit) {
            if (!hasImageMedia) {
              await sock.sendMessage(
                remoteJid,
                {
                  text: `🖌️ Halo ${senderName}! Kirim atau *reply* sebuah foto lalu tulis instruksi editnya ya.\nContoh:\n• Kirim/reply foto + \`ai ubah bajunya jadi warna putih\`\n• Kirim/reply foto + \`.edit ganti background jadi pantai\``
                },
                { quoted: msg }
              );
              continue;
            }
            if (!imgEditCmd.instruction) {
              await sock.sendMessage(
                remoteJid,
                {
                  text: `🖌️ Halo ${senderName}! Tulis instruksi edit fotonya ya.\nContoh: \`.edit ubah bajunya jadi warna putih\``
                },
                { quoted: msg }
              );
              continue;
            }
            try {
              await sock.sendMessage(
                remoteJid,
                {
                  text: `🖌️ Halo ${senderName}! Sedang mengedit foto sesuai perintah: _"${imgEditCmd.instruction}"_ ... Tunggu sebentar ya! ⏳`
                },
                { quoted: msg }
              );

              let srcImgBuf = null;
              let srcMime = 'image/jpeg';
              if (mediaInfo?.mediaType === 'image') {
                srcImgBuf = await downloadRawMediaBuffer(msg);
                srcMime = mediaInfo.mimeType || 'image/jpeg';
              } else if (quotedMediaInfo?.mediaType === 'image' && quotedUnwrapped) {
                const fakeQuotedEdit = {
                  key: {
                    remoteJid,
                    id: contextInfo?.stanzaId || `quoted-edit-${Date.now()}`,
                    participant: contextInfo?.participant
                  },
                  message: quotedUnwrapped
                };
                srcImgBuf = await downloadRawMediaBuffer(fakeQuotedEdit);
                srcMime = quotedMediaInfo.mimeType || 'image/jpeg';
              }

              const editRes = await editAIImage(srcImgBuf, srcMime, imgEditCmd.instruction);
              const editCaption =
                `🖌️ *Edit Foto AI Selesai!*\n` +
                `📝 Perintah: _${imgEditCmd.instruction}_\n` +
                `🤖 Oleh: ${config.botName || 'NANBOT'} (${editRes.provider} • ${editRes.model})`;

              await sock.sendMessage(
                remoteJid,
                {
                  image: editRes.buffer,
                  mimetype: editRes.mimeType || 'image/jpeg',
                  caption: editCaption
                },
                { quoted: msg }
              );

              addActivityLog(
                'reply',
                `🖌️ Edit Foto AI untuk ${senderName} (${groupName})`,
                `${imgEditCmd.instruction} [${editRes.model}]`
              );
              emitStatusUpdate();
              continue;
            } catch (editErr) {
              console.error('[WABot] Gagal edit foto AI:', editErr.message);
              await sock.sendMessage(
                remoteJid,
                { text: `⚠️ Maaf ${senderName}, gagal mengedit foto AI: ${editErr.message}` },
                { quoted: msg }
              );
              addActivityLog('error', 'Gagal Edit Foto AI', editErr.message);
              continue;
            }
          }

          // ==========================================================
          // A2. CHECK AI IMAGE GENERATION COMMAND (OPEN FOR ALL MEMBERS)
          // ==========================================================
          const imgGenCmd = parseImageGenCommand(text, question);
          if (imgGenCmd.isImageGen) {
            if (!imgGenCmd.prompt) {
              await sock.sendMessage(
                remoteJid,
                {
                  text: `🎨 Halo ${senderName}! Sertakan deskripsi gambar yang ingin dibuat ya.\nContoh:\n• \`.gambar kucing pakai kacamata di pantai\`\n• \`ai buatkan gambar motor sport merah gaya cyberpunk\``
                },
                { quoted: msg }
              );
              continue;
            }
            try {
              await sock.sendMessage(
                remoteJid,
                {
                  text: `🎨 Halo ${senderName}! Sedang membuatkan gambar AI: _"${imgGenCmd.prompt}"_ ... Tunggu sebentar ya! ⏳`
                },
                { quoted: msg }
              );

              const imgResult = await generateAIImage(imgGenCmd.prompt);
              const captionText =
                `🎨 *Gambar AI Selesai!*\n` +
                `📝 Prompt: _${imgGenCmd.prompt}_\n` +
                `🤖 Oleh: ${config.botName || 'NANBOT'} (${imgResult.provider})`;

              await sock.sendMessage(
                remoteJid,
                {
                  image: imgResult.buffer,
                  mimetype: imgResult.mimeType || 'image/png',
                  caption: captionText
                },
                { quoted: msg }
              );

              addActivityLog(
                'reply',
                `🎨 Gambar AI dibuat untuk ${senderName} (${groupName})`,
                `${imgGenCmd.prompt} [${imgResult.provider}: ${imgResult.model}]`
              );
              emitStatusUpdate();
              continue;
            } catch (imgErr) {
              console.error('[WABot] Gagal generate gambar AI:', imgErr.message);
              await sock.sendMessage(
                remoteJid,
                { text: `⚠️ Maaf ${senderName}, gagal membuat gambar AI saat ini: ${imgErr.message}` },
                { quoted: msg }
              );
              addActivityLog('error', 'Gagal Generate Gambar AI', imgErr.message);
              continue;
            }
          }

          // ==========================================================
          // B0. CHECK SCHEDULED REMINDER COMMANDS ("ingetin besok jam 10 ...", "list pengingat", "hapus pengingat")
          // ==========================================================
          const reminderCmd = parseReminderCommand(question, quotedText);
          if (reminderCmd.action === 'list') {
            const listReply = `Halo ${senderName}! Saya ${config.botName || 'Nanbot'} siap membantu.\n\n${formatRemindersListText(
              remoteJid
            )}`;
            await sock.sendMessage(remoteJid, { text: listReply }, { quoted: msg });
            addActivityLog('reply', `Menampilkan Daftar Pengingat (${groupName})`, `Diminta oleh ${senderName}`);
            emitStatusUpdate();
            continue;
          } else if (reminderCmd.action === 'delete') {
            const deletedRem = deleteReminderByQuery(remoteJid, reminderCmd.targetQuery, quotedText);
            const delReply = deletedRem
              ? `Siap ${senderName}! Pengingat *#${deletedRem.id} — ${deletedRem.message}* (${deletedRem.formattedSchedule}) sudah dibatalkan/dihapus. ✅`
              : `Maaf ${senderName}, saya tidak menemukan pengingat aktif yang cocok dengan perintah tersebut.\n\n${formatRemindersListText(
                  remoteJid
                )}`;
            await sock.sendMessage(remoteJid, { text: delReply }, { quoted: msg });
            if (deletedRem) {
              addActivityLog(
                'save',
                `🗑️ Pengingat #${deletedRem.id} Dihapus (${groupName})`,
                deletedRem.message
              );
              emitStatusUpdate();
            }
            continue;
          } else if (reminderCmd.action === 'create') {
            const createdRem = addReminder({
              chatId: remoteJid,
              chatName: isGroup ? groupName : senderName,
              message: reminderCmd.message,
              scheduledAt: reminderCmd.scheduledAt,
              repeat: reminderCmd.repeat,
              createdBy: senderName,
              creatorJid: senderJid
            });

            const repeatInfo =
              createdRem.repeat === 'daily'
                ? '\n🔁 Pengulangan: *Setiap Hari*'
                : createdRem.repeat === 'weekly'
                ? '\n🔁 Pengulangan: *Setiap Minggu*'
                : '';

            const confirmReply =
              `Halo ${senderName}! Saya ${config.botName || 'Nanbot'} siap membantu.\n\n` +
              `⏰ *Pengingat sudah dijadwalkan! (#${createdRem.id})*\n` +
              `📌 Pesan: *${createdRem.message}*\n` +
              `🕒 Waktu: *${createdRem.formattedSchedule}*${repeatInfo}\n\n` +
              `Nanti tepat waktunya akan langsung saya ingatkan di sini ya! ✅`;

            const sentRemConfirm = await sock.sendMessage(
              remoteJid,
              { text: confirmReply },
              { quoted: msg }
            );
            if (isGroup) {
              addGroupMessage({
                id: sentRemConfirm?.key?.id,
                groupId: remoteJid,
                groupName,
                senderJid: botInfo.jid || 'bot',
                senderName: `${config.botName || 'Bot AI'}`,
                text: confirmReply,
                quotedText: question,
                quotedSender: senderName,
                timestamp: Date.now(),
                isBot: true
              });
            }
            addActivityLog(
              'save',
              `⏰ Pengingat #${createdRem.id} Dijadwalkan (${groupName})`,
              `${createdRem.message} — ${createdRem.formattedSchedule}`
            );
            emitStatusUpdate();
            continue;
          }

          // ==========================================================
          // B. CHECK PERMANENT NOTE / FILE COMMANDS (LIST / SAVE / DELETE)
          // ==========================================================
          const hasAnyMedia = Boolean(mediaInfo || quotedMediaInfo);
          const noteCmd = parseNoteCommand(question, quotedText, hasAnyMedia);
          let noteActionInfo = '';

          if (noteCmd.action === 'list') {
            const listReply = `Halo ${senderName}! Saya ${config.botName || 'Nanbot'} siap membantu.\n\n${formatNotesListText(
              isGroup ? remoteJid : 'global'
            )}`;
            const sentListMsg = await sock.sendMessage(
              remoteJid,
              { text: listReply },
              { quoted: msg }
            );
            if (isGroup) {
              addGroupMessage({
                id: sentListMsg?.key?.id,
                groupId: remoteJid,
                groupName,
                senderJid: botInfo.jid || 'bot',
                senderName: `${config.botName || 'Bot AI'}`,
                text: listReply,
                quotedText: question,
                quotedSender: senderName,
                timestamp: Date.now(),
                isBot: true
              });
            }
            addActivityLog('reply', `Menampilkan List Catatan (${groupName})`, `Diminta oleh ${senderName}`);
            emitStatusUpdate();
            continue;
          } else if (noteCmd.action === 'save') {
            let savedFileInfo = null;
            if (mediaInfo) {
              savedFileInfo = await downloadAndSaveMedia(msg, mediaInfo, noteCmd.titleToSave);
            } else if (quotedMediaInfo && quotedUnwrapped) {
              const fakeQuotedMsg = {
                key: {
                  remoteJid,
                  id: contextInfo?.stanzaId || `quoted-${Date.now()}`,
                  participant: contextInfo?.participant
                },
                message: quotedUnwrapped
              };
              savedFileInfo = await downloadAndSaveMedia(
                fakeQuotedMsg,
                quotedMediaInfo,
                noteCmd.titleToSave
              );
            }

            const savedNote = addSavedNote({
              groupId: isGroup ? remoteJid : 'global',
              groupName: isGroup ? groupName : 'Chat Pribadi',
              title: noteCmd.titleToSave,
              content: noteCmd.contentToSave,
              savedBy: senderName,
              originalSender: quotedText ? quotedSender || senderName : senderName,
              fileInfo: savedFileInfo
            });

            noteActionInfo = `Catatan/file baru saja disimpan dengan nama "${savedNote.title}". Cukup konfirmasikan secara singkat, luwes, dan natural bahwa sudah disimpan dengan nama *${savedNote.title}* (contoh: "Siap ${senderName}, sudah saya simpan dengan nama *${savedNote.title}* ya! ✅"). Jangan gunakan kalimat kaku seperti "sudah berhasil dilakukan oleh sistem" atau "📌 Catatan:".`;

            addActivityLog(
              'save',
              `📌 Disimpan #${savedNote.id}: ${savedNote.title} (${groupName})`,
              `Oleh ${senderName}`
            );
            emitStatusUpdate();
          } else if (noteCmd.action === 'delete') {
            const deletedNote = await deleteSavedNoteByQuery(
              isGroup ? remoteJid : 'global',
              noteCmd.targetQuery,
              quotedText
            );
            if (deletedNote) {
              noteActionInfo = `Catatan/file dengan nama "${deletedNote.title}" (#${deletedNote.id}) sudah berhasil dihapus. Sampaikan secara singkat dan natural bahwa *${deletedNote.title}* sudah dihapus.`;
              addActivityLog(
                'info',
                `🗑️ Dihapus #${deletedNote.id}: ${deletedNote.title} (${groupName})`,
                `Dihapus oleh ${senderName}`
              );
              emitStatusUpdate();
            } else {
              noteActionInfo = `GAGAL MENGHAPUS: Tidak ditemukan catatan/file yang cocok dengan perintah "${noteCmd.targetQuery}". Sebutkan daftar catatan yang ada saat ini agar pengguna bisa memilih nama atau #ID yang ingin dihapus.`;
            }
          }

          // ==========================================================
          // C. CHECK IF USER IS ASKING ABOUT / REQUESTING A SAVED FILE/PHOTO
          // ==========================================================
          let targetFileNote =
            noteCmd.action === 'none'
              ? findSavedFileNoteToSend(isGroup ? remoteJid : 'global', question, quotedText)
              : null;

          // ==========================================================
          // D. GENERATE AI REPLY (WITH VISION IMAGE READING, WEATHER, WEB INFO, SAVED NOTES & CHAT HISTORY)
          // ==========================================================
          let visionImageBuffer = null;
          let visionImageMimeType = 'image/jpeg';
          if (noteCmd.action === 'none') {
            try {
              if (mediaInfo?.mediaType === 'image' && (!mediaInfo.fileLength || mediaInfo.fileLength <= 10 * 1024 * 1024)) {
                visionImageBuffer = await downloadRawMediaBuffer(msg);
                visionImageMimeType = mediaInfo.mimeType || 'image/jpeg';
              } else if (
                quotedMediaInfo?.mediaType === 'image' &&
                quotedUnwrapped &&
                (!quotedMediaInfo.fileLength || quotedMediaInfo.fileLength <= 10 * 1024 * 1024)
              ) {
                const fakeQuotedImg = {
                  key: {
                    remoteJid,
                    id: contextInfo?.stanzaId || `quoted-img-${Date.now()}`,
                    participant: contextInfo?.participant
                  },
                  message: quotedUnwrapped
                };
                visionImageBuffer = await downloadRawMediaBuffer(fakeQuotedImg);
                visionImageMimeType = quotedMediaInfo.mimeType || 'image/jpeg';
              }
            } catch (visErr) {
              console.error('[WABot] Gagal mengunduh gambar untuk AI Vision:', visErr.message);
            }
          }

          const aiReply = await generateGroupAIReply({
            groupId: isGroup ? remoteJid : null,
            groupName,
            senderName,
            question,
            quotedText,
            quotedSender,
            noteActionInfo,
            sendingFileNote: targetFileNote,
            imageBuffer: visionImageBuffer,
            imageMimeType: visionImageMimeType,
            onFallbackLog: (fallbackMsg) => {
              addActivityLog('info', '🔄 Auto-Fallback Model AI', fallbackMsg);
            }
          });

          // If AI's reply itself mentions a saved file note, also attach that file!
          if (!targetFileNote && noteCmd.action === 'none') {
            targetFileNote = findSavedFileNoteToSend(
              isGroup ? remoteJid : 'global',
              question,
              quotedText,
              aiReply
            );
          }

          let sentMsg = null;

          // If a matching saved file/photo note was found, send the actual file/photo directly!
          if (targetFileNote && targetFileNote.fileInfo) {
            try {
              let fileBuffer = null;
              if (targetFileNote.fileInfo.driveFileId) {
                fileBuffer = await downloadBufferFromGoogleDrive(targetFileNote.fileInfo.driveFileId);
              } else if (targetFileNote.fileInfo.savedFileName) {
                const localPath = path.join(SAVED_DOCS_DIR, targetFileNote.fileInfo.savedFileName);
                if (fs.existsSync(localPath)) {
                  fileBuffer = fs.readFileSync(localPath);
                }
              }

              if (fileBuffer) {
                const isImg =
                  targetFileNote.fileInfo.mediaType === 'image' ||
                  (targetFileNote.fileInfo.mimeType || '').startsWith('image/');

                if (isImg) {
                  sentMsg = await sock.sendMessage(
                    remoteJid,
                    {
                      image: fileBuffer,
                      caption: aiReply
                    },
                    { quoted: msg }
                  );
                } else {
                  const extMatch = String(targetFileNote.fileInfo.originalName || '').match(
                    /(\.[a-zA-Z0-9]{2,5})$/
                  );
                  const ext = extMatch ? extMatch[1] : '';
                  const niceFileName =
                    targetFileNote.title && !targetFileNote.title.endsWith(ext)
                      ? `${targetFileNote.title}${ext}`
                      : targetFileNote.fileInfo.originalName || 'dokumen';

                  sentMsg = await sock.sendMessage(
                    remoteJid,
                    {
                      document: fileBuffer,
                      mimetype: targetFileNote.fileInfo.mimeType || 'application/octet-stream',
                      fileName: niceFileName,
                      caption: aiReply
                    },
                    { quoted: msg }
                  );
                }

                addActivityLog(
                  'reply',
                  `📤 Mengirim File "${targetFileNote.title}" (${groupName})`,
                  targetFileNote.fileInfo.originalName
                );
              }
            } catch (sendFileErr) {
              console.error('[WABot] Gagal mengirim ulang file tersimpan:', sendFileErr.message);
            }
          }

          if (!sentMsg) {
            sentMsg = await sock.sendMessage(
              remoteJid,
              { text: aiReply },
              { quoted: msg }
            );
          }

          // Store the bot's reply in the temporary group chat history too
          if (isGroup) {
            addGroupMessage({
              id: sentMsg?.key?.id,
              groupId: remoteJid,
              groupName,
              senderJid: botInfo.jid || 'bot',
              senderName: `${config.botName || 'Bot AI'}`,
              text: aiReply,
              quotedText: question,
              quotedSender: senderName,
              timestamp: Date.now(),
              isBot: true
            });
          }

          addActivityLog(
            'reply',
            `Bot Menjawab ke ${senderName} (${groupName})`,
            aiReply.slice(0, 180) + (aiReply.length > 180 ? '...' : '')
          );
          emitStatusUpdate();
        } catch (err) {
          console.error('[WABot] Error memproses pesan:', err);
          addActivityLog('error', 'Gagal Memproses Pesan AI', err.message || String(err));
        }
      }
    });
  } catch (err) {
    console.error('[WABot] Gagal menjalankan WhatsApp Bot:', err);
    addActivityLog('error', 'Error Inisialisasi Bot', err.message);
  } finally {
    isStarting = false;
  }
}

export async function requestPairingCodeForNumber(phoneInput) {
  if (!sock) {
    throw new Error('Socket WhatsApp belum siap. Tunggu beberapa detik lalu coba lagi.');
  }
  if (connectionStatus === 'connected') {
    throw new Error('WhatsApp sudah terhubung.');
  }
  let cleaned = String(phoneInput || '').replace(/[^0-9]/g, '');
  if (cleaned.startsWith('08')) {
    cleaned = '62' + cleaned.slice(1);
  }
  if (cleaned.length < 9) {
    throw new Error('Nomor WhatsApp tidak valid. Gunakan format 628xxxxxxxxxx.');
  }
  const code = await sock.requestPairingCode(cleaned);
  addActivityLog('info', 'Pairing Code Dibuat', `Nomor: +${cleaned} | Kode: ${code}`);
  return code;
}

export async function logoutWhatsAppBot(autoRestart = true) {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  try {
    if (sock) {
      await sock.logout().catch(() => {});
      sock.end(undefined);
      sock = null;
    }
  } catch {
    // Ignore logout errors
  }

  try {
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
  } catch (err) {
    console.error('[WABot] Gagal menghapus folder auth_info:', err.message);
  }

  connectionStatus = 'disconnected';
  qrDataUrl = null;
  qrRaw = null;
  botInfo = { phoneNumber: null, jid: null, lid: null, name: null };
  emitStatusUpdate();

  if (autoRestart) {
    setTimeout(() => {
      startWhatsAppBot();
    }, 1500);
  }
}
