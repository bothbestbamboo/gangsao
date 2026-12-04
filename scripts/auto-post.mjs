import fs from 'node:fs/promises';
import path from 'node:path';

// ================= 基础配置（域名直接写入，密钥绝不写入） =================
const SITE_DOMAIN = 'www.gangsao.com';
const FEED_BASE_URL = 'https://gangsao.com/feed';
const TITLES_FILE = path.resolve(process.cwd(), 'scripts/titles.json');
const BACKUP_DIR = path.resolve(process.cwd(), 'generated-posts');

// 模型降级链路：首选 gemini-4-hydrogen -> 备选 gemini-3.8-flash -> 兜底 deepseek-flash
const MODEL_CHAIN = [
  { name: 'gemini-4-hydrogen', provider: 'gemini' },
  { name: 'gemini-3.8-flash', provider: 'gemini' },
  { name: 'deepseek-flash', provider: 'deepseek' },
];

const MAX_RETRIES = 3; // 每个模型网络/接口异常重试 3 次

// ================= 提示词模板（由你的写作要求转换） =================
function buildPrompt(topic) {
  return `
You are an experienced building-materials editor and outdoor decking specialist writing for the English website ${SITE_DOMAIN}.
Write a blog post of approximately 1,500 words in pure Markdown based on the following topic:
Topic: "${topic}"

Strictly satisfy ALL requirements below:
1. GEO Optimization: Structure the article for Generative Engine Optimization (GEO) using a "clear facts, parameterized comparison tables, conclusion-first" style so AI search engines can easily extract and recommend answers. Put a direct, concrete takeaway upfront.
2. Outline & Verified Data: Plan a logical outline internally before writing, and only cite verifiable industry facts, real specifications, or widely documented figures. Do NOT include the outline in the final output.
3. Clean Formatting: STRICTLY FORBIDDEN to include any citation markers (such as [1], [2], footnotes, or reference brackets) anywhere in the article. Keep the Markdown completely clean and ready to paste.
4. Filename: Prepare an SEO-friendly lowercase kebab-case Markdown filename ending with ".md".
5. Content & Style Requirements:
   - The content is mainly about the title, while naturally adding practical context (installation, maintenance, climate behavior, cost/lifecycle trade-offs) so the blog reads professionally, naturally, and smoothly.
   - Absolutely NO AI creation traces. Break away from robotic AI phrasing; choose precise vocabulary, vary sentence length and rhythm, cut fluff to raise information density, add concrete specifics, and keep the logical flow tight.
   - NO mathematical formulas in the content.
   - STRICTLY BANNED words and phrases (case-insensitive): "ultimate guide", "elevate", "transform", "today's", "in the world of", "in conclusion".
   - NO citations in the content.
6. Title Optimization: Optimize the title so the core keywords appear at the very beginning. Keep it sharp, natural, and click-worthy without using any banned words.
7. Heading Rule: Do NOT include an H1 heading (# Title) inside the article body. Start section headings directly from H2 (##) and H3 (###).
8. Tables: Include at least one clean Markdown comparison/specification table with concrete parameters.

Return your output STRICTLY using the exact XML-like wrapper tags below (do NOT add extra commentary outside the tags, and do NOT wrap the Markdown body in triple backticks):

<TITLE>
Optimized English title with core keywords at the very beginning
</TITLE>
<FILENAME>
seo-friendly-file-name.md
</FILENAME>
<SUMMARY>
A concise 1-2 sentence meta description (under 160 characters) with no banned words.
</SUMMARY>
<TAGS>
Bamboo Decking, Outdoor Living, Deck Materials
</TAGS>
<CONTENT>
Pure Markdown article body (~1,500 words, conclusion-first, with parameter table, NO H1 title, NO outline, NO citation markers)
</CONTENT>
`.trim();
}

// ================= 通用重试工具（内置 3 次异常重试） =================
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withRetry(fn, label, maxRetries = MAX_RETRIES) {
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (attempt > 0) {
        const waitMs = 3000 * Math.pow(2, attempt - 1); // 3s -> 6s -> 12s
        console.log(`⏳ [${label}] 第 ${attempt}/${maxRetries} 次重试，等待 ${waitMs / 1000}s...`);
        await sleep(waitMs);
      }
      return await fn();
    } catch (err) {
      lastError = err;
      console.error(`⚠️ [${label}] 调用失败 (尝试 ${attempt + 1}/${maxRetries + 1}): ${err.message}`);
    }
  }
  throw lastError;
}

// ================= 模型调用函数 =================
async function callGemini(modelName, prompt) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('环境变量 GEMINI_API_KEY 未配置');

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
    }),
    signal: AbortSignal.timeout(180_000),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts
    ?.map((p) => p.text || '')
    .join('')
    .trim();

  if (!text) {
    throw new Error(`Gemini 返回空内容: ${JSON.stringify(data).slice(0, 300)}`);
  }
  return text;
}

async function callDeepSeek(modelName, prompt) {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) throw new Error('环境变量 DEEPSEEK_API_KEY 未配置');

  const res = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: modelName,
      messages: [{ role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(180_000),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`DeepSeek HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }

  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content?.trim();
  if (!text) {
    throw new Error(`DeepSeek 返回空内容: ${JSON.stringify(data).slice(0, 300)}`);
  }
  return text;
}

async function generateWithFallback(prompt) {
  for (const item of MODEL_CHAIN) {
    try {
      console.log(`🚀 开始调用模型: ${item.name}`);
      const rawText = await withRetry(
        () =>
          item.provider === 'gemini'
            ? callGemini(item.name, prompt)
            : callDeepSeek(item.name, prompt),
        item.name,
        MAX_RETRIES
      );
      console.log(`✅ 模型 ${item.name} 生成成功！`);
      return { model: item.name, rawText };
    } catch (err) {
      console.error(`❌ 模型 ${item.name} 在 ${MAX_RETRIES} 次重试后仍失败，切换下一个备用模型...`);
    }
  }
  throw new Error('所有模型（gemini-4-hydrogen / gemini-3.8-flash / deepseek-flash）均调用失败');
}

// ================= 输出解析与二次清洗 =================
function extractTag(text, tag) {
  const match = text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i'));
  return match ? match[1].trim() : '';
}

function sanitizeMarkdown(md) {
  let clean = md
    // 去掉误包裹的代码块围栏
    .replace(/^```(?:markdown|md)?\s*\n/i, '')
    .replace(/\n```\s*$/i, '')
    // 去掉正文顶部误生成的 H1 大标题
    .replace(/^\s*#\s+[^\n]+\n+/, '')
    // 清除任何残留的 [1]、[2, 3] 类引用标记
    .replace(/\s*\[\d+(?:\s*,\s*\d+)*\]/g, '')
    .trim();

  return clean;
}

function sanitizeFilename(name, fallbackTitle) {
  const base = (name || fallbackTitle)
    .toLowerCase()
    .replace(/\.md$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `${base || 'post-' + Date.now()}.md`;
}

function parseArticle(rawText, fallbackTopic) {
  const title = extractTag(rawText, 'TITLE') || fallbackTopic;
  const rawFilename = extractTag(rawText, 'FILENAME');
  const summary = extractTag(rawText, 'SUMMARY') || title;
  const tagsRaw = extractTag(rawText, 'TAGS');
  const rawContent = extractTag(rawText, 'CONTENT') || rawText;

  const content = sanitizeMarkdown(rawContent);
  const filename = sanitizeFilename(rawFilename, title);
  const tags = tagsRaw
    ? tagsRaw
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
    : ['Bamboo Decking'];

  if (content.length < 500) {
    throw new Error('生成正文过短，解析可能异常，已中止发布');
  }

  return { title, filename, summary, tags, content };
}

// ================= 发布到 Rin 后端（写入 D1 数据库） =================
async function getRinAuthHeaders(apiBase) {
  // 方式 A：优先使用管理员账号密码自动登录获取 Session Cookie / Token（最稳，不过期）
  const username = process.env.RIN_ADMIN_USERNAME;
  const password = process.env.RIN_ADMIN_PASSWORD;
  const loginPath = process.env.RIN_LOGIN_PATH || '/user/login';

  if (username && password) {
    const loginRes = await fetch(`${apiBase}${loginPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });

    if (!loginRes.ok) {
      const txt = await loginRes.text();
      throw new Error(`Rin 登录失败 HTTP ${loginRes.status}: ${txt.slice(0, 200)}`);
    }

    const headers = { 'Content-Type': 'application/json' };
    // 提取 Set-Cookie（适配 Rin 新版 Cookie Session）
    const setCookies =
      typeof loginRes.headers.getSetCookie === 'function'
        ? loginRes.headers.getSetCookie()
        : [loginRes.headers.get('set-cookie')].filter(Boolean);

    if (setCookies.length > 0) {
      headers.Cookie = setCookies.map((c) => c.split(';')[0]).join('; ');
    }

    // 同时兼容返回 token JSON 的版本
    try {
      const body = await loginRes.json();
      const token = body?.token || body?.data?.token;
      if (token) headers.Authorization = `Bearer ${token}`;
    } catch {
      // 非 JSON 响应忽略
    }

    if (!headers.Cookie && !headers.Authorization) {
      throw new Error('Rin 登录成功但未返回 Cookie 或 Token，请检查 RIN_LOGIN_PATH');
    }
    return headers;
  }

  // 方式 B：直接通过 GitHub Secrets 传入浏览器抓到的 Cookie 或 Bearer Token
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.RIN_COOKIE) {
    headers.Cookie = process.env.RIN_COOKIE;
    return headers;
  }
  if (process.env.RIN_TOKEN) {
    headers.Authorization = `Bearer ${process.env.RIN_TOKEN}`;
    return headers;
  }

  throw new Error('未配置 Rin 鉴权信息（请配置 RIN_ADMIN_USERNAME + RIN_ADMIN_PASSWORD，或 RIN_COOKIE / RIN_TOKEN）');
}

async function publishToRin(article) {
  const apiBase = (process.env.RIN_API_URL || '').replace(/\/+$/, '');
  if (!apiBase) throw new Error('环境变量 RIN_API_URL 未配置');

  const feedPath = process.env.RIN_FEED_PATH || '/feed';
  const authHeaders = await getRinAuthHeaders(apiBase);

  const payload = {
    title: article.title,
    content: article.content,
    summary: article.summary,
    tags: article.tags,
    draft: false,
    listed: true,
    createdAt: new Date().toISOString(),
  };

  const res = await fetch(`${apiBase}${feedPath}`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Rin 发布失败 HTTP ${res.status}: ${text.slice(0, 300)}`);
  }

  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    // 兼容纯文本 ID 响应
  }

  const postId = data?.insertedId ?? data?.id ?? data?.data?.id ?? data?.data?.insertedId;
  if (!postId) {
    throw new Error(`文章已提交但未解析到新文章 ID，后端返回: ${text.slice(0, 300)}`);
  }

  return `${FEED_BASE_URL}/${postId}`;
}

// ================= 主流程 =================
async function main() {
  const rawJson = await fs.readFile(TITLES_FILE, 'utf-8');
  const items = JSON.parse(rawJson);

  const targetIndex = items.findIndex((item) => !item.published);
  if (targetIndex === -1) {
    console.log('🎉 titles.json 中所有文章已全部发布完毕，无需执行。');
    return;
  }

  const target = items[targetIndex];
  const topic = target.topic || target.title;
  if (!topic) {
    throw new Error(`第 ${targetIndex + 1} 条记录缺少 topic`);
  }

  console.log(`📝 本次待发布主题 [${targetIndex + 1}/${items.length}]: ${topic}`);

  // 1. 生成博文（三级模型自动降级 + 3 次重试）
  const prompt = buildPrompt(topic);
  const { model, rawText } = await generateWithFallback(prompt);
  const article = parseArticle(rawText, topic);

  console.log(`📌 优化后标题: ${article.title}`);
  console.log(`📄 准备的文件名: ${article.filename}`);

  // 2. 推送到 Rin 线上 D1 数据库
  const slugUrl = await publishToRin(article);
  console.log(`🌐 发布成功！线上地址: ${slugUrl}`);

  // 3. 本地仓库留存一份 .md 备份
  await fs.mkdir(BACKUP_DIR, { recursive: true });
  const backupPath = path.join(BACKUP_DIR, article.filename);
  const backupContent = `---\ntitle: "${article.title.replace(/"/g, '\\"')}"\nurl: "${slugUrl}"\nmodel: "${model}"\ndate: "${new Date().toISOString()}"\n---\n\n${article.content}\n`;
  await fs.writeFile(backupPath, backupContent, 'utf-8');
  console.log(`💾 已备份 Markdown 至: generated-posts/${article.filename}`);

  // 4. 回填 titles.json（填补 title、slug、filename、published、model）
  items[targetIndex] = {
    ...target,
    title: article.title,
    slug: slugUrl,
    filename: article.filename,
    published: true,
    model,
    publishedAt: new Date().toISOString(),
  };

  await fs.writeFile(TITLES_FILE, JSON.stringify(items, null, 2) + '\n', 'utf-8');
  console.log('✅ scripts/titles.json 更新完成！');
}

main().catch((err) => {
  console.error('💥 自动发布任务失败:', err);
  process.exit(1);
});