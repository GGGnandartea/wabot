import os from 'os';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);
const MAX_DOWNLOAD_BYTES = 28 * 1024 * 1024; // 28 MB safe WhatsApp/STB cap

function escapeXml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function truncateText(str = '', maxLen = 28) {
  const s = String(str || '').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 3)).trim()}...`;
}

/**
 * Generates a 540x960 Spotify-style "PLAYING INSIDE WHATSAPP" player card PNG
 */
async function buildSpotifyPlayerCardPng({ thumbBuffer, title, channel, durationString }) {
  const W = 540;
  const H = 960;
  const COVER_SIZE = 452;
  const COVER_X = 44;
  const COVER_Y = 48;

  const displayTitle = escapeXml(truncateText(title || 'Unknown Title', 26).toUpperCase());
  const displayArtist = escapeXml(truncateText(channel || 'YouTube Music', 34).toUpperCase());
  const displayDur = escapeXml(durationString || '0:00');

  // Prepare rounded cover art (with fallback dark emerald square if thumbnail missing)
  let coverCompositeBuf;
  const roundedMask = Buffer.from(
    `<svg width="${COVER_SIZE}" height="${COVER_SIZE}" xmlns="http://www.w3.org/2000/svg">
      <rect x="0" y="0" width="${COVER_SIZE}" height="${COVER_SIZE}" rx="24" ry="24" fill="#ffffff"/>
    </svg>`
  );

  if (thumbBuffer && thumbBuffer.length > 512) {
    try {
      coverCompositeBuf = await sharp(thumbBuffer)
        .resize(COVER_SIZE, COVER_SIZE, { fit: 'cover', position: 'centre' })
        .composite([{ input: roundedMask, blend: 'dest-in' }])
        .png()
        .toBuffer();
    } catch {
      coverCompositeBuf = null;
    }
  }

  if (!coverCompositeBuf) {
    coverCompositeBuf = await sharp({
      create: {
        width: COVER_SIZE,
        height: COVER_SIZE,
        channels: 4,
        background: { r: 22, g: 58, b: 40, alpha: 1 }
      }
    })
      .composite([{ input: roundedMask, blend: 'dest-in' }])
      .png()
      .toBuffer();
  }

  // Base background SVG
  const bgSvg = Buffer.from(`
    <svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="bgGrad" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#173827"/>
          <stop offset="48%" stop-color="#0e2218"/>
          <stop offset="100%" stop-color="#08130d"/>
        </linearGradient>
        <linearGradient id="cardGlow" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#22c55e" stop-opacity="0.16"/>
          <stop offset="50%" stop-color="#0e2218" stop-opacity="0"/>
          <stop offset="100%" stop-color="#10b981" stop-opacity="0.10"/>
        </linearGradient>
      </defs>
      <rect x="0" y="0" width="${W}" height="${H}" fill="url(#bgGrad)"/>
      <rect x="0" y="0" width="${W}" height="${H}" fill="url(#cardGlow)"/>
      <rect x="14" y="14" width="${W - 28}" height="${H - 28}" rx="34" ry="34" fill="none" stroke="rgba(255,255,255,0.08)" stroke-width="2"/>
    </svg>
  `);

  // Foreground UI overlay SVG (cover scrim, equalizer, NOW PLAYING badge, title, artist, heart, progress bar, controls, footer)
  const overlaySvg = Buffer.from(`
    <svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="coverScrim" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#000000" stop-opacity="0"/>
          <stop offset="65%" stop-color="#000000" stop-opacity="0.05"/>
          <stop offset="100%" stop-color="#000000" stop-opacity="0.72"/>
        </linearGradient>
      </defs>

      <!-- Subtle bottom scrim on cover art -->
      <rect x="${COVER_X}" y="${COVER_Y}" width="${COVER_SIZE}" height="${COVER_SIZE}" rx="24" ry="24" fill="url(#coverScrim)"/>

      <!-- Green Equalizer Bars (bottom-left of cover) -->
      <g transform="translate(${COVER_X + 20}, ${COVER_Y + COVER_SIZE - 62})">
        <rect x="0" y="20" width="9" height="24" rx="4.5" fill="#22c55e"/>
        <rect x="14" y="6" width="9" height="38" rx="4.5" fill="#22c55e"/>
        <rect x="28" y="14" width="9" height="30" rx="4.5" fill="#22c55e"/>
        <rect x="42" y="0" width="9" height="44" rx="4.5" fill="#4ade80"/>
        <rect x="56" y="18" width="9" height="26" rx="4.5" fill="#22c55e"/>
      </g>

      <!-- NOW PLAYING pill badge (bottom-right of cover) -->
      <g transform="translate(${COVER_X + COVER_SIZE - 168}, ${COVER_Y + COVER_SIZE - 54})">
        <rect x="0" y="0" width="148" height="36" rx="18" ry="18" fill="rgba(0,0,0,0.62)" stroke="rgba(255,255,255,0.22)" stroke-width="1.5"/>
        <text x="74" y="23" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="14" font-weight="700" letter-spacing="1.2" fill="#e5e7eb">NOW PLAYING</text>
      </g>

      <!-- Song Title & Artist -->
      <text x="44" y="566" font-family="DejaVu Sans, Arial, sans-serif" font-size="25" font-weight="800" fill="#ffffff">${displayTitle}</text>
      <text x="44" y="600" font-family="DejaVu Sans, Arial, sans-serif" font-size="18" font-weight="500" fill="#9ca3af">${displayArtist}</text>

      <!-- Heart Icon (right side) -->
      <g transform="translate(466, 550) scale(1.25)">
        <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" fill="#9ca3af"/>
      </g>

      <!-- Progress Bar -->
      <rect x="44" y="652" width="452" height="7" rx="3.5" fill="rgba(255,255,255,0.20)"/>
      <rect x="44" y="652" width="22" height="7" rx="3.5" fill="#ffffff"/>
      <circle cx="62" cy="655.5" r="10" fill="#ffffff"/>
      <text x="44" y="688" font-family="DejaVu Sans, Arial, sans-serif" font-size="16" font-weight="500" fill="#9ca3af">0:00</text>
      <text x="496" y="688" text-anchor="end" font-family="DejaVu Sans, Arial, sans-serif" font-size="16" font-weight="500" fill="#9ca3af">${displayDur}</text>

      <!-- Playback Controls Row -->
      <!-- Shuffle -->
      <g transform="translate(86, 756)" stroke="#d1d5db" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="16 3 21 3 21 8"/>
        <line x1="4" y1="20" x2="21" y2="3"/>
        <polyline points="21 16 21 21 16 21"/>
        <line x1="15" y1="15" x2="21" y2="21"/>
        <line x1="4" y1="4" x2="9" y2="9"/>
      </g>

      <!-- Previous -->
      <g transform="translate(168, 754)" fill="#ffffff">
        <rect x="2" y="4" width="4" height="20" rx="1.5"/>
        <polygon points="22,4 8,14 22,24"/>
      </g>

      <!-- Big White Center Pause Button -->
      <g transform="translate(270, 768)">
        <circle cx="0" cy="0" r="44" fill="#ffffff"/>
        <rect x="-13" y="-16" width="9" height="32" rx="3" fill="#0b1811"/>
        <rect x="4" y="-16" width="9" height="32" rx="3" fill="#0b1811"/>
      </g>

      <!-- Next -->
      <g transform="translate(348, 754)" fill="#ffffff">
        <polygon points="2,4 16,14 2,24"/>
        <rect x="18" y="4" width="4" height="20" rx="1.5"/>
      </g>

      <!-- Repeat -->
      <g transform="translate(426, 756)" stroke="#d1d5db" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round">
        <polyline points="17 1 21 5 17 9"/>
        <path d="M3 11V9a4 4 0 0 1 4-4h14"/>
        <polyline points="7 23 3 19 7 15"/>
        <path d="M21 13v2a4 4 0 0 1-4 4H3"/>
      </g>

      <!-- Footer Text -->
      <text x="270" y="906" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" font-size="16" font-weight="600" letter-spacing="2.8" fill="rgba(255,255,255,0.45)">PLAYING INSIDE WHATSAPP</text>
    </svg>
  `);

  return sharp(bgSvg)
    .composite([
      { input: coverCompositeBuf, left: COVER_X, top: COVER_Y },
      { input: overlaySvg, left: 0, top: 0 }
    ])
    .png()
    .toBuffer();
}

function cleanupPrefix(tmpDir, prefix) {
  try {
    const files = fs.readdirSync(tmpDir);
    for (const f of files) {
      if (f.startsWith(prefix)) {
        try {
          fs.unlinkSync(path.join(tmpDir, f));
        } catch {}
      }
    }
  } catch {}
}

function findOutputFile(tmpDir, prefix, preferredExts = []) {
  const files = fs
    .readdirSync(tmpDir)
    .filter((f) => f.startsWith(prefix) && !f.endsWith('.part') && !f.endsWith('.ytdl'));
  if (files.length === 0) return null;
  for (const ext of preferredExts) {
    const match = files.find((f) => f.toLowerCase().endsWith(ext));
    if (match) return path.join(tmpDir, match);
  }
  return path.join(tmpDir, files[0]);
}

function extractFirstUrl(text = '') {
  const m = String(text || '').match(/https?:\/\/[^\s<>()]+/i);
  return m ? m[0].replace(/[.,!?;:'"]+$/, '') : '';
}

/**
 * Parses `.play <query>`, `.lagu <query>`, `.musik <query>`, `.playvn <query>`, `.playmp3 <query>`
 * or natural language like `ai putar lagu komang` / `ai cari lagu dewa 19 kangen`
 */
export function parsePlayMusicCommand(rawText = '', cleanedQuestion = '', quotedText = '') {
  const raw = String(rawText || '').trim();
  const q = String(cleanedQuestion || raw).trim();

  const directMatch =
    raw.match(/^[.!/](playvn|playmp3|playcard|play|lagu|musik|song)\b([\s\S]*)$/i) ||
    q.match(/^[.!/](playvn|playmp3|playcard|play|lagu|musik|song)\b([\s\S]*)$/i);
  if (directMatch) {
    const cmd = directMatch[1].toLowerCase();
    const arg = String(directMatch[2] || '').trim() || String(quotedText || '').trim();
    const mode =
      cmd === 'playvn'
        ? 'vn'
        : cmd === 'playmp3'
        ? 'mp3'
        : cmd === 'playcard'
        ? 'card'
        : 'web';
    return {
      isPlay: true,
      mode,
      asVoiceNote: mode === 'vn',
      query: arg
    };
  }

  // Natural language after AI trigger: "putar lagu ...", "cariin lagu ...", "play lagu ...", "mainkan lagu ..."
  const nlMatch = q.match(
    /^(?:tolong\s+|coba\s+|bisa\s+)?(?:putar(?:in|kan)?|main(?:in|kan)?|setel(?:in|kan)?|play|cari(?:in|kan)?)\s+(?:lagu|musik|song|mp3)(?:\s+(?:yang\s+judulnya|judulnya|berjudul))?\s+(.+)$/i
  );
  if (nlMatch) {
    let songQuery = nlMatch[1].trim();
    const wantsVn = /\b(?:vn|voice\s*note)\b/i.test(songQuery);
    const wantsMp3 = /\b(?:mp3|audio\s*aja)\b/i.test(songQuery);
    songQuery = songQuery
      .replace(/\b(?:terus\s+)?(?:play|putar|kirim)\s+(?:di\s+)?(?:wa|whatsapp|sini|grup)\b/gi, '')
      .replace(/\b(?:dong|ya|yah|please|pls|plis)\b$/i, '')
      .trim();
    if (songQuery) {
      const mode = wantsVn ? 'vn' : wantsMp3 ? 'mp3' : 'web';
      return {
        isPlay: true,
        mode,
        asVoiceNote: mode === 'vn',
        query: songQuery
      };
    }
  }

  return { isPlay: false, mode: 'web', asVoiceNote: false, query: '' };
}

const trackInfoCache = new Map();
const streamUrlCache = new Map();

/**
 * Fast YouTube search / metadata lookup (no audio download, ~2-3s)
 */
export async function searchYouTubeTrackInfo(queryOrId) {
  const clean = String(queryOrId || '').trim();
  if (!clean) {
    throw new Error('Judul lagu atau ID video tidak boleh kosong.');
  }

  const cacheKey = clean.toLowerCase();
  const cached = trackInfoCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < 30 * 60 * 1000) {
    return cached.data;
  }

  const isVideoId = /^[a-zA-Z0-9_-]{11}$/.test(clean);
  const isDirectYtUrl = /^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(clean);
  const searchTarget = isVideoId
    ? `https://youtu.be/${clean}`
    : isDirectYtUrl
    ? clean
    : `ytsearch1:${clean}`;

  let metaOut = '';
  try {
    const { stdout } = await execFileAsync(
      'yt-dlp',
      [
        '--no-playlist',
        '--print',
        '%(id)s|||%(title)s|||%(channel)s|||%(duration_string)s|||%(webpage_url)s|||%(thumbnail)s|||%(duration)s',
        '--no-warnings',
        searchTarget
      ],
      { timeout: 25000 }
    );
    metaOut = String(stdout || '').trim().split('\n')[0] || '';
  } catch (err) {
    throw new Error(`Gagal mencari lagu di YouTube: ${err.message}`);
  }

  if (!metaOut || !metaOut.includes('|||')) {
    throw new Error(`Lagu "${clean}" tidak ditemukan di YouTube.`);
  }

  const [videoId, rawTitle, rawChannel, rawDurStr, rawUrl, rawThumb, rawDurSec] = metaOut.split('|||');
  const id = (videoId || '').trim();
  if (!id) {
    throw new Error(`Lagu "${clean}" tidak ditemukan di YouTube.`);
  }

  const data = {
    videoId: id,
    title: (rawTitle || clean).trim().slice(0, 110),
    channel: (rawChannel || 'YouTube').trim().slice(0, 60),
    durationString: (rawDurStr || '0:00').trim(),
    durationSec: Number(rawDurSec) || 0,
    videoUrl: (rawUrl || `https://youtu.be/${id}`).trim(),
    thumbnailUrl: (rawThumb || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`).trim()
  };

  trackInfoCache.set(cacheKey, { ts: Date.now(), data });
  trackInfoCache.set(id.toLowerCase(), { ts: Date.now(), data });
  return data;
}

/**
 * Resolves direct playable audio stream URL from YouTube (cached 20 mins)
 */
export async function resolveYouTubeAudioStreamUrl(videoId) {
  const id = String(videoId || '').trim();
  if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) {
    throw new Error('ID video YouTube tidak valid.');
  }

  const cached = streamUrlCache.get(id);
  if (cached && Date.now() - cached.ts < 20 * 60 * 1000) {
    return cached.data;
  }

  const { stdout } = await execFileAsync(
    'yt-dlp',
    [
      '--no-playlist',
      '-f',
      'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio',
      '--print',
      '%(ext)s|||%(url)s',
      '--no-warnings',
      `https://youtu.be/${id}`
    ],
    { timeout: 25000 }
  );

  const line = String(stdout || '').trim().split('\n')[0] || '';
  const sepIdx = line.indexOf('|||');
  if (sepIdx === -1) {
    throw new Error('Gagal mendapatkan URL stream audio dari YouTube.');
  }
  const ext = line.slice(0, sepIdx).trim().toLowerCase();
  const streamUrl = line.slice(sepIdx + 3).trim();
  if (!streamUrl.startsWith('http')) {
    throw new Error('URL stream audio tidak valid.');
  }

  const mimeType =
    ext === 'm4a' || ext === 'mp4'
      ? 'audio/mp4'
      : ext === 'webm'
      ? 'audio/webm'
      : ext === 'opus' || ext === 'ogg'
      ? 'audio/ogg'
      : 'audio/mpeg';

  const result = { streamUrl, mimeType, ext };
  streamUrlCache.set(id, { ts: Date.now(), data: result });
  return result;
}

/**
 * Searches YouTube by song title/query and returns either:
 * - mode === 'card': Spotify-style "PLAYING INSIDE WHATSAPP" MP4 video with full song audio
 * - mode === 'mp3': Playable MP3 audio
 * - mode === 'vn': Playable OGG/Opus Voice Note
 */
export async function searchAndDownloadYouTubeMusic(query, { mode = 'card', asVoiceNote = false } = {}) {
  const effectiveMode = asVoiceNote ? 'vn' : mode || 'card';
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) {
    throw new Error('Judul lagu tidak boleh kosong.');
  }

  const isDirectYtUrl = /^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(cleanQuery);
  const searchTarget = isDirectYtUrl ? cleanQuery : `ytsearch1:${cleanQuery}`;

  // Step 1: Search & fetch metadata
  let metaOut = '';
  try {
    const { stdout } = await execFileAsync(
      'yt-dlp',
      [
        '--no-playlist',
        '--print',
        '%(id)s|||%(title)s|||%(channel)s|||%(duration_string)s|||%(webpage_url)s|||%(thumbnail)s|||%(duration)s',
        '--no-warnings',
        searchTarget
      ],
      { timeout: 30000 }
    );
    metaOut = String(stdout || '').trim().split('\n')[0] || '';
  } catch (err) {
    throw new Error(`Gagal mencari lagu di YouTube: ${err.message}`);
  }

  if (!metaOut || !metaOut.includes('|||')) {
    throw new Error(`Lagu "${cleanQuery}" tidak ditemukan di YouTube.`);
  }

  const [videoId, rawTitle, rawChannel, rawDurStr, rawUrl, rawThumb, rawDurSec] = metaOut.split('|||');
  const title = (rawTitle || cleanQuery).trim().slice(0, 110);
  const channel = (rawChannel || 'YouTube').trim().slice(0, 60);
  const durationString = (rawDurStr || '0:00').trim();
  const videoUrl = (rawUrl || (videoId ? `https://youtu.be/${videoId}` : '')).trim();
  const thumbnailUrl = (rawThumb || '').trim();
  const durationSec = Number(rawDurSec) || 0;

  if (!videoUrl) {
    throw new Error(`Lagu "${cleanQuery}" tidak ditemukan di YouTube.`);
  }
  if (durationSec > 900) {
    throw new Error(`Durasi lagu terlalu panjang (${durationString}, maksimal 15 menit). Coba cari versi lagu aslinya ya.`);
  }

  // Step 2: Download audio + thumbnail in parallel
  const tmpDir = os.tmpdir();
  const prefix = `wabot-play-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const outTpl = path.join(tmpDir, `${prefix}.%(ext)s`);

  const thumbPromise = thumbnailUrl
    ? fetch(thumbnailUrl, { signal: AbortSignal.timeout(10000) })
        .then((r) => (r.ok ? r.arrayBuffer() : null))
        .then((ab) => (ab ? Buffer.from(ab) : null))
        .catch(() => null)
    : Promise.resolve(null);

  try {
    let dlArgs;
    if (effectiveMode === 'card') {
      // Fast path: download native M4A/AAC directly without yt-dlp transcoding
      dlArgs = [
        '--no-playlist',
        '-f',
        'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio',
        '--max-filesize',
        '22M',
        '--no-warnings',
        '-o',
        outTpl,
        videoUrl
      ];
    } else {
      const audioFormat = effectiveMode === 'vn' ? 'opus' : 'mp3';
      dlArgs = [
        '--no-playlist',
        '-x',
        '--audio-format',
        audioFormat,
        '--audio-quality',
        effectiveMode === 'vn' ? '64K' : '128K',
        '--max-filesize',
        '22M',
        '--no-warnings',
        '-o',
        outTpl,
        videoUrl
      ];
    }

    const [, thumbBuffer] = await Promise.all([
      execFileAsync('yt-dlp', dlArgs, { timeout: 120000 }),
      thumbPromise
    ]);

    const preferredExts =
      effectiveMode === 'card'
        ? ['.m4a', '.mp4', '.webm', '.opus', '.mp3']
        : effectiveMode === 'vn'
        ? ['.opus', '.ogg', '.mp3', '.m4a']
        : ['.mp3', '.m4a', '.opus'];
    const audioFile = findOutputFile(tmpDir, prefix, preferredExts);
    if (!audioFile) {
      throw new Error('Audio tidak berhasil diunduh (mungkin ukuran terlalu besar atau video dibatasi).');
    }

    // Mode 'card': Render Spotify-style "PLAYING INSIDE WHATSAPP" MP4 video
    if (effectiveMode === 'card') {
      const cardPngBuf = await buildSpotifyPlayerCardPng({
        thumbBuffer,
        title,
        channel,
        durationString
      });
      const cardPngPath = path.join(tmpDir, `${prefix}-card.png`);
      const outMp4Path = path.join(tmpDir, `${prefix}-player.mp4`);
      fs.writeFileSync(cardPngPath, cardPngBuf);

      const isNativeAac = /\.(m4a|mp4|aac)$/i.test(audioFile);
      const ffmpegArgs = [
        '-y',
        '-loop',
        '1',
        '-framerate',
        '1',
        '-i',
        cardPngPath,
        '-i',
        audioFile,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c:v',
        'libx264',
        '-tune',
        'stillimage',
        '-preset',
        'ultrafast',
        '-crf',
        '28',
        '-r',
        '1',
        ...(isNativeAac ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k']),
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        ...(durationSec > 0 ? ['-t', String(durationSec + 1)] : []),
        '-shortest',
        outMp4Path
      ];

      await execFileAsync('ffmpeg', ffmpegArgs, { timeout: 120000 });

      const mp4Buffer = fs.readFileSync(outMp4Path);
      if (mp4Buffer.length > MAX_DOWNLOAD_BYTES) {
        throw new Error('Ukuran video player melebihi batas 28 MB.');
      }

      return {
        buffer: mp4Buffer,
        mediaType: 'video',
        mimeType: 'video/mp4',
        title,
        channel,
        durationString,
        videoUrl,
        fileName: `${title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 70)}.mp4`,
        ptt: false
      };
    }

    const buffer = fs.readFileSync(audioFile);
    if (buffer.length > MAX_DOWNLOAD_BYTES) {
      throw new Error('Ukuran file audio melebihi batas 28 MB.');
    }

    const ext = effectiveMode === 'vn' ? 'ogg' : 'mp3';
    const safeFileName = `${title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 70)}.${ext}`;
    return {
      buffer,
      thumbBuffer,
      mediaType: 'audio',
      title,
      channel,
      durationString,
      videoUrl,
      fileName: safeFileName,
      mimeType: effectiveMode === 'vn' ? 'audio/ogg; codecs=opus' : 'audio/mpeg',
      ptt: effectiveMode === 'vn'
    };
  } finally {
    cleanupPrefix(tmpDir, prefix);
  }
}

/**
 * Parses `.ytmp3 <url>`, `.tt <url>`, `.ig <url>` commands
 */
export function parseMediaDownloadCommand(rawText = '', cleanedQuestion = '', quotedText = '') {
  const raw = String(rawText || '').trim();
  const q = String(cleanedQuestion || raw).trim();

  const ytMatch =
    raw.match(/^[.!/]?(?:ytmp3|ytmusic|ytaudio)\b([\s\S]*)$/i) ||
    q.match(/^[.!/]?(?:ytmp3|ytmusic|ytaudio)\b([\s\S]*)$/i);
  if (ytMatch) {
    return {
      type: 'ytmp3',
      url: extractFirstUrl(ytMatch[1]) || extractFirstUrl(quotedText)
    };
  }

  const ttMatch =
    raw.match(/^[.!/]?(?:tt|tiktok|ttdl)\b([\s\S]*)$/i) ||
    q.match(/^[.!/]?(?:tt|tiktok|ttdl)\b([\s\S]*)$/i);
  if (ttMatch) {
    return {
      type: 'tt',
      url: extractFirstUrl(ttMatch[1]) || extractFirstUrl(quotedText)
    };
  }

  const igMatch =
    raw.match(/^[.!/]?(?:ig|igdl|instagram|reels)\b([\s\S]*)$/i) ||
    q.match(/^[.!/]?(?:ig|igdl|instagram|reels)\b([\s\S]*)$/i);
  if (igMatch) {
    return {
      type: 'ig',
      url: extractFirstUrl(igMatch[1]) || extractFirstUrl(quotedText)
    };
  }

  return { type: 'none', url: '' };
}

/**
 * Downloads YouTube audio as MP3 using yt-dlp + ffmpeg
 */
export async function downloadYouTubeMp3(url) {
  if (!/(youtube\.com|youtu\.be)/i.test(url)) {
    throw new Error('Link harus berupa URL YouTube yang valid (youtube.com atau youtu.be).');
  }

  const tmpDir = os.tmpdir();
  const prefix = `wabot-ytmp3-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const outTpl = path.join(tmpDir, `${prefix}.%(ext)s`);

  try {
    let title = 'YouTube Audio';
    try {
      const { stdout } = await execFileAsync(
        'yt-dlp',
        ['--no-playlist', '--print', 'title', '--no-warnings', url],
        { timeout: 25000 }
      );
      if (stdout && stdout.trim()) {
        title = stdout.trim().split('\n')[0].slice(0, 100);
      }
    } catch {}

    await execFileAsync(
      'yt-dlp',
      [
        '--no-playlist',
        '-x',
        '--audio-format',
        'mp3',
        '--audio-quality',
        '128K',
        '--max-filesize',
        '28M',
        '--no-warnings',
        '-o',
        outTpl,
        url
      ],
      { timeout: 120000 }
    );

    const outFile = findOutputFile(tmpDir, prefix, ['.mp3', '.m4a', '.opus']);
    if (!outFile) {
      throw new Error('Audio MP3 tidak berhasil dibuat (mungkin ukuran terlalu besar atau video dibatasi).');
    }

    const buffer = fs.readFileSync(outFile);
    if (buffer.length > MAX_DOWNLOAD_BYTES) {
      throw new Error('Ukuran file MP3 melebihi batas 28 MB.');
    }

    const safeFileName = `${title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 70)}.mp3`;
    return {
      buffer,
      title,
      fileName: safeFileName,
      mimeType: 'audio/mpeg'
    };
  } finally {
    cleanupPrefix(tmpDir, prefix);
  }
}

/**
 * Downloads TikTok video without watermark (fast TikWM API first, yt-dlp fallback)
 */
export async function downloadTikTokVideo(url) {
  if (!/(tiktok\.com)/i.test(url)) {
    throw new Error('Link harus berupa URL TikTok yang valid.');
  }

  // Method 1: TikWM public API (super fast, no watermark)
  try {
    const apiRes = await fetch(`https://www.tikwm.com/api/?url=${encodeURIComponent(url)}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(20000)
    });
    const json = await apiRes.json().catch(() => null);
    if (json?.code === 0 && json?.data?.play) {
      const videoUrl = json.data.play;
      const vidRes = await fetch(videoUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        redirect: 'follow',
        signal: AbortSignal.timeout(45000)
      });
      if (vidRes.ok) {
        const buffer = Buffer.from(await vidRes.arrayBuffer());
        if (buffer.length > 4096 && buffer.length <= MAX_DOWNLOAD_BYTES) {
          return {
            buffer,
            mediaType: 'video',
            mimeType: 'video/mp4',
            title: (json.data.title || 'TikTok Video').slice(0, 150),
            author: json.data.author?.nickname || json.data.author?.unique_id || ''
          };
        }
      }
    }
  } catch {
    // Fallback to yt-dlp below
  }

  // Method 2: yt-dlp fallback
  const tmpDir = os.tmpdir();
  const prefix = `wabot-tt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const outTpl = path.join(tmpDir, `${prefix}.%(ext)s`);

  try {
    await execFileAsync(
      'yt-dlp',
      [
        '--no-playlist',
        '-f',
        'mp4/best[ext=mp4]/best',
        '--max-filesize',
        '28M',
        '--no-warnings',
        '-o',
        outTpl,
        url
      ],
      { timeout: 90000 }
    );

    const outFile = findOutputFile(tmpDir, prefix, ['.mp4', '.webm']);
    if (!outFile) {
      throw new Error('Gagal mengunduh video TikTok.');
    }
    const buffer = fs.readFileSync(outFile);
    if (buffer.length > MAX_DOWNLOAD_BYTES) {
      throw new Error('Ukuran video TikTok melebihi batas 28 MB.');
    }
    return {
      buffer,
      mediaType: 'video',
      mimeType: 'video/mp4',
      title: 'TikTok Video (Tanpa Watermark)',
      author: ''
    };
  } finally {
    cleanupPrefix(tmpDir, prefix);
  }
}

/**
 * Downloads Instagram Reels / Video using yt-dlp
 */
export async function downloadInstagramMedia(url) {
  if (!/(instagram\.com|instagr\.am)/i.test(url)) {
    throw new Error('Link harus berupa URL Instagram/Reels yang valid.');
  }

  const tmpDir = os.tmpdir();
  const prefix = `wabot-ig-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const outTpl = path.join(tmpDir, `${prefix}.%(ext)s`);

  try {
    let title = 'Instagram Reels/Video';
    try {
      const { stdout } = await execFileAsync(
        'yt-dlp',
        ['--no-playlist', '--print', 'title', '--no-warnings', url],
        { timeout: 20000 }
      );
      if (stdout && stdout.trim()) {
        title = stdout.trim().split('\n')[0].slice(0, 120);
      }
    } catch {}

    await execFileAsync(
      'yt-dlp',
      [
        '--no-playlist',
        '-f',
        'mp4/best[ext=mp4]/best',
        '--max-filesize',
        '28M',
        '--no-warnings',
        '-o',
        outTpl,
        url
      ],
      { timeout: 90000 }
    );

    const outFile = findOutputFile(tmpDir, prefix, ['.mp4', '.jpg', '.jpeg', '.png', '.webp']);
    if (!outFile) {
      throw new Error('Gagal mengunduh media Instagram (pastikan akun tidak diprivat).');
    }

    const buffer = fs.readFileSync(outFile);
    if (buffer.length > MAX_DOWNLOAD_BYTES) {
      throw new Error('Ukuran media Instagram melebihi batas 28 MB.');
    }

    const isImg = /\.(jpg|jpeg|png|webp)$/i.test(outFile);
    return {
      buffer,
      mediaType: isImg ? 'image' : 'video',
      mimeType: isImg ? 'image/jpeg' : 'video/mp4',
      title
    };
  } finally {
    cleanupPrefix(tmpDir, prefix);
  }
}
