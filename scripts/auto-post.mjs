import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

// ================= 1. 站点配置 =================
const SITE_DOMAIN = ['www', 'gangsao', 'com'].join('.');
const FEED_BASE_URL = 'https://' + SITE_DOMAIN + '/feed';
const PUBLIC_IMAGE_PREFIX = '/images/posts/';
const AUTO_GIT_PUSH = true;
const GIT_BRANCH = 'main';

const ROOT_DIR = process.cwd();
const TITLES_FILE = path.join(ROOT_DIR, 'scripts', 'titles.json');
const IMAGE_PROMPTS_FILE = path.join(ROOT_DIR, 'scripts', 'image-prompts.md');
const BACKUP_DIR = path.join(ROOT_DIR, 'generated-posts');
const IMAGE_DIR = path.join(ROOT_DIR, 'client', 'public', 'images', 'posts');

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

const TEMPLATE_MARKERS = [
  'seo-friendly-kebab-case-slug',
  'keyword-first optimized english title',
  'keyword-first article title here',
  'full ~1500-word markdown body',
  'full ~1,500-word markdown body',
];

fs.mkdirSync(BACKUP_DIR, { recursive: true });
fs.mkdirSync(IMAGE_DIR, { recursive: true });
fs.mkdirSync(path.dirname(TITLES_FILE), { recursive: true });

// ================= 2. 自动读取本地 .env（Rin 鉴权密钥仅存本地） =================
function loadLocalEnv() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf-8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key && !process.env[key]) {
      process.env[key] = val;
    }
  }
}

function isTaskPending(item) {
  if (!item) return false;
  if (item.published === true) return false;
  if (item.published === false) return true;
  return !item.title || !item.title.trim();
}

function stripTrailingSlashes(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

function sanitizeSlug(name, fallbackTitle) {
  const base = String(name || fallbackTitle || '')
    .toLowerCase()
    .replace(/\.md$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return base || `bamboo-decking-${Date.now()}`;
}

function stripJpegExif(buffer) {
  if (buffer.length < 2 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return buffer;
  const chunks = [buffer.subarray(0, 2)];
  let offset = 2;
  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) {
      chunks.push(buffer.subarray(offset));
      break;
    }
    const marker = buffer[offset + 1];
    if (marker === 0xda || marker === 0xd9) {
      chunks.push(buffer.subarray(offset));
      break;
    }
    const segmentLength = buffer.readUInt16BE(offset + 2);
    const nextOffset = offset + 2 + segmentLength;
    if (marker !== 0xe1) chunks.push(buffer.subarray(offset, nextOffset));
    offset = nextOffset;
  }
  return Buffer.concat(chunks);
}

function repairCorruptedSymbols(text) {
  if (!text) return '';
  return String(text)
    .replace(/(\d+(?:\.\d+)?)\uFFFD+([CF]\b)/g, '$1°$2')
    .replace(/\uFFFD+(\d+(?:\.\d+)?\s*(?:°[CF]|mm|cm|%|kg\/m3|lbf|PSI))/gi, '±$1')
    .replace(/(\d+(?:\.\d+)?)\uFFFD+C(\d+(?:\.\d+)?)/g, '$1 to $2')
    .replace(/(\d+(?:\.\d+)?)\uFFFD+(\d+(?:\.\d+)?)/g, '$1 to $2')
    .replace(/([a-zA-Z])\uFFFD+([a-zA-Z])/g, '$1—$2')
    .replace(/\uFFFD+/g, '');
}

function sanitizeMarkdown(md) {
  return repairCorruptedSymbols(md)
    .replace(/\r\n/g, '\n')
    .replace(/^#\s+.*$/m, '')
    .replace(/^####+\s+(.+)$/gm, '**$1**')
    .replace(/\s*\[\d+(?:\s*,\s*\d+)*\]/g, '')
    .replace(/\s*【\d+】/g, '')
    .replace(/~~/g, '')
    .replace(/(\d)\s*[~～]\s*(\d)/g, '$1 to $2')
    .replace(/[~～]\s*(\d)/g, 'about $1')
    .replace(/[~～]/g, '-')
    .replace(/\bultimate guide\b/gi, 'complete technical breakdown')
    .replace(/\bin the world of\b/gi, 'across')
    .replace(/\btoday's\b/gi, 'modern')
    .replace(/\bin conclusion,?\s*/gi, '')
    .replace(/\belevate\b/gi, 'improve')
    .replace(/\btransform\b/gi, 'upgrade')
    .trim();
}

function normalizeTags(rawTags) {
  const existingMap = new Map();
  for (const tag of EXISTING_TAGS) {
    const key = tag.toLowerCase();
    if (!existingMap.has(key)) existingMap.set(key, tag);
  }
  const list = Array.isArray(rawTags)
    ? rawTags
    : String(rawTags || '').replace(/^[|]$/g, '').split(/[,，;\r\n]+/);

  const result = [];
  const seen = new Set();
  for (const item of list) {
    const clean = String(item || '')
      .replace(/^[-*•#]+\s*/, '')
      .replace(/^["'`]+|["'`]+$/g, '')
      .trim();
    if (!clean || /^(?:none|n\/a|null)$/i.test(clean)) continue;
    const normalized = existingMap.get(clean.toLowerCase()) || clean;
    const dedupKey = normalized.toLowerCase();
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      result.push(normalized);
    }
  }
  return result.length > 0 ? result.slice(0, 5) : ['Bamboo Decking'];
}

function createPlaceholderImage(imageFilename) {
  const placeholderMatch = fs.readdirSync(IMAGE_DIR).find((f) => /^placeholder\.jpe?g$/i.test(f));
  if (!placeholderMatch) {
    throw new Error(`未在 ${IMAGE_DIR} 找到 placeholder.jpg，终止发布。`);
  }
  const destPath = path.join(IMAGE_DIR, imageFilename);
  const cleanBuf = stripJpegExif(fs.readFileSync(path.join(IMAGE_DIR, placeholderMatch)));
  fs.writeFileSync(destPath, cleanBuf);
  const now = new Date();
  fs.utimesSync(destPath, now, now);
  console.log(`[占位封面] ${placeholderMatch} -> client/public/images/posts/${imageFilename}`);
}

function cleanSingleLine(val) {
  return String(val || '')
    .replace(/^```[a-z]*\s*/i, '')
    .replace(/\s*```$/g, '')
    .replace(/^["'“”`]+|["'“”`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function containsTemplateMarker(text) {
  const lower = String(text || '').toLowerCase();
  return TEMPLATE_MARKERS.some((marker) => lower.includes(marker));
}

// ================= 3. 调用公共网页版 Gemini 客户端与解析 =================
async function requestGeminiWeb(prompt, requiredMarker = '[[BODY]]') {
  const { requestGeminiWeb: sharedRequest } = await import('file:///D:/gemini-auto-polish/gemini-web-client.mjs');
  return await sharedRequest(prompt, requiredMarker, process.cwd());
}

function extractJsonObjectFallback(rawText) {
  let text = String(rawText || '').trim();
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && (fenceMatch[1].includes('"content"') || fenceMatch[1].includes('"body"'))) {
    text = fenceMatch[1].trim();
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const candidate = text.slice(firstBrace, lastBrace + 1);
      if (!containsTemplateMarker(candidate)) {
        return JSON.parse(candidate);
      }
    } catch (_) {}
  }

  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else {
        if (ch === '"') inString = true;
        else if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            const candidate = text.slice(i, j + 1);
            if ((candidate.includes('"content"') || candidate.includes('"body"')) && candidate.includes('"title"')) {
              try {
                return JSON.parse(candidate);
              } catch (_) {}
            }
            break;
          }
        }
      }
    }
  }

  throw new Error('无法从回复中解析出有效正文内容');
}

function parseArticleResponse(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^\s*```(?:markdown|md|text|txt)?\s*\r?\n/i, '')
    .replace(/\r?\n```\s*$/g, '')
    .trim();

  // 主格式 [[KEY]]，同时兼容被 Markdown 吞字后的 =KEY= / ===KEY=== / @@KEY@@
  const headerRegex =
    /^[ \t]*(?:#+\s*)?(?:\*\*|__)?(?:\[\[|={1,3}|@@)\s*(TITLE|SLUG|SUMMARY|TAGS|IMAGE_PROMPT|BODY|CONTENT|END)\s*(?:\]\]|={1,3}|@@)(?:\*\*|__)?[ \t]*(.*)$/gim;

  const matches = [...cleaned.matchAll(headerRegex)];
  if (matches.length > 0) {
    const sections = {};
    for (let i = 0; i < matches.length; i++) {
      const key = matches[i][1].toUpperCase();
      if (key === 'END') break;
      const inlineVal = (matches[i][2] || '').trim();
      const contentStart = matches[i].index + matches[i][0].length;
      const contentEnd = i + 1 < matches.length ? matches[i + 1].index : cleaned.length;
      const blockVal = cleaned.slice(contentStart, contentEnd).trim();
      sections[key] = [inlineVal, blockVal].filter(Boolean).join('\n').trim();
    }

    const bodyText = (sections.BODY || sections.CONTENT || '')
      .replace(/\r?\n```\s*$/g, '')
      .trim();

    if (sections.TITLE && bodyText) {
      return {
        title: cleanSingleLine(sections.TITLE),
        slug: cleanSingleLine(sections.SLUG || ''),
        summary: cleanSingleLine(sections.SUMMARY || ''),
        tags: sections.TAGS || '',
        imagePrompt: cleanSingleLine(sections.IMAGE_PROMPT || ''),
        content: bodyText,
      };
    }
  }

  // 兜底兼容：若模型偶发仍输出 JSON，自动解析
  const obj = extractJsonObjectFallback(cleaned);
  return {
    title: cleanSingleLine(obj.title),
    slug: cleanSingleLine(obj.slug || ''),
    summary: cleanSingleLine(obj.summary || obj.description || ''),
    tags: obj.tags || '',
    imagePrompt: cleanSingleLine(obj.imagePrompt || ''),
    content: String(obj.content || obj.body || '').trim(),
  };
}

// ================= 4. 构建写作提示词 =================
function buildPrompt(seedTopic, existingTitles) {
  const topicRule = seedTopic
    ? `Target Topic: "${seedTopic}". Refine the title so the core keywords appear at the very beginning.`
    : `Choose a practical, high-intent commercial or contractor topic about outdoor bamboo decking, thermo-treated strand-woven bamboo vs. composite/hardwood decking, hidden fasteners, joists, or climate durability for ${SITE_DOMAIN}. Avoid duplicating existing titles: [${existingTitles.slice(-25).join(' | ')}]. Place core keywords at the very beginning of the title.`;

  return `
You are an experienced building-materials editor and outdoor decking specialist writing a thorough, ~1,500-word English blog post for ${SITE_DOMAIN}.

${topicRule}

Editorial Guidelines:
1. GEO Structure: Start each section with a clear conclusion-first takeaway, include concrete specifications, and add 1 to 2 structured Markdown comparison or specification tables.
2. No Visible Outline: Plan your structure internally and start directly with the article body.
3. Clean References: Omit inline citation markers such as [1], [2], [source], or footnotes.
4. Heading Hierarchy: Avoid H1 (#) and H4 (####) inside the body. Use only H2 (##) and concise H3 (###) headings (under 50 characters).
5. Numeric Ranges: Avoid the tilde symbol (~) anywhere; write ranges with "to" (for example, "15 to 20 years").
6. Tone & Word Choice: Keep the writing concrete and factual without math formulas or clichés ("ultimate guide", "elevate", "transform", "today's", "in the world of", "in conclusion").
7. Tags: Choose 3 to 5 relevant tags, preferring exact spelling from this existing list: ${EXISTING_TAGS.join(', ')}. Avoid duplicate case or hyphen variants.
8. Cover Image Prompt: Write one single-line English prompt for a 16:9 widescreen architectural cover photograph matching the post (subtle relevant brand text or sample board allowed). Do not embed images inside the body.

Output Format:
Reply in plain text using the exact section markers below (do not use JSON):

[[TITLE]]
Keyword-first article title here
[[SLUG]]
seo-friendly-kebab-case-slug
[[SUMMARY]]
Concise 1 to 2 sentence meta description under 160 characters
[[TAGS]]
Bamboo Decking, Outdoor Architecture, Deck Materials
[[IMAGE_PROMPT]]
Single-line detailed English 16:9 widescreen architectural cover photograph prompt
[[BODY]]
Full ~1,500-word Markdown article body here (no H1, no inline images, no tildes, with Markdown comparison tables)
[[END]]
`.trim();
}

// ================= 5. 发布到 Rin 后端 =================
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
      throw new Error(`Rin 登录失败 HTTP ${loginRes.status}: ${txt.slice(0, 200)}`);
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
      const token = body?.token || body?.data?.token;
      if (token) headers.Authorization = `Bearer ${token}`;
    } catch (_) {}
    if (!headers.Cookie && !headers.Authorization) {
      throw new Error('Rin 登录成功但未返回 Cookie 或 Token');
    }
    return headers;
  }

  const headers = { 'Content-Type': 'application/json' };
  if (process.env.RIN_COOKIE) {
    headers.Cookie = process.env.RIN_COOKIE;
    return headers;
  }
  if (process.env.RIN_TOKEN) {
    headers.Authorization = `Bearer ${process.env.RIN_TOKEN}`;
    return headers;
  }
  throw new Error('未配置 Rin 鉴权信息，请在 D:\\网站gangsao\\.env 中填入 RIN_API_URL 及账号/Token。');
}

async function publishToRin(article, coverUrl) {
  const apiBase = stripTrailingSlashes(process.env.RIN_API_URL || '');
  if (!apiBase) {
    throw new Error('未配置 RIN_API_URL，请先在 D:\\网站gangsao\\.env 中填写。');
  }
  const feedPath = process.env.RIN_FEED_PATH || '/feed';
  const authHeaders = await getRinAuthHeaders(apiBase);

  const contentToPublish = coverUrl ? `![](${coverUrl})\n\n${article.content}` : article.content;
  const payload = {
    title: article.title,
    content: contentToPublish,
    summary: article.summary,
    tags: article.tags,
    draft: false,
    listed: true,
    createdAt: new Date().toISOString(),
    ...(coverUrl ? { avatar: coverUrl } : {}),
  };

  const res = await fetch(apiBase + feedPath, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Rin 发布失败 HTTP ${res.status}: ${text.slice(0, 300)}`);

  let data = {};
  try {
    data = JSON.parse(text);
  } catch (_) {}
  const postId = data?.insertedId || data?.id || data?.data?.id || data?.data?.insertedId;
  if (!postId) throw new Error(`文章已提交但未解析到新文章 ID: ${text.slice(0, 300)}`);

  return {
    slugUrl: `${FEED_BASE_URL}/${postId}`,
    contentToPublish,
  };
}

function pushToGitHub(slug) {
  try {
    console.log('[Git] 正在提交并推送到 GitHub...');
    execSync('git add .', { stdio: 'inherit' });
    const status = execSync('git status --porcelain', { encoding: 'utf8' }).trim();
    if (status) execSync(`git commit -m "chore(blog): auto publish ${slug}"`, { stdio: 'inherit' });
    execSync(`git pull --rebase origin ${GIT_BRANCH}`, {
      stdio: 'inherit',
      timeout: 60000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' },
    });
    execSync(`git push origin ${GIT_BRANCH}`, {
      stdio: 'inherit',
      timeout: 60000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    console.log('[Git] 推送成功！');
  } catch (err) {
    console.error('[Git] 自动推送失败，可稍后手动推送：', err.message);
  }
}

// ================= 6. 主流程 =================
async function main() {
  loadLocalEnv();

  let items = fs.existsSync(TITLES_FILE) ? JSON.parse(fs.readFileSync(TITLES_FILE, 'utf-8')) : [];
  let targetIndex = items.findIndex(isTaskPending);
  let seedTopic = '';

  if (targetIndex !== -1) {
    seedTopic = (items[targetIndex].topic || items[targetIndex].title || '').trim();
  } else {
    items.push({ topic: '', title: '', published: false });
    targetIndex = items.length - 1;
  }

  const existingTitles = items
    .filter((i) => !isTaskPending(i) && (i.title || i.topic))
    .map((i) => (i.title || i.topic).trim());

  console.log(`[准备生成] ${SITE_DOMAIN} | 选题: ${seedTopic || '队列已空，自动拟定新选题'}`);
  const prompt = buildPrompt(seedTopic, existingTitles);

  let parsed = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      console.log(`[网页版 Gemini] 第 ${attempt}/2 次尝试...`);
      const rawText = await requestGeminiWeb(prompt, '[[BODY]]');
      const obj = parseArticleResponse(rawText);
      if (!obj.title || !obj.content || obj.content.trim().length < 500) {
        throw new Error(`返回内容缺少标题/正文或正文过短（实际长度: ${String(obj.content || '').trim().length}）`);
      }
      if (containsTemplateMarker(`${obj.title}\n${obj.slug}\n${obj.content}`)) {
        throw new Error('检测到模板占位词');
      }
      parsed = obj;
      break;
    } catch (err) {
      console.warn(`[网页版 Gemini] 第 ${attempt} 次失败: ${err.message}`);
      if (err.code === 'PREFLIGHT_FAILED' || err.code === 'QUOTA_LIMIT') {
        throw err;
      }
    }
  }
  if (!parsed) throw new Error('网页版 Gemini 生成失败，终止发布。');

  const finalTitle = repairCorruptedSymbols(parsed.title.trim());
  const finalSummary = repairCorruptedSymbols((parsed.summary || finalTitle).trim());
  const finalContent = sanitizeMarkdown(parsed.content);
  const finalTags = normalizeTags(parsed.tags);

  let slug = sanitizeSlug(parsed.slug, finalTitle);
  let counter = 2;
  while (fs.existsSync(path.join(BACKUP_DIR, `${slug}.md`))) {
    slug = `${sanitizeSlug(parsed.slug, finalTitle)}-${counter}`;
    counter++;
  }

  const filename = `${slug}.md`;
  const imageFilename = `${slug}.jpg`;
  const localRelPath = `client/public/images/posts/${imageFilename}`;
  let imagePrompt = repairCorruptedSymbols(String(parsed.imagePrompt || '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim());
  if (!imagePrompt) {
    imagePrompt = `Wide-angle 16:9 architectural photograph of ${finalTitle}, outdoor strand-woven bamboo decking, warm natural daylight, photorealistic`;
  }
  if (!imagePrompt.toLowerCase().includes('16:9')) {
    imagePrompt += ', 16:9 widescreen aspect ratio';
  }

  createPlaceholderImage(imageFilename);

  const coverUrl = 'https://' + SITE_DOMAIN + PUBLIC_IMAGE_PREFIX + imageFilename;

  const { slugUrl, contentToPublish } = await publishToRin(
    { title: finalTitle, summary: finalSummary, tags: finalTags, content: finalContent },
    coverUrl
  );
  console.log(`[Rin 发布成功] ${slugUrl}`);

  const nowIso = new Date().toISOString();
  const usedModel = 'gemini-web-account';

  const backupPath = path.join(BACKUP_DIR, filename);
  const backupContent = [
    '---',
    `title: ${JSON.stringify(finalTitle)}`,
    `slug: "${slug}"`,
    `url: "${slugUrl}"`,
    `image: "${localRelPath}"`,
    `coverUrl: "${coverUrl}"`,
    'imageSource: "placeholder.jpg"',
    `model: "${usedModel}"`,
    `date: "${nowIso}"`,
    '---',
    '',
    contentToPublish,
    '',
  ].join('\n');
  fs.writeFileSync(backupPath, backupContent, 'utf-8');

  if (!fs.existsSync(IMAGE_PROMPTS_FILE)) {
    fs.writeFileSync(
      IMAGE_PROMPTS_FILE,
      `# Cover Image Prompts (${SITE_DOMAIN})\n\n> Aspect Ratio: **16:9** (1 cover image per post). Local Directory: \`client/public/images/posts/\`.\n\n`,
      'utf-8'
    );
  }
  const dateStr = nowIso.slice(0, 10);
  const promptEntry = [
    `## ${dateStr} - ${finalTitle}`,
    '',
    `- **Slug**: \`${slug}\``,
    `- **Post URL**: ${slugUrl}`,
    `- **Image Name**: \`${imageFilename}\``,
    `- **Local Path**: \`${localRelPath}\``,
    `- **Cover URL**: ${coverUrl}`,
    '- **Image Source**: `placeholder.jpg`',
    '- **Aspect Ratio**: `16:9`',
    '- **Prompt (EN)**:',
    `  > ${imagePrompt}`,
    '',
    '---',
    '',
  ].join('\n');
  fs.appendFileSync(IMAGE_PROMPTS_FILE, promptEntry, 'utf-8');

  items[targetIndex] = {
    topic: seedTopic || finalTitle,
    title: finalTitle,
    slug: slugUrl,
    filename,
    image: imageFilename,
    coverUrl,
    imageSource: 'placeholder.jpg',
    published: true,
    model: usedModel,
    publishedAt: nowIso,
  };
  fs.writeFileSync(TITLES_FILE, JSON.stringify(items, null, 2) + '\n', 'utf-8');
  console.log('[队列已更新] scripts/titles.json 已标记 published: true');

  if (AUTO_GIT_PUSH) pushToGitHub(slug);
}

main().catch((err) => {
  console.error('自动发布任务失败:', err);
  process.exit(1);
});
