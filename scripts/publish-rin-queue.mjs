#!/usr/bin/env node
/**
 * Process queued gangsao drafts in pending-rin-drafts/*.json:
 *   1. Authenticate against Rin API (matching blog-engine.mjs publishToRin logic)
 *   2. Publish each draft and retrieve the real postId
 *   3. Copy client/public/images/posts/placeholder.jpg -> client/public/images/posts/{slug}.jpg
 *   4. Write backup markdown to generated-posts/{slug}.md
 *   5. Append image prompt log entry to scripts/image-prompts.md
 *   6. Update client/public/sitemap-all.xml with https://www.gangsao.com/feed/{postId}
 *   7. Mark the matching entry as published in scripts/titles.json
 *   8. Delete the processed pending-rin-drafts/{slug}.json file
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_DIR = path.resolve(__dirname, '..');

const QUEUE_DIR = path.join(REPO_DIR, 'pending-rin-drafts');
const POSTS_DIR = path.join(REPO_DIR, 'generated-posts');
const IMAGES_DIR = path.join(REPO_DIR, 'client', 'public', 'images', 'posts');
const PROMPTS_PATH = path.join(REPO_DIR, 'scripts', 'image-prompts.md');
const SITEMAP_PATH = path.join(REPO_DIR, 'client', 'public', 'sitemap-all.xml');
const TITLES_PATH = path.join(REPO_DIR, 'scripts', 'titles.json');

function getBeijingParts() {
  const now = new Date();
  const bj = new Date(now.getTime() + now.getTimezoneOffset() * 60000 + 8 * 3600000);
  const pad = (n) => String(n).padStart(2, '0');
  const yyyy = bj.getFullYear();
  const mm = pad(bj.getMonth() + 1);
  const dd = pad(bj.getDate());
  return {
    date: `${yyyy}-${mm}-${dd}`,
    isoUtc: now.toISOString(),
  };
}

function toSafeSlug(raw, fallback = 'bamboo-decking-post', maxLen = 78) {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/\.(md|mdx|json|jpe?g|png|webp)$/i, '')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
  return cleaned || fallback;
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

function copyPlaceholderImage(imageFilename) {
  fs.mkdirSync(IMAGES_DIR, { recursive: true });
  const targetAbsPath = path.join(IMAGES_DIR, imageFilename);
  const exactPlaceholder = path.join(IMAGES_DIR, 'placeholder.jpg');
  if (!fs.existsSync(exactPlaceholder)) {
    throw new Error(`placeholder.jpg not found at ${exactPlaceholder}`);
  }
  const raw = fs.readFileSync(exactPlaceholder);
  fs.writeFileSync(targetAbsPath, stripJpegExif(raw));
  const now = new Date();
  fs.utimesSync(targetAbsPath, now, now);
  return `client/public/images/posts/${imageFilename}`;
}

function updateSitemapXml(newLocUrl, dateStr) {
  if (!fs.existsSync(SITEMAP_PATH)) return false;
  const xml = fs.readFileSync(SITEMAP_PATH, 'utf-8');
  if (xml.includes(`<loc>${newLocUrl}</loc>`)) return false;
  const entry = `  <url>\n    <loc>${newLocUrl}</loc>\n    <lastmod>${dateStr}</lastmod>\n  </url>\n`;
  const closeIdx = xml.lastIndexOf('</urlset>');
  if (closeIdx === -1) return false;
  fs.writeFileSync(SITEMAP_PATH, xml.slice(0, closeIdx) + entry + xml.slice(closeIdx), 'utf-8');
  return true;
}

function isTaskPending(item) {
  if (!item) return false;
  if (item.published === true) return false;
  if (item.published === false) return true;
  return !item.title || !String(item.title).trim();
}

function updateTitlesJson(draft, slugUrl, slug, imageFilename, coverUrl, usedModel, isoUtc) {
  let titlesList = [];
  if (fs.existsSync(TITLES_PATH)) {
    const raw = fs.readFileSync(TITLES_PATH, 'utf-8').replace(/^\uFEFF/, '');
    titlesList = JSON.parse(raw || '[]');
  }

  const norm = (s) => String(s || '').trim().toLowerCase();
  const targetTopic = norm(draft.topic);
  const targetTitle = norm(draft.title);

  // 1. Prefer an unpublished entry matching topic or title
  let idx = titlesList.findIndex(
    (x) =>
      x &&
      x.published !== true &&
      ((targetTopic && (norm(x.topic) === targetTopic || norm(x.title) === targetTopic)) ||
        (targetTitle && (norm(x.title) === targetTitle || norm(x.topic) === targetTitle)))
  );

  // 2. Fallback to the first pending entry
  if (idx === -1) {
    idx = titlesList.findIndex((x) => isTaskPending(x));
  }

  // 3. Fallback to appending a new entry
  if (idx === -1) {
    titlesList.push({ topic: draft.topic || draft.title, title: '', published: false });
    idx = titlesList.length - 1;
  }

  const origItem = titlesList[idx] || {};
  titlesList[idx] = {
    topic: draft.topic || origItem.topic || origItem.title || draft.title,
    title: draft.title,
    slug: slugUrl,
    filename: `${slug}.md`,
    image: imageFilename,
    coverUrl,
    imageSource: 'placeholder.jpg',
    published: true,
    model: usedModel,
    publishedAt: isoUtc,
  };

  const tmpPath = `${TITLES_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(titlesList, null, 2) + '\n', 'utf-8');
  fs.renameSync(tmpPath, TITLES_PATH);
}

async function createRinAuthHeaders() {
  const apiBase = String(process.env.RIN_API_URL || '').trim().replace(/\/+$/, '');
  if (!apiBase) {
    throw new Error('Missing RIN_API_URL environment variable.');
  }
  const loginPath = String(process.env.RIN_LOGIN_PATH || '').trim() || '/auth/login';
  const headers = { 'Content-Type': 'application/json' };

  if (process.env.RIN_ADMIN_USERNAME && process.env.RIN_ADMIN_PASSWORD) {
    const loginRes = await fetch(apiBase + loginPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: process.env.RIN_ADMIN_USERNAME,
        password: process.env.RIN_ADMIN_PASSWORD,
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!loginRes.ok) {
      throw new Error(`Rin login failed HTTP ${loginRes.status}: ${(await loginRes.text()).slice(0, 200)}`);
    }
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
    } catch {
      // Login response may be empty or cookie-only.
    }
  } else if (process.env.RIN_COOKIE) {
    headers.Cookie = process.env.RIN_COOKIE;
  } else if (process.env.RIN_TOKEN) {
    headers.Authorization = `Bearer ${process.env.RIN_TOKEN}`;
  } else {
    throw new Error('Missing Rin auth credentials (RIN_ADMIN_USERNAME/RIN_ADMIN_PASSWORD, RIN_COOKIE, or RIN_TOKEN).');
  }

  return { apiBase, headers };
}

async function publishToRin(apiBase, headers, article, coverUrl) {
  const feedPath = String(process.env.RIN_FEED_PATH || '').trim() || '/feed';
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
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(25000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Rin publish failed HTTP ${res.status}: ${text.slice(0, 250)}`);
  }
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    // Non-JSON response will fail the postId check below.
  }
  const postId = data?.insertedId || data?.id || data?.data?.id || data?.data?.insertedId;
  if (!postId) {
    throw new Error(`Rin returned HTTP 200 but no postId in body: ${text.slice(0, 250)}`);
  }
  return { postId, slugUrl: `https://www.gangsao.com/feed/${postId}`, contentToPublish };
}

async function main() {
  if (!fs.existsSync(QUEUE_DIR)) {
    console.log('[RinQueue] No pending-rin-drafts/ directory found. Nothing to do.');
    return;
  }

  const queueFiles = fs
    .readdirSync(QUEUE_DIR)
    .filter((f) => f.toLowerCase().endsWith('.json'))
    .sort();

  if (queueFiles.length === 0) {
    console.log('[RinQueue] No queued JSON drafts in pending-rin-drafts/. Nothing to do.');
    return;
  }

  console.log(`[RinQueue] Found ${queueFiles.length} queued draft(s). Authenticating with Rin API...`);
  const { apiBase, headers } = await createRinAuthHeaders();

  fs.mkdirSync(POSTS_DIR, { recursive: true });
  fs.mkdirSync(IMAGES_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(PROMPTS_PATH), { recursive: true });

  const results = [];
  let hasError = false;

  for (const filename of queueFiles) {
    const queueAbsPath = path.join(QUEUE_DIR, filename);
    const bj = getBeijingParts();
    try {
      const raw = fs.readFileSync(queueAbsPath, 'utf-8').replace(/^\uFEFF/, '');
      const draft = JSON.parse(raw);

      if (!draft.title || !String(draft.title).trim()) {
        throw new Error(`Queued draft ${filename} is missing "title".`);
      }
      if (!draft.content || !String(draft.content).trim()) {
        throw new Error(`Queued draft ${filename} is missing "content".`);
      }

      const finalSlug = toSafeSlug(draft.slug || path.basename(filename, '.json'));
      const imageFilename = `${finalSlug}.jpg`;
      const coverUrl = `https://www.gangsao.com/images/posts/${imageFilename}`;
      const usedModel = String(draft.model || 'Pro').trim();
      const summary = String(draft.summary || draft.description || draft.title).trim();
      const tags = Array.isArray(draft.tags) && draft.tags.length > 0 ? draft.tags.slice(0, 5) : ['Bamboo Decking'];
      const coverPrompt = String(
        draft.coverImage?.prompt || `Photorealistic 16:9 commercial architectural photograph of ${draft.title}`
      )
        .replace(/\s+/g, ' ')
        .trim();

      const { postId, slugUrl, contentToPublish } = await publishToRin(
        apiBase,
        headers,
        { title: draft.title.trim(), summary, tags, content: draft.content.trim() },
        coverUrl
      );

      const localRelPath = copyPlaceholderImage(imageFilename);

      const backupMd = [
        '---',
        `title: ${JSON.stringify(draft.title.trim())}`,
        `slug: "${finalSlug}"`,
        `url: "${slugUrl}"`,
        `image: "${localRelPath}"`,
        `coverUrl: "${coverUrl}"`,
        'imageSource: "placeholder.jpg"',
        `model: "${usedModel}"`,
        `date: "${bj.isoUtc}"`,
        '---',
        '',
        contentToPublish,
        '',
      ].join('\n');
      fs.writeFileSync(path.join(POSTS_DIR, `${finalSlug}.md`), backupMd, 'utf-8');

      const logEntry = [
        `## ${bj.date} - ${draft.title.trim()}`,
        '',
        `- **Slug**: \`${finalSlug}\``,
        `- **Post URL**: ${slugUrl}`,
        `- **Image Name**: \`${imageFilename}\``,
        `- **Local Path**: \`${localRelPath}\``,
        `- **Cover URL**: ${coverUrl}`,
        '- **Image Source**: `placeholder.jpg`',
        '- **Aspect Ratio**: `16:9`',
        '- **Prompt (EN)**:',
        `  > ${coverPrompt}`,
        '',
        '---',
        '',
      ].join('\n');
      fs.appendFileSync(PROMPTS_PATH, logEntry, 'utf-8');

      const sitemapUpdated = updateSitemapXml(slugUrl, bj.date);
      updateTitlesJson(draft, slugUrl, finalSlug, imageFilename, coverUrl, usedModel, bj.isoUtc);

      fs.unlinkSync(queueAbsPath);

      results.push({
        ok: true,
        queueFile: filename,
        slug: finalSlug,
        postId,
        url: slugUrl,
        image: localRelPath,
        sitemapUpdated,
      });
      console.log(`[RinQueue] Published ${filename} -> ${slugUrl}`);
    } catch (err) {
      hasError = true;
      results.push({
        ok: false,
        queueFile: filename,
        error: err.message,
      });
      console.error(`[RinQueue] FAILED ${filename}: ${err.message}`);
    }
  }

  console.log(JSON.stringify({ ok: !hasError, processed: results }, null, 2));
  if (hasError) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[RinQueue Fatal Error]', err.message);
  process.exit(1);
});
