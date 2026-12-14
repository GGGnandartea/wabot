import os from 'os';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const MAX_DOWNLOAD_BYTES = 28 * 1024 * 1024; // 28 MB safe WhatsApp/STB cap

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
 * Parses `.play <query>`, `.lagu <query>`, `.musik <query>`, `.playvn <query>`
 * or natural language like `ai putar lagu komang` / `ai cari lagu dewa 19 kangen`
 */
export function parsePlayMusicCommand(rawText = '', cleanedQuestion = '', quotedText = '') {
  const raw = String(rawText || '').trim();
  const q = String(cleanedQuestion || raw).trim();

  // Direct dot commands: .play, .playvn, .lagu, .musik, .song
  const directMatch =
    raw.match(/^[.!/](playvn|play|lagu|musik|song)\b([\s\S]*)$/i) ||
    q.match(/^[.!/](playvn|play|lagu|musik|song)\b([\s\S]*)$/i);
  if (directMatch) {
    const cmd = directMatch[1].toLowerCase();
    const arg = String(directMatch[2] || '').trim() || String(quotedText || '').trim();
    return {
      isPlay: true,
      asVoiceNote: cmd === 'playvn',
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
    songQuery = songQuery
      .replace(/\b(?:terus\s+)?(?:play|putar|kirim)\s+(?:di\s+)?(?:wa|whatsapp|sini|grup)\b/gi, '')
      .replace(/\b(?:dong|ya|yah|please|pls|plis)\b$/i, '')
      .trim();
    if (songQuery) {
      return {
        isPlay: true,
        asVoiceNote: wantsVn,
        query: songQuery
      };
    }
  }

  return { isPlay: false, asVoiceNote: false, query: '' };
}

/**
 * Searches YouTube by song title/query and downloads playable audio (MP3 or OGG/Opus VN)
 */
export async function searchAndDownloadYouTubeMusic(query, { asVoiceNote = false } = {}) {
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
  const durationString = (rawDurStr || '-').trim();
  const videoUrl = (rawUrl || (videoId ? `https://youtu.be/${videoId}` : '')).trim();
  const thumbnailUrl = (rawThumb || '').trim();
  const durationSec = Number(rawDurSec) || 0;

  if (!videoUrl) {
    throw new Error(`Lagu "${cleanQuery}" tidak ditemukan di YouTube.`);
  }
  if (durationSec > 900) {
    throw new Error(`Durasi lagu terlalu panjang (${durationString}, maksimal 15 menit). Coba cari versi lagu aslinya ya.`);
  }

  // Step 2: Download audio + optional thumbnail in parallel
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
    const audioFormat = asVoiceNote ? 'opus' : 'mp3';
    const dlArgs = [
      '--no-playlist',
      '-x',
      '--audio-format',
      audioFormat,
      '--audio-quality',
      asVoiceNote ? '64K' : '128K',
      '--max-filesize',
      '25M',
      '--no-warnings',
      '-o',
      outTpl,
      videoUrl
    ];

    const [, thumbBuffer] = await Promise.all([
      execFileAsync('yt-dlp', dlArgs, { timeout: 120000 }),
      thumbPromise
    ]);

    const preferredExts = asVoiceNote ? ['.opus', '.ogg', '.mp3', '.m4a'] : ['.mp3', '.m4a', '.opus'];
    const outFile = findOutputFile(tmpDir, prefix, preferredExts);
    if (!outFile) {
      throw new Error('Audio tidak berhasil diunduh (mungkin ukuran terlalu besar atau video dibatasi).');
    }

    const buffer = fs.readFileSync(outFile);
    if (buffer.length > MAX_DOWNLOAD_BYTES) {
      throw new Error('Ukuran file audio melebihi batas 28 MB.');
    }

    const ext = asVoiceNote ? 'ogg' : 'mp3';
    const safeFileName = `${title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 70)}.${ext}`;
    return {
      buffer,
      thumbBuffer,
      title,
      channel,
      durationString,
      videoUrl,
      fileName: safeFileName,
      mimeType: asVoiceNote ? 'audio/ogg; codecs=opus' : 'audio/mpeg',
      ptt: Boolean(asVoiceNote)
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
