import sharp from 'sharp';
import { GoogleGenAI } from '@google/genai';
import { getConfig } from './config.js';

const GEMINI_IMAGE_MODELS = [
  'gemini-3.1-flash-lite-image',
  'gemini-nano-banana-2.1',
  'gemini-3-pro-image'
];

const CLOUDFLARE_EDIT_MODELS = [
  '@cf/black-forest-labs/flux-2-klein-9b',
  '@cf/black-forest-labs/flux-2-klein-4b',
  '@cf/black-forest-labs/flux-2-dev'
];

const CLOUDFLARE_GEN_MODELS = [
  '@cf/black-forest-labs/flux-2-klein-4b',
  '@cf/black-forest-labs/flux-1-schnell'
];

let geminiImageCooldownUntil = 0;

/**
 * Detects if a chat message WITH an image (sent or replied) is asking to EDIT the image.
 * Examples:
 * - ".edit ubah bajunya jadi warna putih"
 * - "ai ubah bajunya jadi warna putih"
 * - "ai ganti background jadi pantai sunset"
 * - "ai jadikan foto ini gaya anime"
 * - "ai tambahkan kacamata hitam"
 */
export function parseImageEditCommand(rawText = '', cleanedQuestion = '', hasImage = false) {
  const raw = String(rawText || '').trim();
  const q = String(cleanedQuestion || raw).trim();

  // Direct `.edit` / `!edit` / `/edit` command
  const directMatch =
    raw.match(/^[.!/](?:edit|editfoto|editgambar|ubahfoto|gantifoto)\b[\s:,-]*([\s\S]*)$/i) ||
    q.match(/^[.!/](?:edit|editfoto|editgambar|ubahfoto|gantifoto)\b[\s:,-]*([\s\S]*)$/i);
  if (directMatch) {
    return {
      isImageEdit: true,
      instruction: (directMatch[1] || '').trim()
    };
  }

  if (!hasImage) {
    return { isImageEdit: false, instruction: '' };
  }

  // Exclude sticker / save / delete / pure reading questions
  if (
    /\b(stik?ker|sticker|save|simpan|hapus\s+catatan|delete|list|daftar)\b/i.test(q) ||
    /^(?:apa|siapa|jelaskan|baca|bacakan|salin|artikan|terjemahkan|hitung)\b/i.test(q)
  ) {
    return { isImageEdit: false, instruction: '' };
  }

  // Natural Indonesian / English image-editing phrasing when a photo is attached or replied to
  const editIntentRegex =
    /\b(ubah(?:kan|lah)?|ganti(?:kan|lah)?|edit(?:kan|in)?|rubah(?:kan)?|jadi(?:kan|in)|bikin\s+jadi|buat\s+jadi|tambah(?:kan|in)|kasih|pakaikan|pakein|hapus(?:kan)?\s+(?:background|latar|orang|objek|tulisan|teks|watermark)|hilangkan|warnai|berubah\s+jadi|change\s+the|replace\s+the|make\s+it|turn\s+(?:this|it)\s+into)\b/i;

  if (editIntentRegex.test(q) && q.length >= 4) {
    const cleanInst = q
      .replace(/^(?:tolong\s+|bantu\s+|coba\s+|minta\s+)+/i, '')
      .replace(/\s+(?:dong|ya|yah|deh|nih|plis|please)$/i, '')
      .trim();
    return {
      isImageEdit: true,
      instruction: cleanInst || q
    };
  }

  return { isImageEdit: false, instruction: '' };
}

/**
 * Detects if a chat message is asking the bot to generate a NEW AI image from text.
 */
export function parseImageGenCommand(rawText = '', cleanedQuestion = '') {
  const raw = String(rawText || '').trim();
  const q = String(cleanedQuestion || raw).trim();

  if (
    /\b(stik?ker|sticker|save|simpan|hapus|delete|list|daftar|kirim\s+ulang|kirim\s+file)\b/i.test(q)
  ) {
    return { isImageGen: false, prompt: '' };
  }

  const directMatch =
    raw.match(/^[.!/](?:gambar|img|image|imagine|draw|lukis)\b[\s:,-]*(.*)$/i) ||
    q.match(/^[.!/](?:gambar|img|image|imagine|draw|lukis)\b[\s:,-]*(.*)$/i);
  if (directMatch) {
    return {
      isImageGen: true,
      prompt: (directMatch[1] || '').trim()
    };
  }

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

/**
 * Calls Cloudflare Workers AI FLUX.2 for instruction-based Image Editing (`input_image_0`)
 */
async function editWithCloudflareFlux(imageBuffer, instruction, accountId, apiToken) {
  // Normalize image to PNG <= 768px with dimensions divisible by 16 for optimal FLUX.2 speed & quality
  const meta = await sharp(imageBuffer).metadata();
  const origW = meta.width || 512;
  const origH = meta.height || 512;
  const maxDim = 768;
  const scale = Math.min(1, maxDim / Math.max(origW, origH));
  const targetW = Math.max(256, Math.round((origW * scale) / 16) * 16);
  const targetH = Math.max(256, Math.round((origH * scale) / 16) * 16);

  const normalizedPng = await sharp(imageBuffer)
    .rotate()
    .resize(targetW, targetH, { fit: 'inside' })
    .png()
    .toBuffer();

  const finalMeta = await sharp(normalizedPng).metadata();
  const outW = Math.max(256, Math.round((finalMeta.width || targetW) / 16) * 16);
  const outH = Math.max(256, Math.round((finalMeta.height || targetH) / 16) * 16);

  const fullPrompt = `Edit this photo accurately according to this instruction while preserving the subject's face, identity, pose, and all unchanged details naturally: ${instruction}`;

  const errors = [];
  for (const model of CLOUDFLARE_EDIT_MODELS) {
    try {
      const form = new FormData();
      form.append('prompt', fullPrompt);
      form.append('input_image_0', new Blob([normalizedPng], { type: 'image/png' }), 'input.png');
      form.append('width', String(outW));
      form.append('height', String(outH));

      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiToken}` },
          body: form,
          signal: AbortSignal.timeout(75000)
        }
      );

      if (!res.ok) {
        const errTxt = (await res.text().catch(() => '')).slice(0, 220);
        errors.push(`${model} HTTP ${res.status}: ${errTxt}`);
        continue;
      }

      const ct = res.headers.get('content-type') || '';
      if (ct.includes('json')) {
        const data = await res.json();
        const b64 = data?.result?.image;
        if (b64) {
          return {
            buffer: Buffer.from(b64, 'base64'),
            mimeType: 'image/jpeg',
            provider: 'Cloudflare Workers AI',
            model: model.split('/').pop()
          };
        }
        errors.push(`${model}: JSON tanpa data gambar`);
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 2048) {
          return {
            buffer: buf,
            mimeType: ct.split(';')[0] || 'image/jpeg',
            provider: 'Cloudflare Workers AI',
            model: model.split('/').pop()
          };
        }
      }
    } catch (err) {
      errors.push(`${model}: ${err.message}`);
    }
  }

  throw new Error(errors.join(' | '));
}

/**
 * Calls Cloudflare Workers AI for Text-to-Image (FLUX.2 Klein / FLUX-1 Schnell)
 */
async function generateWithCloudflareFlux(prompt, accountId, apiToken) {
  const errors = [];
  for (const model of CLOUDFLARE_GEN_MODELS) {
    try {
      const isFlux2 = model.includes('flux-2');
      let res;
      if (isFlux2) {
        const form = new FormData();
        form.append('prompt', prompt);
        form.append('width', '768');
        form.append('height', '768');
        res = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiToken}` },
            body: form,
            signal: AbortSignal.timeout(60000)
          }
        );
      } else {
        res = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiToken}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ prompt, steps: 4 }),
            signal: AbortSignal.timeout(60000)
          }
        );
      }

      if (!res.ok) {
        errors.push(`${model} HTTP ${res.status}`);
        continue;
      }

      const ct = res.headers.get('content-type') || '';
      if (ct.includes('json')) {
        const data = await res.json();
        const b64 = data?.result?.image;
        if (b64) {
          return {
            buffer: Buffer.from(b64, 'base64'),
            mimeType: 'image/jpeg',
            provider: 'Cloudflare Workers AI',
            model: model.split('/').pop()
          };
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 2048) {
          return {
            buffer: buf,
            mimeType: ct.split(';')[0] || 'image/jpeg',
            provider: 'Cloudflare Workers AI',
            model: model.split('/').pop()
          };
        }
      }
    } catch (err) {
      errors.push(`${model}: ${err.message}`);
    }
  }
  throw new Error(errors.join(' | '));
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
  return null;
}

async function generateWithGeminiImage(prompt, apiKey, imageBuffer = null, imageMimeType = 'image/jpeg') {
  const ai = new GoogleGenAI({ apiKey });
  const errors = [];

  const inputPayload = imageBuffer
    ? [
        { type: 'text', text: prompt },
        { type: 'image', data: imageBuffer.toString('base64'), mime_type: imageMimeType }
      ]
    : prompt;

  for (const model of GEMINI_IMAGE_MODELS) {
    try {
      const interaction = await ai.interactions.create({
        model,
        response_modalities: ['image'],
        input: inputPayload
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

/**
 * Edits an input photo according to natural language instructions
 * Priority: Cloudflare Workers AI FLUX.2 -> Gemini Image (if Paid Tier)
 */
export async function editAIImage(imageBuffer, imageMimeType, instruction) {
  if (!imageBuffer || !Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw new Error('Foto yang ingin diedit tidak ditemukan.');
  }
  const cleanInstruction = String(instruction || '').trim();
  if (!cleanInstruction) {
    throw new Error('Tulis instruksi edit fotonya (contoh: `ai ubah bajunya jadi warna putih`).');
  }

  const config = getConfig();
  const cfAcc = (config.cloudflareAccountId || '').trim();
  const cfTok = (config.cloudflareApiToken || '').trim();
  const geminiKey = (config.geminiApiKey || '').trim();
  const errors = [];

  if (cfAcc && cfTok) {
    try {
      return await editWithCloudflareFlux(imageBuffer, cleanInstruction, cfAcc, cfTok);
    } catch (err) {
      errors.push(`Cloudflare AI: ${err.message}`);
    }
  } else {
    errors.push('Cloudflare Workers AI belum dikonfigurasi.');
  }

  if (geminiKey && Date.now() > geminiImageCooldownUntil) {
    try {
      return await generateWithGeminiImage(cleanInstruction, geminiKey, imageBuffer, imageMimeType);
    } catch (err) {
      errors.push(`Gemini Image: ${err.message}`);
      if (/limit:\s*0|free tier/i.test(err.message)) {
        geminiImageCooldownUntil = Date.now() + 6 * 60 * 60 * 1000;
      }
    }
  }

  throw new Error(`Gagal mengedit foto AI (${errors.join(' ; ')})`);
}

/**
 * Generates a new AI image from text prompt
 * Priority: Cloudflare Workers AI FLUX.2 -> Gemini Image -> Free Pollinations AI
 */
export async function generateAIImage(prompt) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    throw new Error('Deskripsi gambar tidak boleh kosong.');
  }

  const config = getConfig();
  const cfAcc = (config.cloudflareAccountId || '').trim();
  const cfTok = (config.cloudflareApiToken || '').trim();
  const geminiKey = (config.geminiApiKey || '').trim();
  const errors = [];

  if (cfAcc && cfTok) {
    try {
      return await generateWithCloudflareFlux(cleanPrompt, cfAcc, cfTok);
    } catch (err) {
      errors.push(`Cloudflare AI: ${err.message}`);
    }
  }

  if (geminiKey && Date.now() > geminiImageCooldownUntil) {
    try {
      return await generateWithGeminiImage(cleanPrompt, geminiKey);
    } catch (err) {
      errors.push(`Gemini Image: ${err.message}`);
      if (/limit:\s*0|free tier/i.test(err.message)) {
        geminiImageCooldownUntil = Date.now() + 6 * 60 * 60 * 1000;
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
