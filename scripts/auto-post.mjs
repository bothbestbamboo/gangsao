import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawn } from 'node:child_process';
import { chromium } from 'file:///D:/gemini-auto-polish/node_modules/playwright/index.mjs';

// ================= 1. 站点配置 =================
const SITE_DOMAIN = ['www', 'gangsao', 'com'].join('.');
const FEED_BASE_URL = 'https://' + SITE_DOMAIN + '/feed';
const PUBLIC_IMAGE_PREFIX = '/images/posts/';
const AUTO_GIT_PUSH = true;
const GIT_BRANCH = 'main';

const GEMINI_PROFILE_DIR = 'D:\\gemini-auto-polish\\gemini-profile';
const GEMINI_URL = 'https://' + 'gemini.google.com/app';
const DEBUG_DIR = 'D:\\gemini-auto-polish\\logs';
const DEBUG_RAW_PATH = path.join(DEBUG_DIR, 'gangsao-debug-raw.txt');
const DEBUG_PNG_PATH = path.join(DEBUG_DIR, 'gangsao-debug.png');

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
  'Keyword-first optimized English title',
  'Full ~1500-word Markdown body (no H1, no inline images, no tildes',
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
    : String(rawTags || '').split(/[,，\n]+/);

  const result = [];
  const seen = new Set();
  for (const item of list) {
    const clean = String(item || '').replace(/^#+\s*/, '').replace(/^["']+|["']+$/g, '').trim();
    if (!clean) continue;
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

function containsTemplateMarker(text) {
  const str = String(text || '');
  return TEMPLATE_MARKERS.some((marker) => str.includes(marker));
}

function sliceAfterPrompt(bodyText) {
  const text = String(bodyText || '');
  const anchor = 'Full ~1500-word Markdown body (no H1, no inline images, no tildes';
  const idx = text.lastIndexOf(anchor);
  if (idx === -1) return text;
  const closeIdx = text.indexOf('}', idx);
  return (closeIdx !== -1 ? text.slice(closeIdx + 1) : text.slice(idx + anchor.length)).trim();
}

async function saveDebugSnapshot(page, note) {
  try {
    fs.mkdirSync(DEBUG_DIR, { recursive: true });
    const url = page ? page.url() : '';
    const bodyText = page ? await page.locator('body').innerText().catch(() => '') : '';
    const dump = [
      `Time: ${new Date().toISOString()}`,
      `Note: ${note}`,
      `URL: ${url}`,
      '================ BODY TEXT ================',
      bodyText,
    ].join('\n');
    fs.writeFileSync(DEBUG_RAW_PATH, dump, 'utf-8');
    if (page) {
      await page.screenshot({ path: DEBUG_PNG_PATH, fullPage: false }).catch(() => {});
    }
  } catch (_) {}
}

// ================= 3. 连接已登录的网页版 Gemini (9222 端口) =================
async function ensureDedicatedChrome() {
  const endpoint = 'http://' + '127.0.0.1:9222';
  try {
    const res = await fetch(`${endpoint}/json/version`);
    if (res.ok) return endpoint;
  } catch (_) {}

  const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  fs.mkdirSync(GEMINI_PROFILE_DIR, { recursive: true });
  const child = spawn(
    chromePath,
    [
      '--remote-debugging-port=9222',
      `--user-data-dir=${GEMINI_PROFILE_DIR}`,
      '--no-first-run',
      '--no-default-browser-check',
      GEMINI_URL,
    ],
    { detached: true, stdio: 'ignore' }
  );
  child.unref();

  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const res = await fetch(`${endpoint}/json/version`);
      if (res.ok) return endpoint;
    } catch (_) {}
  }
  throw new Error('启动独立 Chrome 调试端口 9222 失败，请检查 Chrome 安装路径。');
}

function readClipboardText() {
  try {
    return execSync(
      'powershell -NoProfile -Command "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-Clipboard -Raw"',
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
  } catch (_) {
    return '';
  }
}

const QUOTA_BANNER_REGEX =
  /已达到上限|额度将于|额度.*重置|reached your.*limit|limit resets|too many requests/i;

async function requestGeminiWeb(prompt, requiredMarker = '"content"') {
  const endpoint = await ensureDedicatedChrome();
  const browser = await chromium.connectOverCDP(endpoint);
  let page = null;

  try {
    const context = browser.contexts()[0];
    page = await context.newPage();
    await page.goto(GEMINI_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(5000);

    if (page.url().includes('accounts.google.com')) {
      console.log('请在独立 Chrome 窗口中完成 Google 登录（最多等待 180 秒）...');
      await page.waitForURL((url) => !url.toString().includes('accounts.google.com'), { timeout: 180000 });
      await page.waitForTimeout(4000);
    }

    // 打开页面后先检查主号是否已有上限横幅
    const initialBody = await page.locator('body').innerText().catch(() => '');
    if (QUOTA_BANNER_REGEX.test(initialBody)) {
      await saveDebugSnapshot(page, '页面初始检测到额度上限');
      throw new Error('主号网页版 Gemini 已达到额度上限，请等待额度重置后再试。');
    }

    const selectors = ['div[contenteditable="true"]', '[role="textbox"]', 'rich-textarea div[contenteditable="true"]', 'textarea'];
    let inputBox = null;
    for (let round = 0; round < 8 && !inputBox; round++) {
      for (const sel of selectors) {
        const loc = page.locator(sel).last();
        if ((await loc.count()) > 0 && (await loc.isVisible().catch(() => false))) {
          inputBox = loc;
          break;
        }
      }
      if (!inputBox) await page.waitForTimeout(2000);
    }
    if (!inputBox) {
      await saveDebugSnapshot(page, '未找到输入框');
      throw new Error('未找到网页版 Gemini 输入框（已保存调试截图 gangsao-debug.png）。');
    }

    const sendBtnLocator = page.locator(
      'button[aria-label*="Send"], button[aria-label*="发送"], button[aria-label*="Submit"], button.send-button'
    );

    await inputBox.click();
    await inputBox.fill(prompt).catch(async () => {
      await page.keyboard.insertText(prompt);
    });
    await page.waitForTimeout(800);

    // 点击发送并校验输入框是否已清空；若未发出则补发一次
    for (let sendTry = 1; sendTry <= 2; sendTry++) {
      const sendBtn = sendBtnLocator.last();
      if ((await sendBtn.count()) > 0 && (await sendBtn.isVisible().catch(() => false)) && (await sendBtn.isEnabled().catch(() => false))) {
        await sendBtn.click();
      } else {
        await page.keyboard.press('Enter');
      }
      await page.waitForTimeout(2500);

      const remainText = (await inputBox.innerText().catch(() => '')).trim();
      if (remainText.length < 50) break;
      if (sendTry === 1) {
        console.log('[网页版 Gemini] 检测到提示词仍在输入框内，正在重新触发发送...');
        await inputBox.click().catch(() => {});
        await page.keyboard.press('Enter').catch(() => {});
      }
    }

    console.log('[网页版 Gemini] 提示词已发送，等待思考与生成（约 30~180 秒）...');
    await page.waitForTimeout(12000);

    const startTime = Date.now();
    const maxWaitMs = 240000;
    let lastValidCandidate = '';
    let stableRounds = 0;
    let loopCount = 0;

    while (Date.now() - startTime < maxWaitMs) {
      await page.waitForTimeout(3000);
      loopCount += 1;

      const stopBtn = page
        .locator('button[aria-label*="Stop"], button[aria-label*="停止"], button[aria-label*="Cancel"]')
        .last();
      const isGenerating =
        (await stopBtn.count()) > 0 && (await stopBtn.isVisible().catch(() => false));

      // 优先扫描页面中所有代码块（从后往前），自动跳过包含模板占位词的代码块
      let candidate = '';
      const codeLoc = page.locator('pre code, code');
      const codeCount = await codeLoc.count();
      for (let i = codeCount - 1; i >= 0; i--) {
        const txt = (await codeLoc.nth(i).innerText().catch(() => '')).trim();
        if (
          txt.length > 500 &&
          txt.includes(requiredMarker) &&
          txt.includes('"title"') &&
          !containsTemplateMarker(txt)
        ) {
          candidate = txt;
          break;
        }
      }

      // 若代码块尚未出现，则截取提示词之后的页面文本检查是否已直接输出 JSON
      const fullBody = (await page.locator('body').innerText().catch(() => '')).trim();
      const afterPrompt = sliceAfterPrompt(fullBody);

      if (!candidate && afterPrompt.length > 500 && afterPrompt.includes(requiredMarker) && afterPrompt.includes('"title"')) {
        candidate = afterPrompt;
      }

      if (loopCount % 5 === 0) {
        const sec = Math.round((Date.now() - startTime) / 1000);
        console.log(
          `[等待中] 已耗时 ${sec}s | 生成中: ${isGenerating ? '是' : '否'} | 代码块数: ${codeCount} | 有效候选长度: ${candidate.length}`
        );
      }

      if (candidate.length > 600 && candidate === lastValidCandidate && !isGenerating) {
        stableRounds += 1;
        if (stableRounds >= 2) break;
      } else {
        lastValidCandidate = candidate;
        stableRounds = 0;
      }

      // 超过 25 秒且已经不在生成，检查是否出现额度上限提示
      if (!isGenerating && !candidate && Date.now() - startTime > 25000) {
        if (QUOTA_BANNER_REGEX.test(afterPrompt)) {
          await saveDebugSnapshot(page, '发送后触发额度上限');
          throw new Error('主号网页版 Gemini 已达到额度上限。');
        }
      }
    }

    // 尝试点击最后一个复制按钮并读取剪贴板（校验不含模板占位词）
    const copyBtns = page.locator(
      'button[aria-label*="Copy code"], button[aria-label*="复制代码"], button[aria-label*="Copy"], button[aria-label*="复制"]'
    );
    const copyCount = await copyBtns.count();
    for (let i = copyCount - 1; i >= Math.max(0, copyCount - 3); i--) {
      const btn = copyBtns.nth(i);
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => {});
        await page.waitForTimeout(500);
        const clipText = readClipboardText();
        if (
          clipText &&
          clipText.length > 600 &&
          clipText.includes(requiredMarker) &&
          !containsTemplateMarker(clipText)
        ) {
          console.log('[网页版 Gemini] 已通过复制按钮成功获取完整 JSON！');
          return clipText;
        }
      }
    }

    if (lastValidCandidate && lastValidCandidate.length > 600 && !containsTemplateMarker(lastValidCandidate)) {
      console.log('[网页版 Gemini] 已从页面回复获取完整 JSON！');
      return lastValidCandidate;
    }

    // 失败时保存完整页面文本与截图，便于 1 秒排查
    const finalBody = await page.locator('body').innerText().catch(() => '');
    const afterPromptPreview = sliceAfterPrompt(finalBody).replace(/\s+/g, ' ').slice(0, 180);
    await saveDebugSnapshot(page, '未提取到有效文章 JSON');
    throw new Error(
      `未能提取有效 JSON（已保存截图 gangsao-debug.png 与日志 gangsao-debug-raw.txt）。当前URL: ${page.url()} | 回复片段: ${afterPromptPreview || '无新内容'}`
    );
  } finally {
    if (page) await page.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

function extractJsonObject(rawText) {
  let text = String(rawText || '').trim();
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1].includes('"content"') && !containsTemplateMarker(fenceMatch[1])) {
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

  // 平衡大括号扫描：防止页面末尾带入杂项字符导致 JSON.parse 失败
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
            if (candidate.includes('"content"') && candidate.includes('"title"') && !containsTemplateMarker(candidate)) {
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

  throw new Error('无法从回复中解析出合法的 JSON 对象');
}

// ================= 4. 构建写作提示词 =================
function buildPrompt(seedTopic, existingTitles) {
  const topicRule = seedTopic
    ? `Target Topic: "${seedTopic}". Optimize the title so core keywords sit at the VERY BEGINNING.`
    : `No preset topic was provided. Choose a high-intent commercial or contractor topic about outdoor bamboo decking, thermo-treated strand-woven bamboo vs. composite/hardwood decking, hidden fasteners, joists, or climate durability for ${SITE_DOMAIN}. Avoid duplicating existing titles: [${existingTitles.slice(-25).join(' | ')}]. Place core keywords at the VERY BEGINNING of the title.`;

  return `
You are an experienced building-materials editor and outdoor decking specialist writing for ${SITE_DOMAIN}.
Write a comprehensive, ~1,500-word English blog post strictly following every rule below:

${topicRule}

STRICT RULES:
1. GEO Optimization: Clear facts, parameterized Markdown comparison/specification tables, and conclusion-first takeaways right beneath headings.
2. Outline Internally Only: Plan an outline silently; NEVER include any outline in the output.
3. Zero Citations: Strictly NO [1], [2], [source], or footnotes anywhere.
4. Heading Rules: NO H1 (#) inside "content". Use ONLY H2 (##) and short H3 (###) headings (under 50 characters). NEVER use H4 (####).
5. Tilde Ban: NEVER use the tilde character (~) anywhere; write ranges with "to" (e.g., "15 to 20 years").
6. Tone & Banned Words: Natural, concrete, zero AI clichés, no math formulas. Strictly FORBIDDEN: "ultimate guide", "elevate", "transform", "today's", "in the world of", "in conclusion".
7. Tags: Assign 3 to 5 relevant tags prioritizing exact spelling from this existing list: ${EXISTING_TAGS.join(', ')}. Avoid duplicate case/hyphen variants.
8. Cover Image Prompt: Write ONE single-line English prompt for a 16:9 widescreen architectural cover photograph matching the post (subtle relevant brand text or sample board allowed). Do NOT embed images inside "content".

CRITICAL OUTPUT RULE:
Output ONLY a single valid JSON code block (\`\`\`json ... \`\`\`) with NO extra text before or after:
{
  "title": "Keyword-first optimized English title",
  "slug": "seo-friendly-kebab-case-slug",
  "summary": "Concise 1-2 sentence meta description under 160 characters",
  "tags": ["Bamboo Decking", "Outdoor Architecture", "Deck Materials"],
  "imagePrompt": "Single-line detailed English 16:9 widescreen architectural cover photograph prompt",
  "content": "Full ~1500-word Markdown body (no H1, no inline images, no tildes, with Markdown comparison tables)"
}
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
      const rawText = await requestGeminiWeb(prompt, '"content"');
      const obj = extractJsonObject(rawText);
      if (!obj.title || !obj.content || obj.content.trim().length < 500) {
        throw new Error(`JSON 缺少 title/content 或正文过短（实际长度: ${String(obj.content || '').trim().length}）`);
      }
      if (containsTemplateMarker(JSON.stringify(obj))) {
        throw new Error('检测到模板占位词');
      }
      parsed = obj;
      break;
    } catch (err) {
      console.warn(`[网页版 Gemini] 第 ${attempt} 次失败: ${err.message}`);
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
