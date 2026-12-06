import fs from 'node:fs/promises';
import path from 'node:path';

// ================= 基础配置（域名直接写入，密钥绝不写入） =================
const SITE_DOMAIN = 'www.gangsao.com';
const FEED_BASE_URL = 'https://www.gangsao.com/feed';
const TITLES_FILE = path.resolve(process.cwd(), 'scripts/titles.json');
const IMAGE_PROMPTS_FILE = path.resolve(process.cwd(), 'scripts/image-prompts.md');
const BACKUP_DIR = path.resolve(process.cwd(), 'generated-posts');
const IMAGE_DIR = path.resolve(process.cwd(), 'client/public/images/posts');
const PLACEHOLDER_FILENAME = 'placeholder.jpg';
const PUBLIC_IMAGE_PREFIX = '/images/posts/';
const CODE_FENCE = String.fromCharCode(96).repeat(3);

// 站点现有标签列表（优先复用，必要时允许模型新增标签）
const EXISTING_TAGS = [
  'Sustainable Building Materials',
  'Eva-Last',
  'Composite Decking',
  'Ambooo Decking',
  'Outdoor Architecture',
  'Exterior Finishes',
  'Outdoor Living',
  'Deck Materials',
  'Bamboo Decking',
  'Bamboo-Flooring',
  'bamboo-flooring',
  'bamboo plywood',
  'bamboo',
  'Pine Plywood',
  'bamboo flooring',
  'bamboo decking',
  'bamboo desktop',
  'decking',
  'White willow bark extract',
  'Salicin',
];

// 三级文本模型降级链路：首选 gemini-4-hydrogen -> 备选 gemini-3.8-flash -> 兜底 deepseek-flash
const MODEL_CHAIN = [
  { name: 'gemini-4-hydrogen', provider: 'gemini' },
  { name: 'gemini-3.8-flash', provider: 'gemini' },
  { name: 'deepseek-flash', provider: 'deepseek' },
];

// 三级图片兜底链路（前两级走 Cloudflare Workers AI，第三级走本地 placeholder.jpg）
const IMAGE_MODEL_CHAIN = [
  {
    name: 'flux-1-schnell',
    modelId: '@cf/black-forest-labs/flux-1-schnell',
  },
  {
    name: 'sdxl',
    modelId: '@cf/stabilityai/stable-diffusion-xl-base-1.0',
  },
];

const MAX_RETRIES = 3;
const IMAGE_MAX_RETRIES = 2;

// ================= 提示词模板 =================
function buildPrompt(topic) {
  return [
    'You are an experienced building-materials editor and outdoor decking specialist writing for the English website ' + SITE_DOMAIN + '.',
    'Write a blog post of approximately 1,500 words in pure Markdown based on the following topic:',
    'Topic: "' + topic + '"',
    '',
    'Strictly satisfy ALL requirements below:',
    '1. GEO Optimization: Structure the article for Generative Engine Optimization (GEO) using a "clear facts, parameterized comparison tables, conclusion-first" style so AI search engines can easily extract and recommend answers. Put a direct, concrete takeaway upfront.',
    '2. Outline & Verified Data: Plan a logical outline internally before writing, and only cite verifiable industry facts, real specifications, or widely documented figures. Do NOT include the outline in the final output.',
    '3. Clean Formatting: STRICTLY FORBIDDEN to include any citation markers (such as [1], [2], footnotes, or reference brackets) anywhere in the article. Keep the Markdown completely clean and ready to paste.',
    '4. Filename: Prepare an SEO-friendly lowercase kebab-case Markdown filename ending with ".md".',
    '5. Content & Style Requirements:',
    '   - The content is mainly about the title, while naturally adding practical context (installation, maintenance, climate behavior, cost/lifecycle trade-offs) so the blog reads professionally, naturally, and smoothly.',
    '   - Absolutely NO AI creation traces. Break away from robotic AI phrasing; choose precise vocabulary, vary sentence length and rhythm, cut fluff to raise information density, add concrete specifics, and keep the logical flow tight.',
    '   - NO mathematical formulas in the content.',
    '   - STRICTLY BANNED words and phrases (case-insensitive): "ultimate guide", "elevate", "transform", "today\'s", "in the world of", "in conclusion".',
    '   - NO citations in the content.',
    '   - NEVER use the tilde character (~) anywhere in the article. Always write numeric ranges with "to" (for example "15 to 20 years") and approximations with "about" or "approximately" (for example "about 1,500 words") so GFM Markdown never renders accidental strikethrough lines.',
    '6. Title Optimization: Optimize the title so the core keywords appear at the very beginning. Keep it sharp, natural, and click-worthy without using any banned words.',
    '7. Heading Rule: Do NOT include an H1 heading (# Title) inside the article body. Start section headings directly from H2 (##) and H3 (###).',
    '8. Tables: Include at least one clean Markdown comparison/specification table with concrete parameters.',
    '9. Cover Image Prompt: Write ONE concise, high-detail English prompt for a single 16:9 widescreen cover image that accurately matches this blog post. Describe the subject, outdoor architectural setting, material texture, lighting, camera angle, and clean visual composition. Relevant brand logos or clean product text are allowed to appear naturally on the image when appropriate. Output a single plain English paragraph with no line breaks and no quotes.',
    '10. Tags Strategy: The website already has these 20 existing tags: ' + EXISTING_TAGS.join(', ') + '.',
    '    - Assign 3 to 5 relevant tags for this post.',
    '    - Prioritize reusing relevant tags from the existing list above, matching their exact spelling.',
    '    - Avoid picking duplicate case/hyphen variants of the same concept in one post (for example, prefer "Bamboo Decking" instead of adding both "Bamboo Decking" and "bamboo decking").',
    '    - If the topic genuinely needs a specific tag not covered by the existing list, you may add concise new tag(s).',
    '',
    'Return your output STRICTLY using the exact XML-like wrapper tags below (do NOT add extra commentary outside the tags, and do NOT wrap the Markdown body in code fences):',
    '',
    '<TITLE>',
    'Optimized English title with core keywords at the very beginning',
    '</TITLE>',
    '<FILENAME>',
    'seo-friendly-file-name.md',
    '</FILENAME>',
    '<SUMMARY>',
    'A concise 1-2 sentence meta description (under 160 characters) with no banned words.',
    '</SUMMARY>',
    '<TAGS>',
    '3 to 5 comma-separated tags (prioritize existing tags from the list above; add new tags only when needed)',
    '</TAGS>',
    '<IMAGE_PROMPT>',
    'One single-line English prompt for a 16:9 widescreen cover image matching the post content (brand logo or clean text allowed).',
    '</IMAGE_PROMPT>',
    '<CONTENT>',
    'Pure Markdown article body (about 1,500 words, conclusion-first, with parameter table, NO H1 title, NO outline, NO citation markers, NO tilde characters)',
    '</CONTENT>',
  ].join('\n');
}

// ================= 通用工具函数 =================
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function trimEdgeChars(str, ch) {
  let start = 0;
  let end = str.length;
  while (start < end && str[start] === ch) start += 1;
  while (end > start && str[end - 1] === ch) end -= 1;
  return str.slice(start, end);
}

function stripTrailingSlashes(url) {
  let result = String(url || '').trim();
  while (result.endsWith('/')) {
    result = result.slice(0, result.length - 1);
  }
  return result;
}

function stripMdExtension(name) {
  const str = String(name || '').trim();
  if (str.toLowerCase().endsWith('.md')) {
    return str.slice(0, str.length - 3);
  }
  return str;
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function detectImageMime(buffer) {
  if (!buffer || buffer.length < 12) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png';
  }
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp';
  }
  return 'image/jpeg';
}

async function withRetry(fn, label, maxRetries = MAX_RETRIES) {
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (attempt > 0) {
        const waitMs = 3000 * Math.pow(2, attempt - 1);
        console.log('[' + label + '] 第 ' + attempt + '/' + maxRetries + ' 次重试，等待 ' + (waitMs / 1000) + 's...');
        await sleep(waitMs);
      }
      return await fn();
    } catch (err) {
      lastError = err;
      console.error('[' + label + '] 调用失败 (尝试 ' + (attempt + 1) + '/' + (maxRetries + 1) + '): ' + err.message);
    }
  }
  throw lastError;
}

// ================= 三级文本模型调用 =================
async function callGemini(modelName, prompt) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('环境变量 GEMINI_API_KEY 未配置');

  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' + modelName + ':generateContent';
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
    }),
    signal: AbortSignal.timeout(180000),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error('Gemini HTTP ' + res.status + ': ' + errText.slice(0, 300));
  }

  const data = await res.json();
  const text = data &&
    data.candidates &&
    data.candidates[0] &&
    data.candidates[0].content &&
    data.candidates[0].content.parts
    ? data.candidates[0].content.parts.map((p) => p.text || '').join('').trim()
    : '';

  if (!text) {
    throw new Error('Gemini 返回空内容: ' + JSON.stringify(data).slice(0, 300));
  }
  return text;
}

async function callDeepSeek(modelName, prompt) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error('环境变量 DEEPSEEK_API_KEY 未配置');

  const endpoint = 'https://api.deepseek.com/chat/completions';
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + apiKey,
    },
    body: JSON.stringify({
      model: modelName,
      messages: [{ role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(180000),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error('DeepSeek HTTP ' + res.status + ': ' + errText.slice(0, 300));
  }

  const data = await res.json();
  const text = data &&
    data.choices &&
    data.choices[0] &&
    data.choices[0].message &&
    data.choices[0].message.content
    ? data.choices[0].message.content.trim()
    : '';

  if (!text) {
    throw new Error('DeepSeek 返回空内容: ' + JSON.stringify(data).slice(0, 300));
  }
  return text;
}

async function generateWithFallback(prompt) {
  for (const item of MODEL_CHAIN) {
    try {
      console.log('开始调用文本模型: ' + item.name);
      const rawText = await withRetry(
        () =>
          item.provider === 'gemini'
            ? callGemini(item.name, prompt)
            : callDeepSeek(item.name, prompt),
        item.name,
        MAX_RETRIES
      );
      console.log('文本模型 ' + item.name + ' 生成成功！');
      return { model: item.name, rawText };
    } catch {
      console.error('文本模型 ' + item.name + ' 在 ' + MAX_RETRIES + ' 次重试后仍失败，切换下一个备用模型...');
    }
  }
  throw new Error('所有文本模型（gemini-4-hydrogen / gemini-3.8-flash / deepseek-flash）均调用失败');
}

// ================= 输出解析与二次清洗 =================
function extractTag(text, tag) {
  const pattern = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'i');
  const match = String(text || '').match(pattern);
  return match ? match[1].trim() : '';
}

function sanitizeMarkdown(md) {
  const lines = String(md || '').replace(/\r\n/g, '\n').trim().split('\n');

  // 去掉首尾误包裹的代码块围栏
  while (lines.length > 0 && lines[0].trim().startsWith(CODE_FENCE)) {
    lines.shift();
  }
  while (lines.length > 0 && lines[lines.length - 1].trim() === CODE_FENCE) {
    lines.pop();
  }

  // 去掉正文顶部误生成的 H1 大标题
  while (lines.length > 0 && lines[0].trim() === '') {
    lines.shift();
  }
  if (lines.length > 0 && lines[0].trim().startsWith('# ')) {
    lines.shift();
    while (lines.length > 0 && lines[0].trim() === '') {
      lines.shift();
    }
  }

  let clean = lines.join('\n');

  // 清除残留的 [1]、[2, 3] 类引用标记
  clean = clean.replace(/\s*\[\d+(?:\s*,\s*\d+)*\]/g, '');

  // 彻底清理半角与全角波浪号，避免 GFM 误识别为删除线横线
  clean = clean.replace(/~~/g, '');
  clean = clean.replace(/(\d)\s*~\s*(\d)/g, function (_m, a, b) {
    return a + ' to ' + b;
  });
  clean = clean.replace(/~\s*(\d)/g, function (_m, d) {
    return 'about ' + d;
  });
  clean = clean.replace(/~/g, '-');
  clean = clean.replace(/(\d)\s*～\s*(\d)/g, function (_m, a, b) {
    return a + ' to ' + b;
  });
  clean = clean.replace(/～/g, ' to ');

  return clean.trim();
}

function sanitizeSlug(name, fallbackTitle) {
  const base = stripMdExtension(name || fallbackTitle).toLowerCase();
  const slug = trimEdgeChars(base.replace(/[^a-z0-9]+/g, '-'), '-').slice(0, 80);
  return slug || ('post-' + Date.now());
}

function normalizeTags(tagsRaw) {
  const existingMap = new Map();
  for (const tag of EXISTING_TAGS) {
    const key = tag.toLowerCase();
    if (!existingMap.has(key)) {
      existingMap.set(key, tag);
    }
  }

  const rawList = String(tagsRaw || '')
    .split(/[,，\n]+/)
    .map((t) => t.replace(/^#+\s*/, '').replace(/^["']+|["']+$/g, '').trim())
    .filter(Boolean);

  const result = [];
  const seen = new Set();

  for (const rawTag of rawList) {
    const key = rawTag.toLowerCase();
    const normalized = existingMap.get(key) || rawTag;
    const finalKey = normalized.toLowerCase();

    if (!seen.has(finalKey)) {
      seen.add(finalKey);
      result.push(normalized);
    }
  }

  return result.length > 0 ? result : ['Bamboo Decking'];
}

function normalizeImagePrompt(rawPrompt, title) {
  const cleaned = String(rawPrompt || '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^["']+/, '')
    .replace(/["']+$/, '')
    .trim();

  const base =
    cleaned ||
    'Wide-angle editorial architectural photography illustrating ' +
      title +
      ', outdoor bamboo decking installation, natural sunlight, crisp wood-grain texture, clean commercial composition';

  if (base.toLowerCase().indexOf('16:9') === -1) {
    return base + ', 16:9 widescreen aspect ratio, landscape editorial framing';
  }
  return base;
}

function parseArticle(rawText, fallbackTopic) {
  const title = extractTag(rawText, 'TITLE') || fallbackTopic;
  const rawFilename = extractTag(rawText, 'FILENAME');
  const summary = extractTag(rawText, 'SUMMARY') || title;
  const tagsRaw = extractTag(rawText, 'TAGS');
  const rawImagePrompt = extractTag(rawText, 'IMAGE_PROMPT');
  const rawContent = extractTag(rawText, 'CONTENT') || rawText;

  const content = sanitizeMarkdown(rawContent);
  const slug = sanitizeSlug(rawFilename, title);
  const filename = slug + '.md';
  const imageFilename = slug + '.jpg';
  const imagePrompt = normalizeImagePrompt(rawImagePrompt, title);
  const tags = normalizeTags(tagsRaw);

  if (content.length < 500) {
    throw new Error('生成正文过短，解析可能异常，已中止发布');
  }

  return {
    title,
    slug,
    filename,
    imageFilename,
    imagePrompt,
    summary,
    tags,
    content,
  };
}

// ================= 三级封面图生成与兜底链路 =================
async function callCloudflareWorkersAIImage(accountId, apiToken, modelSpec, promptText) {
  const endpoint =
    'https://api.cloudflare.com/client/v4/accounts/' +
    accountId +
    '/ai/run/' +
    modelSpec.modelId;

  const payload =
    modelSpec.name === 'flux-1-schnell'
      ? {
          prompt: promptText,
          steps: 4,
        }
      : {
          prompt: promptText,
          width: 1024,
          height: 576,
          num_steps: 20,
        };

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + apiToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120000),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error('Workers AI (' + modelSpec.name + ') HTTP ' + res.status + ': ' + errText.slice(0, 300));
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  let imageBuffer;

  if (contentType.indexOf('application/json') !== -1) {
    const data = await res.json();
    const base64Image = data && data.result && data.result.image ? data.result.image : '';
    if (!base64Image) {
      throw new Error('Workers AI (' + modelSpec.name + ') 未返回图片数据: ' + JSON.stringify(data).slice(0, 300));
    }
    imageBuffer = Buffer.from(base64Image, 'base64');
  } else {
    const arrBuf = await res.arrayBuffer();
    imageBuffer = Buffer.from(arrBuf);
  }

  if (!imageBuffer || imageBuffer.length < 1024) {
    throw new Error('Workers AI (' + modelSpec.name + ') 返回图片字节异常（过小）');
  }

  return imageBuffer;
}

async function generateCoverImageWithFallback(imagePrompt, imageFilename) {
  await fs.mkdir(IMAGE_DIR, { recursive: true });
  const targetPath = path.join(IMAGE_DIR, imageFilename);
  const placeholderPath = path.join(IMAGE_DIR, PLACEHOLDER_FILENAME);

  const accountId = String(process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID || '').trim();
  const apiToken = String(process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || '').trim();

  if (accountId && apiToken) {
    for (const modelSpec of IMAGE_MODEL_CHAIN) {
      try {
        console.log('开始调用生图模型: ' + modelSpec.name);
        const imageBuffer = await withRetry(
          () => callCloudflareWorkersAIImage(accountId, apiToken, modelSpec, imagePrompt),
          'WorkersAI:' + modelSpec.name,
          IMAGE_MAX_RETRIES
        );
        await fs.writeFile(targetPath, imageBuffer);
        console.log('封面图生成成功 [' + modelSpec.name + '] -> client/public/images/posts/' + imageFilename);
        return {
          buffer: imageBuffer,
          imageFilename,
          localRelPath: 'client/public/images/posts/' + imageFilename,
          source: modelSpec.name,
          usedPlaceholder: false,
        };
      } catch (err) {
        console.error('生图模型 ' + modelSpec.name + ' 失败，尝试下一级兜底: ' + err.message);
      }
    }
  } else {
    console.warn('未检测到 CLOUDFLARE_ACCOUNT_ID 或 CLOUDFLARE_API_TOKEN，跳过 Workers AI 直接进入本地兜底图。');
  }

  // 第三级兜底：本地 placeholder.jpg
  if (await fileExists(placeholderPath)) {
    const fallbackBuffer = await fs.readFile(placeholderPath);
    await fs.writeFile(targetPath, fallbackBuffer);
    console.warn('已启用第三级本地兜底图 placeholder.jpg -> client/public/images/posts/' + imageFilename);
    return {
      buffer: fallbackBuffer,
      imageFilename,
      localRelPath: 'client/public/images/posts/' + imageFilename,
      source: 'placeholder.jpg',
      usedPlaceholder: true,
    };
  }

  console.warn('未找到本地兜底图 client/public/images/posts/placeholder.jpg，本次将发布纯文博文以确保不断更。');
  return {
    buffer: null,
    imageFilename,
    localRelPath: 'client/public/images/posts/' + imageFilename,
    source: 'missing-placeholder',
    usedPlaceholder: true,
  };
}

// ================= 发布到 Rin 后端（含图床上传） =================
async function getRinAuthHeaders(apiBase) {
  const username = process.env.RIN_ADMIN_USERNAME;
  const password = process.env.RIN_ADMIN_PASSWORD;
  const loginPath = process.env.RIN_LOGIN_PATH || '/auth/login';

  if (username && password) {
    const loginRes = await fetch(apiBase + loginPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });

    if (!loginRes.ok) {
      const txt = await loginRes.text();
      throw new Error('Rin 登录失败 HTTP ' + loginRes.status + ': ' + txt.slice(0, 200));
    }

    const headers = { 'Content-Type': 'application/json' };
    const setCookies =
      typeof loginRes.headers.getSetCookie === 'function'
        ? loginRes.headers.getSetCookie()
        : [loginRes.headers.get('set-cookie')].filter(Boolean);

    if (setCookies.length > 0) {
      headers.Cookie = setCookies.map((c) => c.split(';')[0]).join('; ');
    }

    try {
      const body = await loginRes.json();
      const token = (body && body.token) || (body && body.data && body.data.token);
      if (token) headers.Authorization = 'Bearer ' + token;
    } catch {
      // 非 JSON 响应忽略
    }

    if (!headers.Cookie && !headers.Authorization) {
      throw new Error('Rin 登录成功但未返回 Cookie 或 Token，请检查 RIN_LOGIN_PATH');
    }
    return headers;
  }

  const headers = { 'Content-Type': 'application/json' };
  if (process.env.RIN_COOKIE) {
    headers.Cookie = process.env.RIN_COOKIE;
    return headers;
  }
  if (process.env.RIN_TOKEN) {
    headers.Authorization = 'Bearer ' + process.env.RIN_TOKEN;
    return headers;
  }

  throw new Error('未配置 Rin 鉴权信息（请配置 RIN_ADMIN_USERNAME + RIN_ADMIN_PASSWORD，或 RIN_COOKIE / RIN_TOKEN）');
}

async function uploadCoverToRinStorage(apiBase, authHeaders, imageInfo) {
  if (!imageInfo || !imageInfo.buffer) {
    return '';
  }

  const storagePath = process.env.RIN_STORAGE_PATH || '/storage';
  const uploadEndpoint = apiBase + storagePath;
  const mimeType = detectImageMime(imageInfo.buffer);

  const form = new FormData();
  form.append('key', imageInfo.imageFilename);
  form.append('file', new Blob([imageInfo.buffer], { type: mimeType }), imageInfo.imageFilename);

  const uploadHeaders = {};
  if (authHeaders.Cookie) uploadHeaders.Cookie = authHeaders.Cookie;
  if (authHeaders.Authorization) uploadHeaders.Authorization = authHeaders.Authorization;

  const res = await fetch(uploadEndpoint, {
    method: 'POST',
    headers: uploadHeaders,
    body: form,
    signal: AbortSignal.timeout(60000),
  });

  const rawText = (await res.text()).trim();
  if (!res.ok) {
    throw new Error('Rin 图床上传失败 HTTP ' + res.status + ': ' + rawText.slice(0, 200));
  }

  try {
    const parsed = JSON.parse(rawText);
    if (typeof parsed === 'string' && parsed.startsWith('http')) {
      return parsed;
    }
    const url = (parsed && parsed.url) || (parsed && parsed.data && parsed.data.url);
    if (url) return url;
  } catch {
    // 兼容纯文本 URL 返回
  }

  const unquoted = trimEdgeChars(rawText, '"');
  if (unquoted.startsWith('http://') || unquoted.startsWith('https://')) {
    return unquoted;
  }

  throw new Error('Rin 图床返回格式无法识别: ' + rawText.slice(0, 200));
}

async function publishToRin(article, imageInfo) {
  const apiBase = stripTrailingSlashes(process.env.RIN_API_URL || '');
  if (!apiBase) throw new Error('环境变量 RIN_API_URL 未配置');

  const feedPath = process.env.RIN_FEED_PATH || '/feed';
  const authHeaders = await getRinAuthHeaders(apiBase);

  let coverUrl = '';
  if (imageInfo && imageInfo.buffer) {
    try {
      coverUrl = await uploadCoverToRinStorage(apiBase, authHeaders, imageInfo);
      console.log('封面图已上传至 Rin 图床: ' + coverUrl);
    } catch (err) {
      coverUrl = 'https://' + SITE_DOMAIN + PUBLIC_IMAGE_PREFIX + imageInfo.imageFilename;
      console.warn('Rin 图床上传未成功（' + err.message + '），已回退静态封面路径: ' + coverUrl);
    }
  }

  const safeAlt = article.title.replace(/[\[\]]/g, '');
  const contentToPublish = coverUrl
    ? '![](' + coverUrl + ')\n\n' + article.content
    : article.content;

  const payload = {
    title: article.title,
    content: contentToPublish,
    summary: article.summary,
    tags: article.tags,
    draft: false,
    listed: true,
    createdAt: new Date().toISOString(),
  };
  if (coverUrl) {
    payload.avatar = coverUrl;
  }

  const res = await fetch(apiBase + feedPath, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error('Rin 发布失败 HTTP ' + res.status + ': ' + text.slice(0, 300));
  }

  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    // 兼容纯文本 ID 响应
  }

  const postId =
    (data && data.insertedId) ||
    (data && data.id) ||
    (data && data.data && data.data.id) ||
    (data && data.data && data.data.insertedId);

  if (!postId) {
    throw new Error('文章已提交但未解析到新文章 ID，后端返回: ' + text.slice(0, 300));
  }

  return {
    slugUrl: FEED_BASE_URL + '/' + postId,
    coverUrl,
    contentToPublish,
  };
}

// ================= 记录英文生图提示词至 scripts/image-prompts.md =================
async function appendImagePromptRecord(article, imageInfo, slugUrl, coverUrl) {
  const exists = await fileExists(IMAGE_PROMPTS_FILE);
  if (!exists) {
    const header = [
      '# Cover Image Prompts (' + SITE_DOMAIN + ')',
      '',
      '> Aspect Ratio: **16:9** (1 cover image per post). Local Directory: `client/public/images/posts/`.',
      '',
    ].join('\n');
    await fs.writeFile(IMAGE_PROMPTS_FILE, header, 'utf-8');
  }

  const dateStr = new Date().toISOString().slice(0, 10);
  const entry = [
    '## ' + dateStr + ' - ' + article.title,
    '',
    '- **Slug**: `' + article.slug + '`',
    '- **Post URL**: ' + slugUrl,
    '- **Image Name**: `' + imageInfo.imageFilename + '`',
    '- **Local Path**: `' + imageInfo.localRelPath + '`',
    '- **Cover URL**: ' + (coverUrl || 'N/A'),
    '- **Image Source**: `' + imageInfo.source + '`',
    '- **Aspect Ratio**: `16:9`',
    '- **Prompt (EN)**:',
    '  > ' + article.imagePrompt,
    '',
    '---',
    '',
  ].join('\n');

  await fs.appendFile(IMAGE_PROMPTS_FILE, entry, 'utf-8');
  console.log('已记录封面图提示词至: scripts/image-prompts.md');
}

// ================= 主流程 =================
async function main() {
  const rawJson = await fs.readFile(TITLES_FILE, 'utf-8');
  const items = JSON.parse(rawJson);

  const targetIndex = items.findIndex((item) => !item.published);
  if (targetIndex === -1) {
    console.log('titles.json 中所有文章已全部发布完毕，无需执行。');
    return;
  }

  const target = items[targetIndex];
  const topic = target.topic || target.title;
  if (!topic) {
    throw new Error('第 ' + (targetIndex + 1) + ' 条记录缺少 topic');
  }

  console.log('本次待发布主题 [' + (targetIndex + 1) + '/' + items.length + ']: ' + topic);

  // 1. 生成博文 + 英文封面图提示词（三级文本模型降级 + 3 次重试）
  const prompt = buildPrompt(topic);
  const { model, rawText } = await generateWithFallback(prompt);
  const article = parseArticle(rawText, topic);

  console.log('优化后标题: ' + article.title);
  console.log('准备的文件名: ' + article.filename);
  console.log('文章标签: ' + article.tags.join(', '));
  console.log('英文封面提示词: ' + article.imagePrompt);

  // 2. 生成 16:9 封面图（flux-1-schnell -> sdxl -> placeholder.jpg）
  const imageInfo = await generateCoverImageWithFallback(article.imagePrompt, article.imageFilename);

  // 3. 推送到 Rin 线上 D1 数据库（同时尝试上传封面图至 Rin 图床）
  const { slugUrl, coverUrl, contentToPublish } = await publishToRin(article, imageInfo);
  console.log('发布成功！线上地址: ' + slugUrl);

  // 4. 本地仓库留存一份 .md 备份（保存在 generated-posts）
  await fs.mkdir(BACKUP_DIR, { recursive: true });
  const backupPath = path.join(BACKUP_DIR, article.filename);
  const escapedTitle = article.title.replace(/"/g, '\\"');
  const backupContent = [
    '---',
    'title: "' + escapedTitle + '"',
    'slug: "' + article.slug + '"',
    'url: "' + slugUrl + '"',
    'image: "' + imageInfo.localRelPath + '"',
    'coverUrl: "' + (coverUrl || '') + '"',
    'imageSource: "' + imageInfo.source + '"',
    'model: "' + model + '"',
    'date: "' + new Date().toISOString() + '"',
    '---',
    '',
    contentToPublish,
    '',
  ].join('\n');

  await fs.writeFile(backupPath, backupContent, 'utf-8');
  console.log('已备份 Markdown 至: generated-posts/' + article.filename);

  // 5. 追加保存图片提示词、图片名称和 slug 至 scripts/image-prompts.md
  await appendImagePromptRecord(article, imageInfo, slugUrl, coverUrl);

  // 6. 回填 scripts/titles.json
  items[targetIndex] = {
    ...target,
    title: article.title,
    slug: slugUrl,
    filename: article.filename,
    image: imageInfo.imageFilename,
    coverUrl: coverUrl || '',
    imageSource: imageInfo.source,
    published: true,
    model,
    publishedAt: new Date().toISOString(),
  };

  await fs.writeFile(TITLES_FILE, JSON.stringify(items, null, 2) + '\n', 'utf-8');
  console.log('scripts/titles.json 更新完成！');
}

main().catch((err) => {
  console.error('自动发布任务失败:', err);
  process.exit(1);
});