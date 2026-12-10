import { GoogleGenAI } from '@google/genai';
import { getConfig } from './config.js';

const GEMINI_IMAGE_MODELS = [
  'gemini-3.1-flash-lite-image',
  'gemini-nano-banana-2.1',
  'gemini-3-pro-image'
];

/**
 * Detects if a chat message is asking the bot to generate an AI image.
 * Examples:
 * - ".gambar kucing pakai kacamata di pantai"
 * - "ai buatkan gambar motor sport merah gaya cyberpunk"
 * - "ai gambarin logo kedai kopi minimalis"
 * - "ai tolong bikinin gambar pemandangan gunung saat sunrise"
 */
export function parseImageGenCommand(rawText = '', cleanedQuestion = '') {
  const raw = String(rawText || '').trim();
  const q = String(cleanedQuestion || raw).trim();

  // Exclude sticker / save / delete / send saved file commands
  if (
    /\b(stik?ker|sticker|save|simpan|hapus|delete|list|daftar|kirim\s+ulang|kirim\s+file)\b/i.test(q)
  ) {
    return { isImageGen: false, prompt: '' };
  }

  // 1. Direct dot/slash/bang commands: .gambar, /gambar, !gambar, .img, .imagine, .draw
  const directMatch =
    raw.match(/^[.!/](?:gambar|img|image|imagine|draw|lukis)\b[\s:,-]*(.*)$/i) ||
    q.match(/^[.!/](?:gambar|img|image|imagine|draw|lukis)\b[\s:,-]*(.*)$/i);
  if (directMatch) {
    return {
      isImageGen: true,
      prompt: (directMatch[1] || '').trim()
    };
  }

  // 2. Natural Indonesian / English phrasing (after bot trigger like "ai ...")
  const naturalPatterns = [
    /^(?:tolong\s+|bantu\s+|coba\s+|minta\s+)*(?:buat(?:kan|in)?|bikin(?:kan|in)?|cipta(?:kan)?|generate|create|draw)\s+(?:kan\s+)?(?:saya\s+|aku\s+)?(?:sebuah\s+)?(?:gambar|foto|ilustrasi|lukisan|poster|desain|logo|wallpaper|image|picture)\s*(?:ai\s+)?(?:tentang\s+|berupa\s+|dari\s+)?([\s\S]+)$/i,
    /^(?:tolong\s+|bantu\s+|coba\s+|minta\s+)*(?:gambar(?:in|kan)|lukis(?:in|kan)|ilustrasi(?:in|kan))\s+(?:saya\s+|aku\s+)?([\s\S]+)$/i
  ];

  for (const regex of naturalPatterns) {
    const m = q.match(regex);
    if (m && m[1]) {
      const prompt = m[1]
        .replace(/\s+(?:dong|ya|yah|deh|nih|plis|please)$/i, '')
        .trim();
      if (prompt.length >= 2) {
        return { isImageGen: true, prompt };
      }
    }
  }

  return { isImageGen: false, prompt: '' };
}

function extractImageFromInteraction(interaction) {
  if (interaction?.output_image?.data) {
    return {
      data: interaction.output_image.data,
      mimeType: interaction.output_image.mime_type || 'image/png'
    };
  }

  if (Array.isArray(interaction?.steps)) {
    for (let i = interaction.steps.length - 1; i >= 0; i--) {
      const step = interaction.steps[i];
      if (step?.type === 'model_output' && Array.isArray(step.content)) {
        for (const item of step.content) {
          if (item?.type === 'image' && item?.data) {
            return {
              data: item.data,
              mimeType: item.mime_type || 'image/png'
            };
          }
        }
      }
    }
  }

  if (Array.isArray(interaction?.outputs)) {
    for (let i = interaction.outputs.length - 1; i >= 0; i--) {
      const out = interaction.outputs[i];
      if (out?.type === 'image' && out?.data) {
        return {
          data: out.data,
          mimeType: out.mime_type || 'image/png'
        };
      }
    }
  }

  return null;
}

async function generateWithGeminiImage(prompt, apiKey) {
  const ai = new GoogleGenAI({ apiKey });
  const errors = [];

  for (const model of GEMINI_IMAGE_MODELS) {
    try {
      const interaction = await ai.interactions.create({
        model,
        response_modalities: ['image'],
        input: prompt
      });

      const img = extractImageFromInteraction(interaction);
      if (img?.data) {
        return {
          buffer: Buffer.from(img.data, 'base64'),
          mimeType: img.mimeType || 'image/png',
          provider: 'Gemini AI',
          model
        };
      }
      errors.push(`${model}: tidak mengembalikan gambar`);
    } catch (err) {
      errors.push(`${model}: ${err?.message || err}`);
      if (/API_KEY_INVALID|invalid api key|PERMISSION_DENIED|limit:\s*0|free tier/i.test(err?.message || '')) {
        break;
      }
    }
  }

  throw new Error(errors.join(' | '));
}

async function generateWithPollinationsImage(prompt) {
  const seed = Math.floor(Math.random() * 1000000);
  const candidates = [
    {
      url: `https://image.pollinations.ai/prompt/${encodeURIComponent(
        prompt
      )}?width=768&height=768&seed=${seed}`,
      model: 'pollinations-sana'
    },
    {
      url: `https://pollinations.ai/prompt/${encodeURIComponent(
        prompt
      )}?width=512&height=512&seed=${seed}`,
      model: 'pollinations-default'
    }
  ];

  const errs = [];
  for (const c of candidates) {
    try {
      const res = await fetch(c.url, {
        method: 'GET',
        redirect: 'follow',
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(45000)
      });

      if (!res.ok) {
        errs.push(`HTTP ${res.status}`);
        continue;
      }

      const contentType = res.headers.get('content-type') || 'image/jpeg';
      if (!contentType.startsWith('image/')) {
        errs.push(`Bukan gambar (${contentType})`);
        continue;
      }

      const arrayBuf = await res.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      if (buffer.length < 2048) {
        errs.push('Ukuran gambar terlalu kecil');
        continue;
      }

      return {
        buffer,
        mimeType: contentType.split(';')[0],
        provider: 'Pollinations AI (Gratis)',
        model: c.model
      };
    } catch (err) {
      errs.push(err.message);
    }
  }

  throw new Error(errs.join(' | '));
}

let geminiImageCooldownUntil = 0;

/**
 * Generates an AI image from a text prompt:
 * 1) Tries Gemini Image Generation using configured API key (skipped temporarily if Free Tier limit=0)
 * 2) Auto-falls back to free Pollinations AI Image
 */
export async function generateAIImage(prompt) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    throw new Error('Deskripsi gambar tidak boleh kosong.');
  }

  const config = getConfig();
  const apiKey = (config.geminiApiKey || '').trim();
  const errors = [];

  if (apiKey && Date.now() > geminiImageCooldownUntil) {
    try {
      return await generateWithGeminiImage(cleanPrompt, apiKey);
    } catch (err) {
      errors.push(`Gemini Image: ${err.message}`);
      if (/limit:\s*0|free tier/i.test(err.message)) {
        geminiImageCooldownUntil = Date.now() + 6 * 60 * 60 * 1000; // 6 hours
      }
    }
  }

  try {
    return await generateWithPollinationsImage(cleanPrompt);
  } catch (err) {
    errors.push(`Pollinations Image: ${err.message}`);
  }

  throw new Error(`Gagal membuat gambar AI (${errors.join(' ; ')})`);
}
