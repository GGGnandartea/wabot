import sharp from 'sharp';

function escapeXml(unsafe) {
  return String(unsafe || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Splits text into multiple lines so it fits nicely inside a 512x512 sticker
 */
function wrapTextLines(text, maxCharsPerLine = 16, maxLines = 6) {
  const words = String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const lines = [];
  let currentLine = '';

  for (const word of words) {
    if (!currentLine) {
      currentLine = word;
    } else if ((currentLine + ' ' + word).length <= maxCharsPerLine) {
      currentLine += ' ' + word;
    } else {
      lines.push(currentLine);
      currentLine = word;
      if (lines.length >= maxLines - 1) {
        break;
      }
    }
  }
  if (currentLine && lines.length < maxLines) {
    lines.push(currentLine);
  }
  return lines;
}

/**
 * Injects WhatsApp Sticker EXIF metadata (Pack Name & Publisher) into a WebP buffer
 */
export function addStickerExif(
  webpBuffer,
  packName = 'NANBOT Sticker',
  author = 'Bos Nandar',
  extraExif = {}
) {
  try {
    const json = JSON.stringify({
      'sticker-pack-id': 'com.wabotai.nanbot.pack',
      'sticker-pack-name': packName,
      'sticker-pack-publisher': author,
      emojis: ['🤖', '✨'],
      ...(extraExif && typeof extraExif === 'object' ? extraExif : {})
    });

    const exifHeader = Buffer.from([
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
      0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x16, 0x00, 0x00, 0x00
    ]);
    const jsonBuf = Buffer.from(json, 'utf-8');
    exifHeader.writeUInt32LE(jsonBuf.length, 14);
    const exifData = Buffer.concat([exifHeader, jsonBuf]);

    // If not standard RIFF WEBP, return original buffer
    if (
      webpBuffer.length < 12 ||
      webpBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
      webpBuffer.toString('ascii', 8, 12) !== 'WEBP'
    ) {
      return webpBuffer;
    }

    const padByte = exifData.length % 2 === 1 ? Buffer.from([0x00]) : Buffer.alloc(0);
    const chunkHeader = Buffer.alloc(8);
    chunkHeader.write('EXIF', 0, 4, 'ascii');
    chunkHeader.writeUInt32LE(exifData.length, 4);

    const exifChunk = Buffer.concat([chunkHeader, exifData, padByte]);
    const result = Buffer.concat([webpBuffer, exifChunk]);
    result.writeUInt32LE(result.length - 8, 4);
    return result;
  } catch {
    return webpBuffer;
  }
}

/**
 * Builds an SVG overlay for meme text on top of an image sticker
 */
function buildImageTextOverlaySvg(text) {
  const clean = String(text || '').trim();
  const maxChars = clean.length > 40 ? 22 : 16;
  const lines = wrapTextLines(clean.toUpperCase(), maxChars, 4);
  const fontSize = lines.length >= 3 ? 38 : lines.length === 2 ? 44 : 52;
  const lineHeight = Math.round(fontSize * 1.18);

  const totalHeight = lines.length * lineHeight;
  const startY = 490 - totalHeight + fontSize;

  const tspans = lines
    .map((line, i) => {
      const y = startY + i * lineHeight;
      return `<text x="256" y="${y}" font-family="Impact, Arial Black, sans-serif" font-size="${fontSize}" font-weight="900" text-anchor="middle" fill="#FFFFFF" stroke="#000000" stroke-width="10" stroke-linejoin="round" paint-order="stroke fill">${escapeXml(line)}</text>`;
    })
    .join('\n');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
    ${tspans}
  </svg>`;

  return Buffer.from(svg);
}

/**
 * Builds a standalone 512x512 SVG for a pure text sticker (when no photo is provided)
 */
function buildPureTextStickerSvg(text) {
  const clean = String(text || '').trim();
  const len = clean.length;

  let maxChars = 12;
  let fontSize = 68;
  if (len > 60) {
    maxChars = 20;
    fontSize = 40;
  } else if (len > 30) {
    maxChars = 16;
    fontSize = 48;
  } else if (len > 14) {
    maxChars = 13;
    fontSize = 58;
  }

  const lines = wrapTextLines(clean, maxChars, 6);
  const lineHeight = Math.round(fontSize * 1.22);
  const totalHeight = lines.length * lineHeight;
  const startY = Math.round((512 - totalHeight) / 2 + fontSize * 0.82);

  const textElements = lines
    .map((line, i) => {
      const y = startY + i * lineHeight;
      return `<text x="256" y="${y}" font-family="Arial Rounded MT Bold, Segoe UI, Arial, sans-serif" font-size="${fontSize}" font-weight="800" text-anchor="middle" fill="#111b21">${escapeXml(line)}</text>`;
    })
    .join('\n');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
    <rect x="16" y="16" width="480" height="480" rx="72" ry="72" fill="#FFFFFF" stroke="#00a884" stroke-width="10"/>
    ${textElements}
  </svg>`;

  return Buffer.from(svg);
}

/**
 * Generates a 512x512 WhatsApp WebP Sticker from:
 * 1) Photo only
 * 2) Photo + Text overlay
 * 3) Text only
 */
export async function createWhatsAppSticker({
  imageBuffer = null,
  text = '',
  packName = 'NANBOT Sticker',
  author = 'Bos Nandar'
}) {
  const cleanText = String(text || '').trim();
  let webpBuffer;

  if (imageBuffer) {
    let pipeline = sharp(imageBuffer).resize(512, 512, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 }
    });

    if (cleanText) {
      const overlaySvg = buildImageTextOverlaySvg(cleanText);
      pipeline = pipeline.composite([{ input: overlaySvg, top: 0, left: 0 }]);
    }

    webpBuffer = await pipeline.webp({ quality: 88 }).toBuffer();
  } else if (cleanText) {
    const textSvg = buildPureTextStickerSvg(cleanText);
    webpBuffer = await sharp(textSvg).resize(512, 512).webp({ quality: 92 }).toBuffer();
  } else {
    throw new Error('Harap sertakan foto atau teks kata-kata untuk membuat stiker.');
  }

  return addStickerExif(webpBuffer, packName, author);
}

/**
 * Detects whether a message is asking to create a sticker
 * Examples:
 * - "stiker" (with photo or replying to photo)
 * - "stiker kata kata lucu" (with photo, replying to photo, or text-only)
 * - "buat stiker lagi sibuk bos"
 * - "bikin stiker jangan berisik"
 */
export function parseStickerCommand(rawText = '', hasImage = false) {
  const text = String(rawText || '').trim();
  const lower = text.toLowerCase();

  // Match "stiker", "sticker", "buat stiker", "bikin stiker", "jadikan stiker", "jadiin stiker"
  const match = text.match(
    /^(?:tolong\s+)?(?:buat(?:kan|in)?\s+|bikin(?:in)?\s+|jadi(?:kan|in)\s+)?(?:stik?ker|sticker)(?:\s+kata(?:\s*-?\s*kata)?)?(?:[\s:,-]+([\s\S]*))?$/i
  );

  if (match) {
    const stickerText = (match[1] || '').trim();
    if (hasImage || stickerText.length > 0) {
      return {
        isSticker: true,
        stickerText
      };
    }
  }

  return { isSticker: false, stickerText: '' };
}

/**
 * Generates an authentic Brat-style 512x512 WhatsApp WebP sticker
 * (lowercase clean sans-serif, tight tracking, soft characteristic blur, white or neon green #8ACE00 bg)
 */
export async function createBratSticker({
  text = '',
  variant = 'white', // 'white' | 'green'
  packName = 'NANBOT Brat',
  author = 'Bos Nandar'
}) {
  const cleanText = String(text || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .slice(0, 160);

  if (!cleanText) {
    throw new Error('Kata-kata untuk stiker brat tidak boleh kosong.');
  }

  const bgColor = variant === 'green' ? '#8ACE00' : '#FFFFFF';
  const len = cleanText.length;

  let fontSize = 86;
  let maxCharsPerLine = 9;
  let maxLines = 5;

  if (len <= 10) {
    fontSize = 112;
    maxCharsPerLine = 7;
    maxLines = 3;
  } else if (len <= 24) {
    fontSize = 84;
    maxCharsPerLine = 10;
    maxLines = 4;
  } else if (len <= 48) {
    fontSize = 68;
    maxCharsPerLine = 13;
    maxLines = 6;
  } else if (len <= 90) {
    fontSize = 54;
    maxCharsPerLine = 16;
    maxLines = 8;
  } else {
    fontSize = 44;
    maxCharsPerLine = 20;
    maxLines = 10;
  }

  const lines = wrapTextLines(cleanText, maxCharsPerLine, maxLines);
  const lineHeight = Math.round(fontSize * 1.15);
  const totalHeight = lines.length * lineHeight;
  const startY = Math.max(
    fontSize + 18,
    Math.round((512 - totalHeight) / 2 + fontSize * 0.82)
  );

  // Use textLength on multi-word non-final lines for that iconic justified Brat look
  const paddingX = 28;
  const contentWidth = 512 - paddingX * 2;

  const textElements = lines
    .map((line, i) => {
      const y = startY + i * lineHeight;
      const isJustified = lines.length > 1 && i < lines.length - 1 && line.includes(' ') && line.length >= 6;
      const justifyAttr = isJustified
        ? ` textLength="${contentWidth}" lengthAdjust="spacing"`
        : '';
      const anchor = lines.length === 1 ? 'middle' : 'start';
      const x = lines.length === 1 ? 256 : paddingX;
      return `<text x="${x}" y="${y}" font-family="Arial Narrow, Arial, Liberation Sans, DejaVu Sans, sans-serif" font-size="${fontSize}" font-weight="500" letter-spacing="-1.5" text-anchor="${anchor}" fill="#000000"${justifyAttr}>${escapeXml(line)}</text>`;
    })
    .join('\n');

  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
      <rect x="0" y="0" width="512" height="512" fill="${bgColor}"/>
      ${textElements}
    </svg>`
  );

  // Subtle blur gives the iconic low-res Brat album cover aesthetic
  const webpBuffer = await sharp(svg)
    .resize(512, 512)
    .blur(1.3)
    .webp({ quality: 90 })
    .toBuffer();

  return addStickerExif(webpBuffer, packName, author);
}

/**
 * Parses `.brat <kata-kata>` or `.bratgreen <kata-kata>` commands
 */
export function parseBratCommand(rawText = '', cleanedQuestion = '') {
  const raw = String(rawText || '').trim();
  const q = String(cleanedQuestion || raw).trim();

  const greenMatch =
    raw.match(/^[.!/]?(?:bratgreen|brathijau|brat2)\b[\s:,-]*([\s\S]*)$/i) ||
    q.match(/^[.!/]?(?:bratgreen|brathijau|brat2)\b[\s:,-]*([\s\S]*)$/i);
  if (greenMatch) {
    return {
      isBrat: true,
      variant: 'green',
      text: (greenMatch[1] || '').trim()
    };
  }

  const whiteMatch =
    raw.match(/^[.!/]brat\b[\s:,-]*([\s\S]*)$/i) ||
    q.match(/^(?:[.!/])?brat\b[\s:,-]*([\s\S]*)$/i);
  if (whiteMatch) {
    return {
      isBrat: true,
      variant: 'white',
      text: (whiteMatch[1] || '').trim()
    };
  }

  return { isBrat: false, variant: 'white', text: '' };
}

/**
 * Generates a WhatsApp Quoted Chat (.qc) 512x512 WebP sticker
 * with circular avatar (from profile picture URL or colored initial), sender name, bubble, and timestamp
 */
export async function createQcSticker({
  text = '',
  senderName = 'Anggota',
  avatarUrl = null,
  packName = 'NANBOT QC',
  author = 'Bos Nandar'
}) {
  const cleanText = String(text || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 220);

  if (!cleanText) {
    throw new Error('Kata-kata untuk stiker .qc tidak boleh kosong.');
  }

  const displayName = String(senderName || 'Anggota').trim().slice(0, 28);
  const timeStr = new Date().toLocaleTimeString('id-ID', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });

  // Dynamic font size & line wrapping inside the chat bubble
  let fontSize = 28;
  let maxCharsPerLine = 22;
  let maxLines = 7;
  if (cleanText.length <= 28) {
    fontSize = 32;
    maxCharsPerLine = 18;
    maxLines = 4;
  } else if (cleanText.length <= 80) {
    fontSize = 27;
    maxCharsPerLine = 23;
    maxLines = 6;
  } else {
    fontSize = 22;
    maxCharsPerLine = 28;
    maxLines = 8;
  }

  const lines = wrapTextLines(cleanText, maxCharsPerLine, maxLines);
  const lineHeight = Math.round(fontSize * 1.32);

  // Compute bubble geometry
  const avatarSize = 84;
  const avatarX = 16;
  const bubbleX = avatarX + avatarSize + 14; // 114
  const maxBubbleW = 512 - bubbleX - 16; // 382
  const padX = 22;
  const nameHeight = 32;
  const textBlockH = lines.length * lineHeight;
  const bubbleH = Math.min(440, Math.max(118, 22 + nameHeight + textBlockH + 34));
  const bubbleY = Math.round((512 - bubbleH) / 2);
  const avatarY = bubbleY + 4;

  // Estimate bubble width tightly to text length (minimum 210, max 382)
  const longestLineChars = Math.max(
    displayName.length * 0.9,
    ...lines.map((l) => l.length)
  );
  const estTextW = Math.round(longestLineChars * fontSize * 0.58) + padX * 2 + 24;
  const bubbleW = Math.max(220, Math.min(maxBubbleW, estTextW));

  // Color palette for sender name & fallback avatar
  const palette = ['#25D366', '#53BDEB', '#FF9F43', '#FF6B81', '#A29BFE', '#00D2D3', '#FECA57'];
  let hash = 0;
  for (let i = 0; i < displayName.length; i++) {
    hash = (hash * 31 + displayName.charCodeAt(i)) >>> 0;
  }
  const accentColor = palette[hash % palette.length];
  const initial = (displayName.replace(/[^a-zA-Z0-9]/g, '')[0] || 'A').toUpperCase();

  // Try downloading circular avatar image if available
  let avatarCircleBuf = null;
  if (avatarUrl) {
    try {
      const res = await fetch(avatarUrl, { signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const rawAvatar = Buffer.from(await res.arrayBuffer());
        const circleMask = Buffer.from(
          `<svg width="${avatarSize}" height="${avatarSize}"><circle cx="${avatarSize / 2}" cy="${avatarSize / 2}" r="${avatarSize / 2}" fill="#fff"/></svg>`
        );
        avatarCircleBuf = await sharp(rawAvatar)
          .resize(avatarSize, avatarSize, { fit: 'cover' })
          .composite([{ input: circleMask, blend: 'dest-in' }])
          .png()
          .toBuffer();
      }
    } catch {
      avatarCircleBuf = null;
    }
  }

  const textStartY = bubbleY + 24 + nameHeight + Math.round(fontSize * 0.85);
  const textSvgLines = lines
    .map((line, idx) => {
      const y = textStartY + idx * lineHeight;
      return `<text x="${bubbleX + padX}" y="${y}" font-family="Segoe UI, Arial, DejaVu Sans, Liberation Sans, sans-serif" font-size="${fontSize}" font-weight="400" fill="#E9EDEF">${escapeXml(line)}</text>`;
    })
    .join('\n');

  const fallbackAvatarSvg = !avatarCircleBuf
    ? `<circle cx="${avatarX + avatarSize / 2}" cy="${avatarY + avatarSize / 2}" r="${avatarSize / 2}" fill="${accentColor}"/>
       <text x="${avatarX + avatarSize / 2}" y="${avatarY + avatarSize / 2 + 13}" font-family="Arial, DejaVu Sans, sans-serif" font-size="38" font-weight="700" text-anchor="middle" fill="#111B21">${escapeXml(initial)}</text>`
    : '';

  // WhatsApp Dark Mode bubble with speech tail on top-left
  const tailPath = `M ${bubbleX + 6} ${bubbleY} L ${bubbleX - 12} ${bubbleY} Q ${bubbleX - 2} ${bubbleY + 10} ${bubbleX} ${bubbleY + 22} Z`;

  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
      ${fallbackAvatarSvg}
      <path d="${tailPath}" fill="#202C33"/>
      <rect x="${bubbleX}" y="${bubbleY}" width="${bubbleW}" height="${bubbleH}" rx="20" ry="20" fill="#202C33"/>
      <text x="${bubbleX + padX}" y="${bubbleY + 38}" font-family="Segoe UI, Arial, DejaVu Sans, Liberation Sans, sans-serif" font-size="24" font-weight="700" fill="${accentColor}">${escapeXml(displayName)}</text>
      ${textSvgLines}
      <text x="${bubbleX + bubbleW - 18}" y="${bubbleY + bubbleH - 14}" font-family="Segoe UI, Arial, DejaVu Sans, sans-serif" font-size="18" text-anchor="end" fill="#8696A0">${escapeXml(timeStr)}</text>
    </svg>`
  );

  let pipeline = sharp(svg).resize(512, 512);
  if (avatarCircleBuf) {
    pipeline = pipeline.composite([{ input: avatarCircleBuf, left: avatarX, top: avatarY }]);
  }

  const webpBuffer = await pipeline.webp({ quality: 92 }).toBuffer();
  return addStickerExif(webpBuffer, packName, author);
}

/**
 * Parses `.qc <kata-kata>` command
 */
export function parseQcCommand(rawText = '', cleanedQuestion = '') {
  const raw = String(rawText || '').trim();
  const q = String(cleanedQuestion || raw).trim();

  const match =
    raw.match(/^[.!/]qc\b[\s:,-]*([\s\S]*)$/i) ||
    q.match(/^(?:[.!/])?qc\b[\s:,-]*([\s\S]*)$/i);
  if (match) {
    return {
      isQc: true,
      text: (match[1] || '').trim()
    };
  }
  return { isQc: false, text: '' };
}

