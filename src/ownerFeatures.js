import os from 'os';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFile, execSync } from 'child_process';
import { promisify } from 'util';
import { formatWibDateTime } from './reminderStore.js';
import { addStickerExif } from './stickerService.js';

const execFileAsync = promisify(execFile);

export const OWNER_ONLY_DENIAL_TEXT =
  'maaf menu tersebut hanya khusus untuk pemilik bot ini ( Bos Nandar )';

/**
 * Formats milliseconds into human-readable Indonesian duration (e.g. "2 hari, 5 jam, 12 menit, 30 detik")
 */
export function formatDurationId(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  const parts = [];
  if (days > 0) parts.push(`${days} hari`);
  if (hours > 0) parts.push(`${hours} jam`);
  if (minutes > 0) parts.push(`${minutes} menit`);
  parts.push(`${seconds} detik`);
  return parts.join(', ');
}

function getOsPrettyName() {
  try {
    if (process.platform === 'linux' && fs.existsSync('/etc/os-release')) {
      const content = fs.readFileSync('/etc/os-release', 'utf-8');
      const m = content.match(/^PRETTY_NAME=(?:"([^"]+)"|(.+))$/m);
      if (m) return (m[1] || m[2] || '').trim();
    }
  } catch {
    // Fallback below
  }
  return `${os.type()} ${os.release()}`;
}

function getDiskSummary() {
  if (process.platform !== 'linux') return '';
  try {
    const out = execSync('df -h / /mnt/sdcard 2>/dev/null || df -h /', {
      encoding: 'utf-8',
      timeout: 3000
    });
    const lines = out
      .trim()
      .split('\n')
      .slice(1)
      .filter(Boolean);
    const seen = new Set();
    const formatted = [];
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 6) {
        const mount = cols[cols.length - 1];
        if (seen.has(mount)) continue;
        seen.add(mount);
        formatted.push(`   • \`${mount}\`: ${cols[2]} / ${cols[1]} (${cols[4]})`);
      }
    }
    return formatted.length > 0 ? `\n💾 *Penyimpanan:*\n${formatted.join('\n')}` : '';
  } catch {
    return '';
  }
}

/**
 * Runs Official Ookla Speedtest CLI (`speedtest --accept-license --accept-gdpr --format=json`)
 * and returns formatted WhatsApp report text + optional official Ookla result PNG buffer.
 */
export async function runOoklaSpeedtest({ botName = 'NANBOT' } = {}) {
  const { stdout } = await execFileAsync(
    'speedtest',
    ['--accept-license', '--accept-gdpr', '--format=json'],
    { timeout: 90000, maxBuffer: 2 * 1024 * 1024 }
  );

  // Ookla CLI sometimes prints license notice lines before JSON; extract the JSON object
  const jsonStart = stdout.indexOf('{');
  const jsonEnd = stdout.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd === -1) {
    throw new Error('Output JSON dari Ookla Speedtest tidak valid.');
  }

  const data = JSON.parse(stdout.slice(jsonStart, jsonEnd + 1));

  // Bandwidth in Ookla JSON is bytes/sec -> convert to Mbps (* 8 / 1e6)
  const dlMbps = ((Number(data?.download?.bandwidth || 0) * 8) / 1e6).toFixed(2);
  const ulMbps = ((Number(data?.upload?.bandwidth || 0) * 8) / 1e6).toFixed(2);
  const pingMs = Number(data?.ping?.latency || 0).toFixed(2);
  const jitterMs = Number(data?.ping?.jitter || 0).toFixed(2);
  const packetLoss =
    data?.packetLoss !== undefined && data?.packetLoss !== null
      ? `${Number(data.packetLoss).toFixed(1)}%`
      : '0%';
  const isp = data?.isp || '-';
  const serverName = data?.server?.name || '-';
  const serverLocation = data?.server?.location || '-';
  const serverCountry = data?.server?.country || '';
  const resultUrl = data?.result?.url || '';
  const extIp = data?.interface?.externalIp || '-';

  const reportText =
    `⚡ *HASIL SPEEDTEST OOKLA — ${botName}*\n` +
    `_(Khusus Pemilik Bot: Bos Nandar)_\n\n` +
    `📥 *Download:* *${dlMbps} Mbps*\n` +
    `📤 *Upload:* *${ulMbps} Mbps*\n` +
    `📶 *Ping:* ${pingMs} ms _(Jitter: ${jitterMs} ms)_\n` +
    `📉 *Packet Loss:* ${packetLoss}\n\n` +
    `🌐 *ISP:* ${isp}\n` +
    `📍 *Server:* ${serverName} (${serverLocation}${serverCountry ? ', ' + serverCountry : ''})\n` +
    `🖥️ *IP Publik:* ${extIp}\n` +
    `🕒 *Waktu:* ${formatWibDateTime(Date.now())}` +
    (resultUrl ? `\n🔗 *Link Hasil:* ${resultUrl}` : '');

  // Try fetching the official Ookla PNG result card (`${resultUrl}.png`)
  let imageBuffer = null;
  if (resultUrl) {
    try {
      const imgRes = await fetch(`${resultUrl}.png`, {
        redirect: 'follow',
        signal: AbortSignal.timeout(15000)
      });
      const ct = imgRes.headers.get('content-type') || '';
      if (imgRes.ok && ct.startsWith('image/')) {
        const buf = Buffer.from(await imgRes.arrayBuffer());
        if (buf.length > 2048) imageBuffer = buf;
      }
    } catch {
      imageBuffer = null;
    }
  }

  return {
    reportText,
    imageBuffer,
    summary: `DL ${dlMbps} Mbps | UL ${ulMbps} Mbps | Ping ${pingMs} ms (${serverName})`
  };
}

/**
 * Builds the detailed server & bot status report for the owner's `.uptime` command
 */
export function buildServerUptimeReport({
  botStartedAt,
  botName = 'NANBOT',
  botInfo = {},
  groupsCount = 0,
  notesCount = 0,
  remindersCount = 0
}) {
  const now = Date.now();
  const botUptimeMs = Math.max(0, now - (botStartedAt || now));
  const osUptimeMs = Math.max(0, os.uptime() * 1000);
  const serverBootAt = now - osUptimeMs;

  const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeMemMb = Math.round(os.freemem() / (1024 * 1024));
  const usedMemMb = totalMemMb - freeMemMb;
  const memPct = totalMemMb > 0 ? Math.round((usedMemMb / totalMemMb) * 100) : 0;

  const cpus = os.cpus() || [];
  const loadAvg = os.loadavg ? os.loadavg().map((n) => n.toFixed(2)).join(', ') : '-';
  const osPretty = getOsPrettyName();
  const diskInfo = getDiskSummary();

  return (
    `🖥️ *STATUS SERVER & BOT — ${botName}*\n` +
    `_(Khusus Pemilik Bot: Bos Nandar)_\n\n` +
    `🟢 *Status Server:* ONLINE & AKTIF\n` +
    `🤖 *Nomor Bot:* +${botInfo?.phoneNumber || '-'}\n\n` +
    `⏱️ *Waktu Online Bot:*\n` +
    `   • Mulai Online: ${formatWibDateTime(botStartedAt || now)}\n` +
    `   • Lama Online: *${formatDurationId(botUptimeMs)}*\n\n` +
    `⚡ *Waktu Online Server (STB/OS):*\n` +
    `   • Server Hidup Sejak: ${formatWibDateTime(serverBootAt)}\n` +
    `   • Lama Server Hidup: *${formatDurationId(osUptimeMs)}*\n\n` +
    `🐧 *Sistem Operasi (OS):*\n` +
    `   • OS: *${osPretty}*\n` +
    `   • Kernel: ${os.type()} ${os.release()} (${os.arch()})\n` +
    `   • Hostname: ${os.hostname()}\n` +
    `   • Node.js: ${process.version}\n\n` +
    `📊 *Resource Server:*\n` +
    `   • CPU: ${cpus.length} Core (Load: ${loadAvg})\n` +
    `   • RAM: ${usedMemMb} MB / ${totalMemMb} MB (${memPct}%)${diskInfo}\n\n` +
    `📦 *Data Bot:* ${groupsCount} Grup • ${notesCount} Catatan • ${remindersCount} Pengingat Aktif`
  );
}

let soundStickerProtoPatched = false;

/**
 * Runtime protobuf patch for Baileys so StickerMessage encodes field 26 (audioMessage)
 * required by WhatsApp Native Sound Stickers (stiker bersuara dengan ikon speaker).
 */
export function patchSoundStickerProtobuf(proto) {
  if (soundStickerProtoPatched || !proto?.Message?.StickerMessage?.encode) return;
  soundStickerProtoPatched = true;

  const origEncodeSticker = proto.Message.StickerMessage.encode;
  proto.Message.StickerMessage.encode = function patchedEncodeSticker(message, writer) {
    const w = origEncodeSticker.call(this, message, writer);
    if (message && message.audioMessage && proto.Message.AudioMessage) {
      // Field 26, wire type 2 (length-delimited): (26 << 3) | 2 = 210
      proto.Message.AudioMessage.encode(
        message.audioMessage,
        w.uint32(210).fork()
      ).ldelim();
    }
    return w;
  };
}

/**
 * Converts a video buffer into Native WhatsApp Sound Sticker assets:
 * 1) Animated WebP (512x512, max 6s) with EXIF containing `sound-sha256`
 * 2) Ogg Opus audio buffer (48kHz mono, max 6s) if the video contains audio
 */
export async function createSoundStickerAssetsFromVideo(
  videoBuffer,
  { packName = 'NANBOT Sticker', author = 'Bos Nandar' } = {}
) {
  if (!videoBuffer || !Buffer.isBuffer(videoBuffer) || videoBuffer.length === 0) {
    throw new Error('Video tidak ditemukan atau gagal diunduh.');
  }

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const tmpIn = path.join(os.tmpdir(), `wabot-snd-in-${stamp}.mp4`);
  const tmpWebp = path.join(os.tmpdir(), `wabot-snd-out-${stamp}.webp`);
  const tmpOgg = path.join(os.tmpdir(), `wabot-snd-out-${stamp}.ogg`);

  try {
    fs.writeFileSync(tmpIn, videoBuffer);

    // 1. Extract Ogg Opus audio track (up to 30s for WhatsApp animated sound sticker)
    let audioBuffer = null;
    try {
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-i',
          tmpIn,
          '-t',
          '30',
          '-vn',
          '-c:a',
          'libopus',
          '-b:a',
          '32k',
          '-vbr',
          'on',
          '-compression_level',
          '10',
          '-ar',
          '48000',
          '-ac',
          '1',
          tmpOgg
        ],
        { timeout: 60000 }
      );
      if (fs.existsSync(tmpOgg)) {
        const buf = fs.readFileSync(tmpOgg);
        if (buf.length > 0) audioBuffer = buf;
      }
    } catch {
      // Video might have no audio track; continue as silent animated sticker
      audioBuffer = null;
    }

    // 2. Encode animated WebP (up to 30s, adaptive quality/fps/scale to keep <= 920 KB without cutting duration)
    const runWebp = async (fps, quality, scaleSize, duration = 30) => {
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-i',
          tmpIn,
          '-t',
          String(duration),
          '-vf',
          `fps=${fps},scale=${scaleSize}:${scaleSize}:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,setsar=1`,
          '-vcodec',
          'libwebp',
          '-lossless',
          '0',
          '-compression_level',
          '6',
          '-q:v',
          String(quality),
          '-loop',
          '0',
          '-preset',
          'default',
          '-an',
          '-vsync',
          '0',
          tmpWebp
        ],
        { timeout: 120000 }
      );
      return fs.existsSync(tmpWebp) ? fs.readFileSync(tmpWebp) : null;
    };

    const maxBytes = 920 * 1024;
    let webpBuf = await runWebp(12, 45, 512, 30);
    if (webpBuf && webpBuf.length > maxBytes) {
      webpBuf = await runWebp(8, 30, 384, 30);
    }
    if (webpBuf && webpBuf.length > maxBytes) {
      webpBuf = await runWebp(6, 20, 320, 30);
    }
    if (webpBuf && webpBuf.length > maxBytes) {
      webpBuf = await runWebp(4, 15, 256, 30);
    }
    if (!webpBuf || webpBuf.length === 0) {
      throw new Error('Gagal membuat stiker animasi WebP dari video.');
    }

    const extraExif = {};
    if (audioBuffer) {
      extraExif['sound-sha256'] = crypto
        .createHash('sha256')
        .update(audioBuffer)
        .digest('base64');
    }

    const finalWebp = addStickerExif(webpBuf, packName, author, extraExif);
    return {
      webpBuffer: finalWebp,
      audioBuffer
    };
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error('ffmpeg belum terpasang di server.');
    }
    throw new Error(err.message || 'Gagal membuat stiker suara dari video.');
  } finally {
    for (const f of [tmpIn, tmpWebp, tmpOgg]) {
      try {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      } catch {}
    }
  }
}

/**
 * Converts a video buffer into an animated WhatsApp WebP sticker (512x512, max 6s, <= 500 KB)
 * Note: WhatsApp WebP sticker format does not support audio tracks.
 */
export async function createAnimatedStickerFromVideo(
  videoBuffer,
  { packName = 'NANBOT Sticker', author = 'Bos Nandar' } = {}
) {
  if (!videoBuffer || !Buffer.isBuffer(videoBuffer) || videoBuffer.length === 0) {
    throw new Error('Video tidak ditemukan atau gagal diunduh.');
  }

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const tmpIn = path.join(os.tmpdir(), `wabot-anim-in-${stamp}.mp4`);
  const tmpOut = path.join(os.tmpdir(), `wabot-anim-out-${stamp}.webp`);

  try {
    fs.writeFileSync(tmpIn, videoBuffer);

    const runConvert = async (fps, quality, duration) => {
      await execFileAsync(
        'ffmpeg',
        [
          '-y',
          '-i',
          tmpIn,
          '-t',
          String(duration),
          '-vf',
          `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,setsar=1`,
          '-vcodec',
          'libwebp',
          '-lossless',
          '0',
          '-compression_level',
          '6',
          '-q:v',
          String(quality),
          '-loop',
          '0',
          '-preset',
          'default',
          '-an',
          '-vsync',
          '0',
          tmpOut
        ],
        { timeout: 60000 }
      );
      return fs.existsSync(tmpOut) ? fs.readFileSync(tmpOut) : null;
    };

    // First attempt: 15fps, quality 50, max 6s
    let webpBuf = await runConvert(15, 50, 6);
    // WhatsApp animated sticker limit is ~500 KB; compress harder if needed
    if (webpBuf && webpBuf.length > 480 * 1024) {
      webpBuf = await runConvert(10, 30, 5);
    }
    if (!webpBuf || webpBuf.length === 0) {
      throw new Error('Gagal membuat stiker animasi WebP dari video.');
    }

    return addStickerExif(webpBuf, packName, author);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error('ffmpeg belum terpasang di server.');
    }
    throw new Error(err.message || 'Gagal mengonversi video menjadi stiker bergerak.');
  } finally {
    try {
      if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
    } catch {}
    try {
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    } catch {}
  }
}

/**
 * Converts a video buffer into a WhatsApp Video Note (PTV circular video WITH sound, 1:1 480x480)
 */
export async function createVideoNoteFromVideo(videoBuffer) {
  if (!videoBuffer || !Buffer.isBuffer(videoBuffer) || videoBuffer.length === 0) {
    throw new Error('Video tidak ditemukan atau gagal diunduh.');
  }

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const tmpIn = path.join(os.tmpdir(), `wabot-ptv-in-${stamp}.mp4`);
  const tmpOut = path.join(os.tmpdir(), `wabot-ptv-out-${stamp}.mp4`);

  try {
    fs.writeFileSync(tmpIn, videoBuffer);

    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        tmpIn,
        '-t',
        '60',
        '-vf',
        'crop=min(iw\\,ih):min(iw\\,ih),scale=480:480',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '28',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '96k',
        '-movflags',
        '+faststart',
        tmpOut
      ],
      { timeout: 90000 }
    );

    if (!fs.existsSync(tmpOut)) {
      throw new Error('Gagal membuat video note bersuara.');
    }
    return fs.readFileSync(tmpOut);
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error('ffmpeg belum terpasang di server.');
    }
    throw new Error(err.message || 'Gagal mengonversi video menjadi video note bersuara.');
  } finally {
    try {
      if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
    } catch {}
    try {
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    } catch {}
  }
}

/**
 * Extracts audio from a video buffer and encodes it as WhatsApp Voice Note / Stiker Suara (OGG Opus)
 */
export async function extractVoiceStickerFromVideo(videoBuffer) {
  if (!videoBuffer || !Buffer.isBuffer(videoBuffer) || videoBuffer.length === 0) {
    throw new Error('Video tidak ditemukan atau gagal diunduh.');
  }

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const tmpIn = path.join(os.tmpdir(), `wabot-vid-${stamp}.mp4`);
  const tmpOut = path.join(os.tmpdir(), `wabot-vn-${stamp}.ogg`);

  try {
    fs.writeFileSync(tmpIn, videoBuffer);

    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        tmpIn,
        '-vn',
        '-c:a',
        'libopus',
        '-b:a',
        '64k',
        '-vbr',
        'on',
        '-compression_level',
        '10',
        '-ar',
        '48000',
        '-ac',
        '1',
        '-t',
        '60',
        tmpOut
      ],
      { timeout: 45000 }
    );

    if (!fs.existsSync(tmpOut)) {
      throw new Error('Gagal menghasilkan audio stiker suara dari video.');
    }

    const audioBuffer = fs.readFileSync(tmpOut);
    if (!audioBuffer || audioBuffer.length === 0) {
      throw new Error('Video tidak memiliki trek suara (audio kosong).');
    }

    return audioBuffer;
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error('ffmpeg belum terpasang di server. Mohon install ffmpeg terlebih dahulu.');
    }
    throw new Error(
      err?.stderr?.includes('does not contain any stream')
        ? 'Video tersebut tidak memiliki suara/audio.'
        : err.message || 'Gagal mengonversi video menjadi stiker suara.'
    );
  } finally {
    try {
      if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
    } catch {
      // Ignore cleanup error
    }
    try {
      if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    } catch {
      // Ignore cleanup error
    }
  }
}

/**
 * Detects whether a message is insulting the owner (Bos Nandar)
 */
export function detectOwnerInsult(text = '') {
  const lower = String(text || '').toLowerCase();
  if (!lower.trim()) return false;

  const mentionsOwner = /\b(nandar|bos\s*nandar|owner|pemilik\s*bot|pencipta\s*bot)\b/i.test(lower);
  if (!mentionsOwner) return false;

  const insultRegex =
    /\b(kontol|kntl|memek|mmk|anjing|anjg|anjir|bangsat|bgst|babi|tolol|tll|goblok|goblog|gblk|bodoh|bego|idiot|dungu|bloon|bajingan|asu|kampret|brengsek|sampah|tai|taik|jelek|cupu|homo|gay|bencong|banci|pelit|pedit|bacot|cacat|gila|sinting|pecundang|monyet|setan|iblis|laknat|miskin|kere|noob|lemah|puki|jancok|ngentot|ngewe|lonte|bangke|bodat|tai\s*kucing|otak\s*udang)\b/i;

  return insultRegex.test(lower);
}

export function buildOwnerDefenseReply(senderName = 'Teman') {
  return (
    `⚠️ *STOP ${senderName}!*\n\n` +
    `Dilarang keras menghina atau berkata kasar kepada *Bos Nandar*!\n` +
    `Beliau adalah pemilik sekaligus pembuat bot ini yang sudah susah payah membangun sistem ini. Mohon jaga sopan santun ya! 🫡🛡️`
  );
}

/**
 * Parses owner-only commands:
 * - `.uptime` (server status & uptime)
 * - `.menuowner` (owner command guide)
 * - `.sticker` / `.stiker` with photo (photo -> WebP sticker) or text
 * - `.sticker` / `.stikersuara` / `.stickersuara` / `.suara` / `.vn` / `.audio` with video (video -> voice note / stiker suara)
 */
export function parseOwnerOnlyCommand(rawText = '', cleanedQuestion = '', { hasImage = false, hasVideo = false } = {}) {
  const raw = String(rawText || '').trim();
  const q = String(cleanedQuestion || raw).trim();

  // 1. `.uptime`
  if (/^[.!/]?uptime\b/i.test(raw) || /^[.!/]?uptime\b/i.test(q)) {
    return { type: 'uptime' };
  }

  // 1b. `.speedtest`
  if (/^[.!/]?speedtest\b/i.test(raw) || /^[.!/]?speedtest\b/i.test(q)) {
    return { type: 'speedtest' };
  }

  // 2. `.menuowner` / `.owner`
  if (/^[.!/]?(?:menuowner|ownermenu|owner)\b/i.test(raw) || /^[.!/]?(?:menuowner|ownermenu)\b/i.test(q)) {
    return { type: 'owner_menu' };
  }

  // 2b. `.cek` (inspect quoted message structure)
  if (/^[.!/]cek\b/i.test(raw) || /^[.!/]cek\b/i.test(q)) {
    return { type: 'inspect_quoted' };
  }

  // 3. Video Note Bulat Bersuara (PTV) -> `.ptv`
  const isPtvCmd = /^[.!/]?ptv\b/i.test(raw) || /^[.!/]?ptv\b/i.test(q);

  // 4. Audio Voice Note -> `.vn` / `.suara` / `.audio` / `.sound`
  const isVoiceNoteCmd =
    /^[.!/]?(?:suara|vn|voicenote|audio|sound)\b/i.test(raw) ||
    /^[.!/]?(?:suara|vn|voicenote|audio|sound)\b/i.test(q);

  // 5. `.sticker` / `.stiker` / `.stikersuara` / `.stikervideo`
  const isDotStickerCmd =
    /^[.!/](?:stik?ker(?:\s*suara|\s*vid(?:eo|io))?|sticker(?:\s*suara|\s*vid(?:eo|io))?)\b/i.test(raw) ||
    /^(?:[.!/])?(?:stik?ker(?:\s*suara|\s*vid(?:eo|io))?|sticker(?:\s*suara|\s*vid(?:eo|io))?)\b/i.test(q) ||
    /\b(?:buat(?:kan)?|bikin(?:in)?|jadi(?:in|kan)?)\s+(?:stik?ker|sticker)\b/i.test(q);

  if (isPtvCmd) {
    return { type: 'video_note' };
  }
  if (isVoiceNoteCmd) {
    return { type: 'voice_sticker' };
  }
  if (hasVideo && isDotStickerCmd) {
    return { type: 'video_sticker' };
  }

  // 4. Photo / Text -> Stiker (`.sticker` / `.stiker`)
  if (isDotStickerCmd) {
    let stickerText = q
      .replace(/^(?:[.!/])?(?:stik?ker|sticker)\b[\s:,-]*/i, '')
      .replace(
        /^(?:tolong\s+|bantu\s+)?(?:buat(?:kan)?|bikin(?:in)?|jadi(?:in|kan)?)\s+(?:foto\s+ini\s+|gambar\s+ini\s+)?(?:jadi\s+)?(?:stik?ker|sticker)\b[\s:,-]*/i,
        ''
      )
      .trim();

    if (hasImage || stickerText.length > 0) {
      return { type: 'photo_sticker', stickerText };
    }
    return { type: 'photo_sticker', stickerText: '' };
  }

  return { type: 'none' };
}
