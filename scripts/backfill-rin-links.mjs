#!/usr/bin/env node
/**
 * Safely backfill internal links (and selective mothership deep links)
 * to live Rin CMS posts on www.gangsao.com via admin API.
 *
 * Default: DRY RUN (fetches full backup + writes preview report, NO writes).
 * Apply:   DRY_RUN=false node scripts/backfill-rin-links.mjs
 *          or node scripts/backfill-rin-links.mjs --apply
 * Filter:  ONLY_IDS=43,41 or --only=43,41
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_DIR = path.resolve(__dirname, '..');

const LINK_MAP_PATH = path.join(REPO_DIR, 'scripts', 'link-map.json');
const GENERATED_DIR = path.join(REPO_DIR, 'generated-posts');
const BACKUP_DIR = path.join(REPO_DIR, 'rin-backup');
const BACKUP_JSON_PATH = path.join(BACKUP_DIR, 'posts-backup.json');
const REPORT_PATH = path.join(BACKUP_DIR, 'link-preview-rin.md');

const SITE_HOST_RE = /^https?:\/\/(www\.)?gangsao\.com/i;
const MOTHERSHIP_HOST_RE = /^https?:\/\/(www\.)?bambooindustry\.com/i;

const MAX_TOTAL_LINKS_PER_POST = 3;
const MAX_NEW_LINKS_PER_LINE = 1;
const SKIP_FIRST_PARAGRAPH = true;

// 彻底跳过的文章（3=about单页，4=白柳皮提取物，17=富贵竹养护）
const SKIP_IDS = new Set([3, 4, 17]);

// 精选 9 篇高商业意图文章 -> 各自精准挂载 1 条 bambooindustry.com 品类深链（后半段优先）
// 注意：不包含 14（松木指接板）及 44/45/46（露台灯具/承重/地基配套文）
const MOTHERSHIP_WHITELIST = {
  43: {
    url: 'https://www.bambooindustry.com/product/decking/',
    keywords: ['thermally modified strand-woven bamboo decking', 'strand-woven bamboo decking', 'thermally modified bamboo', 'bamboo decking'],
  },
  41: {
    url: 'https://www.bambooindustry.com/product/deck-dark-small-ripple/',
    keywords: ['fused bamboo decking', 'thermo-modified bamboo', 'outdoor bamboo decking', 'bamboo decking'],
  },
  36: {
    url: 'https://www.bambooindustry.com/product/deck-brown-small-ripple/',
    keywords: ['exterior bamboo decking', 'strand-woven bamboo decking', 'outdoor bamboo decking', 'bamboo decking'],
  },
  35: {
    url: 'https://www.bambooindustry.com/product/decking-dark-big-wave/',
    keywords: ['commercial-grade bamboo decking', 'commercial bamboo decking', 'strand woven bamboo decking', 'bamboo decking'],
  },
  31: {
    url: 'https://www.bambooindustry.com/product/deck-brown-small-groove/',
    keywords: ['exterior strand-woven bamboo decking', 'strand-woven bamboo decking', 'thermo-treated bamboo', 'strand-woven bamboo', 'bamboo decking'],
  },
  22: {
    url: 'https://www.bambooindustry.com/product/deck-dark-flat-side/',
    keywords: ['strand-woven bamboo decking', 'strand-woven bamboo', 'bamboo deck board', 'deck board'],
  },
  19: {
    url: 'https://www.bambooindustry.com/product/bamboo-wall-paneling-system/',
    keywords: ['bamboo wall panels', 'bamboo wall paneling', 'bamboo panels', 'wall panels'],
  },
  12: {
    url: 'https://www.bambooindustry.com/product/fossilized-caramel-130mm/',
    keywords: ['strand-woven bamboo flooring', 'strand woven bamboo flooring', 'commercial bamboo flooring', 'bamboo flooring', 'solid strand-woven boards'],
  },
  6: {
    url: 'https://www.bambooindustry.com/product/bamboo-standing-desk-desktop/',
    keywords: ['bamboo standing desk', 'bamboo desktop', 'standing desk', 'desktop'],
  },
};

const cliArgs = process.argv.slice(2);
const APPLY_MODE =
  cliArgs.includes('--apply') || String(process.env.DRY_RUN || '').toLowerCase() === 'false';

const onlyArg = cliArgs.find((a) => a.startsWith('--only='))?.slice('--only='.length) || '';
const onlyRaw = (onlyArg || process.env.ONLY_IDS || '').trim();
const ONLY_IDS = onlyRaw
  ? new Set(
      onlyRaw
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0)
    )
  : null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function escapeRegexWithHyphenFlex(str) {
  return str
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/[-‐‑–—]/g, '[-‐‑–—]');
}

function buildKeywordRegex(kw) {
  return new RegExp(
    `(?<![a-zA-Z0-9-])${escapeRegexWithHyphenFlex(kw)}(?![a-zA-Z0-9-])`,
    'i'
  );
}

function normalizeInternalUrl(url) {
  return (
    String(url || '')
      .trim()
      .replace(SITE_HOST_RE, '')
      .replace(/\/+$/, '')
      .toLowerCase() || '/'
  );
}

function extractExistingLinks(markdownBody) {
  const internalTargets = new Set();
  let totalInternal = 0;
  let totalMothership = 0;

  const mdLinkRegex = /(?<!!)\[[^\]]+\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  const htmlLinkRegex = /<a\s+[^>]*href=["']([^"']+)["'][^>]*>/gi;

  const record = (rawHref) => {
    const href = String(rawHref || '').trim();
    if (MOTHERSHIP_HOST_RE.test(href)) {
      totalMothership++;
      return;
    }
    if (href.startsWith('/') || SITE_HOST_RE.test(href)) {
      internalTargets.add(normalizeInternalUrl(href));
      totalInternal++;
    }
  };

  let m;
  while ((m = mdLinkRegex.exec(markdownBody)) !== null) record(m[1]);
  while ((m = htmlLinkRegex.exec(markdownBody)) !== null) record(m[1]);

  return { internalTargets, totalInternal, totalMothership };
}

function maskProtectedSpans(line) {
  const masks = [];
  const maskPattern =
    /<a\b[^>]*>[\s\S]*?<\/a>|!\[[^\]]*\]\([^)]+\)|\[[^\]]+\]\([^)]+\)|`[^`]+`|<[^>]+>|https?:\/\/[^\s)]+/gi;

  const masked = line.replace(maskPattern, (match) => {
    const token = `@@MASK_${masks.length}@@`;
    masks.push(match);
    return token;
  });

  return { masked, masks };
}

function unmaskSpans(line, masks) {
  return line.replace(/@@MASK_(\d+)@@/g, (_, idx) => masks[Number(idx)]);
}

function loadInternalRules() {
  if (!fs.existsSync(LINK_MAP_PATH)) {
    throw new Error(`找不到映射表: ${LINK_MAP_PATH}`);
  }
  const parsed = JSON.parse(fs.readFileSync(LINK_MAP_PATH, 'utf8'));
  const items = Array.isArray(parsed) ? parsed : parsed.internal || [];

  const rules = [];
  for (const item of items) {
    const normUrl = normalizeInternalUrl(item.url);
    const priority = item.priority ?? 50;
    for (const kw of item.keywords || []) {
      const cleanKw = String(kw || '').trim();
      if (!cleanKw) continue;
      // 双重兜底：防止 link-map.json 仍留有裸词 "MOSO" / "MOSO Bamboo" 误伤原料毛竹描述
      if (normUrl === '/feed/26' && /^moso(\s+bamboo)?$/i.test(cleanKw)) {
        continue;
      }
      rules.push({
        url: item.url.trim(),
        normUrl,
        priority,
        keyword: cleanKw,
        regex: buildKeywordRegex(cleanKw),
      });
    }
  }

  rules.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return b.keyword.length - a.keyword.length;
  });

  return rules;
}

function getEligibleLineIndices(lines) {
  const eligible = [];
  let inCodeFence = false;
  let skippedFirst = !SKIP_FIRST_PARAGRAPH;
  let inAboutBoilerplate = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    // 跳过文末固定的 About Bothbest / 品牌落款段
    if (/^(#{1,6}\s*)?(about bothbest|bothbest manufacturer profile)\b/i.test(trimmed)) {
      inAboutBoilerplate = true;
      continue;
    }
    if (inAboutBoilerplate) {
      if (/^#{1,6}\s/.test(trimmed)) inAboutBoilerplate = false;
      else continue;
    }
    if (/^bothbest is a (leading|professional|premier|dedicated)\b/i.test(trimmed)) {
      continue;
    }

    const isListItem = /^([-*+]|\d+\.)\s+/.test(trimmed);
    const isPlainHeading =
      !isListItem &&
      trimmed.length <= 100 &&
      !/[.!?。！？;:"”')\]：]$/.test(trimmed);

    if (
      !trimmed ||
      /^#{1,6}\s/.test(trimmed) ||
      isPlainHeading ||
      trimmed.startsWith('|') ||
      trimmed.startsWith('![') ||
      trimmed.startsWith('>') ||
      /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed) ||
      /^<[a-zA-Z!/]/.test(trimmed) ||
      (/^\*\*[^*]+\*\*$/.test(trimmed) && trimmed.length <= 80)
    ) {
      continue;
    }

    if (!skippedFirst) {
      skippedFirst = true;
      continue;
    }

    eligible.push(i);
  }

  return eligible;
}

function insertLinkInLine(line, regex, targetUrl) {
  const { masked, masks } = maskProtectedSpans(line);
  const match = regex.exec(masked);
  if (!match) return null;

  const matchedText = match[0];
  const replacement = `[${matchedText}](${targetUrl})`;
  const token = `@@MASK_${masks.length}@@`;
  masks.push(replacement);

  const nextMasked =
    masked.slice(0, match.index) +
    token +
    masked.slice(match.index + matchedText.length);

  const previewStart = Math.max(0, match.index - 35);
  const previewEnd = Math.min(nextMasked.length, match.index + token.length + 35);
  const snippet = unmaskSpans(nextMasked.slice(previewStart, previewEnd), masks);

  return {
    updatedLine: unmaskSpans(nextMasked, masks),
    anchor: matchedText,
    snippet: `...${snippet}...`,
  };
}

function buildUpdatedContent(feed, internalRules) {
  const original = String(feed.content || '');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';

  const selfNorms = new Set([normalizeInternalUrl(`/feed/${feed.id}`)]);
  if (feed.alias) {
    selfNorms.add(normalizeInternalUrl(`/feed/${feed.alias}`));
  }

  const { internalTargets, totalInternal, totalMothership } = extractExistingLinks(original);
  const lines = original.split(/\r?\n/);
  const eligibleIndices = getEligibleLineIndices(lines);
  const usedLineIndices = new Set();
  const additions = [];

  // 第一阶段：白名单文章在正文 35% 之后植入 1 条主站 bambooindustry.com 深链
  let mothershipCount = totalMothership;
  const mothershipCfg = MOTHERSHIP_WHITELIST[feed.id];
  if (mothershipCfg && mothershipCount === 0 && eligibleIndices.length > 0) {
    const splitAt = Math.floor(lines.length * 0.35);
    const searchOrder = [
      ...eligibleIndices.filter((idx) => idx >= splitAt),
      ...eligibleIndices.filter((idx) => idx < splitAt),
    ];

    outer: for (const kw of mothershipCfg.keywords) {
      const regex = buildKeywordRegex(kw);
      for (const idx of searchOrder) {
        const res = insertLinkInLine(lines[idx], regex, mothershipCfg.url);
        if (!res) continue;
        lines[idx] = res.updatedLine;
        usedLineIndices.add(idx);
        mothershipCount++;
        additions.push({
          scope: 'mothership',
          lineNumber: idx + 1,
          anchor: res.anchor,
          url: mothershipCfg.url,
          snippet: res.snippet,
        });
        break outer;
      }
    }
  }

  // 第二阶段：补足站内 /feed/XX 互链（总链接数不超过 3）
  const allowedNewInternal = Math.max(0, MAX_TOTAL_LINKS_PER_POST - (totalInternal + mothershipCount));
  let newInternalAdded = 0;

  if (allowedNewInternal > 0) {
    for (const idx of eligibleIndices) {
      if (newInternalAdded >= allowedNewInternal) break;
      if (usedLineIndices.has(idx)) continue;

      let addedInLine = 0;
      for (const rule of internalRules) {
        if (newInternalAdded >= allowedNewInternal) break;
        if (addedInLine >= MAX_NEW_LINKS_PER_LINE) break;
        if (selfNorms.has(rule.normUrl)) continue;
        if (internalTargets.has(rule.normUrl)) continue;

        const res = insertLinkInLine(lines[idx], rule.regex, rule.url);
        if (!res) continue;

        lines[idx] = res.updatedLine;
        internalTargets.add(rule.normUrl);
        usedLineIndices.add(idx);
        newInternalAdded++;
        addedInLine++;

        additions.push({
          scope: 'internal',
          lineNumber: idx + 1,
          anchor: res.anchor,
          url: rule.url,
          snippet: res.snippet,
        });
      }
    }
  }

  return {
    changed: additions.length > 0,
    updatedContent: additions.length > 0 ? lines.join(eol) : original,
    existingInternal: totalInternal,
    existingMothership: totalMothership,
    additions,
  };
}

function buildLocalMarkdownIndex() {
  const map = new Map();
  if (!fs.existsSync(GENERATED_DIR)) return map;
  for (const filename of fs.readdirSync(GENERATED_DIR)) {
    if (!filename.toLowerCase().endsWith('.md')) continue;
    const fullPath = path.join(GENERATED_DIR, filename);
    const raw = fs.readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, '');
    const fmMatch = raw.match(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
    if (!fmMatch) continue;
    const urlMatch = fmMatch[0].match(/^url:\s*["']?https?:\/\/(?:www\.)?gangsao\.com\/feed\/(\d+)["']?/im);
    if (urlMatch) {
      map.set(Number(urlMatch[1]), fullPath);
    }
  }
  return map;
}

function syncLocalBackupMd(localIndex, feedId, updatedContent) {
  const filePath = localIndex.get(feedId);
  if (!filePath) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const clean = bom ? raw.slice(1) : raw;
  const fmMatch = clean.match(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!fmMatch) return null;
  const eol = clean.includes('\r\n') ? '\r\n' : '\n';
  const nextRaw = `${bom}${fmMatch[0]}${eol}${updatedContent.trim()}${eol}`;
  fs.writeFileSync(filePath, nextRaw, 'utf8');
  return path.relative(REPO_DIR, filePath).replace(/\\/g, '/');
}

async function createRinAuthHeaders() {
  const apiBase = String(process.env.RIN_API_URL || '').trim().replace(/\/+$/, '');
  if (!apiBase) throw new Error('Missing RIN_API_URL environment variable.');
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
      // Cookie-only login response is valid.
    }
  } else if (process.env.RIN_COOKIE) {
    headers.Cookie = process.env.RIN_COOKIE;
  } else if (process.env.RIN_TOKEN) {
    headers.Authorization = `Bearer ${process.env.RIN_TOKEN}`;
  } else {
    throw new Error('Missing Rin auth credentials.');
  }

  return { apiBase, headers };
}

async function fetchAllFeedIds(apiBase, feedPath, headers) {
  const ids = [];
  for (let page = 1; page <= 20; page++) {
    const res = await fetch(`${apiBase}${feedPath}?page=${page}&limit=50`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      throw new Error(`Failed to list feeds page ${page}: HTTP ${res.status}`);
    }
    const json = await res.json();
    const list = Array.isArray(json?.data) ? json.data : [];
    for (const item of list) {
      if (item && Number.isInteger(item.id)) ids.push(item.id);
    }
    if (!json?.hasNext || list.length === 0) break;
  }
  return [...new Set(ids)].sort((a, b) => a - b);
}

async function fetchFeedDetail(apiBase, feedPath, headers, id) {
  const res = await fetch(`${apiBase}${feedPath}/${id}`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch /feed/${id}: HTTP ${res.status}`);
  }
  return await res.json();
}

async function updateFeedOnline(apiBase, feedPath, headers, feed, updatedContent) {
  // 严格保留原有 title / summary / listed / draft / alias，省略 createdAt / tags / top 防止被覆盖
  const payload = {
    title: feed.title,
    content: updatedContent,
    summary: feed.summary ?? '',
    listed: feed.listed === 1 || feed.listed === true,
    draft: feed.draft === 1 || feed.draft === true,
  };
  if (feed.alias) {
    payload.alias = feed.alias;
  }

  const res = await fetch(`${apiBase}${feedPath}/${feed.id}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(25000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Update /feed/${feed.id} failed HTTP ${res.status}: ${text.slice(0, 250)}`);
  }
  return text.trim();
}

async function main() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const internalRules = loadInternalRules();
  const localIndex = buildLocalMarkdownIndex();
  const feedPath = String(process.env.RIN_FEED_PATH || '').trim() || '/feed';

  console.log(`[RinBackfill] Mode: ${APPLY_MODE ? 'APPLY (LIVE WRITE)' : 'DRY RUN (PREVIEW ONLY)'}`);
  if (ONLY_IDS) console.log(`[RinBackfill] Filter ONLY_IDS: ${[...ONLY_IDS].join(', ')}`);

  const { apiBase, headers } = await createRinAuthHeaders();
  const allIds = await fetchAllFeedIds(apiBase, feedPath, headers);
  const targetIds = ONLY_IDS ? allIds.filter((id) => ONLY_IDS.has(id)) : allIds;

  console.log(`[RinBackfill] Found ${allIds.length} listed online posts; inspecting ${targetIds.length}...`);

  const backups = [];
  const report = [
    `# Gangsao.com (Rin CMS) 线上文章内链回写${APPLY_MODE ? '执行报告' : '预览报告（未修改线上）'}`,
    '',
    `- 生成时间: ${new Date().toISOString()}`,
    `- 运行模式: **${APPLY_MODE ? 'APPLY 正式写入' : 'DRY_RUN 预览'}**`,
    `- 目标筛选: ${ONLY_IDS ? `仅 ID ${[...ONLY_IDS].join(', ')}` : '全站已发布文章'}`,
    '',
  ];

  const mothershipSummary = [];
  const errors = [];
  let skippedCount = 0;
  let updatedCount = 0;
  let localSyncedCount = 0;
  let totalInternalAdded = 0;
  let totalMothershipAdded = 0;

  for (const id of targetIds) {
    try {
      const feed = await fetchFeedDetail(apiBase, feedPath, headers, id);
      backups.push({
        id: feed.id,
        alias: feed.alias ?? null,
        title: feed.title,
        summary: feed.summary ?? '',
        draft: feed.draft,
        listed: feed.listed,
        top: feed.top,
        createdAt: feed.createdAt,
        updatedAt: feed.updatedAt,
        hashtags: feed.hashtags ?? [],
        content: feed.content,
      });

      const isDraft = feed.draft === 1 || feed.draft === true;
      const isUnlisted = feed.listed === 0 || feed.listed === false;
      if (SKIP_IDS.has(feed.id) || feed.alias === 'about' || isDraft || isUnlisted) {
        skippedCount++;
        continue;
      }

      const plan = buildUpdatedContent(feed, internalRules);
      if (!plan.changed) {
        continue;
      }

      let syncNote = '';
      if (APPLY_MODE) {
        await updateFeedOnline(apiBase, feedPath, headers, feed, plan.updatedContent);
        const syncedFile = syncLocalBackupMd(localIndex, feed.id, plan.updatedContent);
        if (syncedFile) {
          localSyncedCount++;
          syncNote = ` | 已同步本地: \`${syncedFile}\``;
        }
        await sleep(350);
      }

      updatedCount++;
      report.push(
        `## /feed/${feed.id} — ${feed.title}（原有站内 ${plan.existingInternal} / 主站 ${plan.existingMothership}，${APPLY_MODE ? '已写入' : '拟新增'} ${plan.additions.length} 条${syncNote}）`
      );
      for (const add of plan.additions) {
        if (add.scope === 'mothership') {
          totalMothershipAdded++;
          mothershipSummary.push(`- \`/feed/${feed.id}\`（第 ${add.lineNumber} 行）→ \`[${add.anchor}](${add.url})\``);
          report.push(`- **[主站深链 → bambooindustry.com]** 第 ${add.lineNumber} 行：\`[${add.anchor}](${add.url})\``);
        } else {
          totalInternalAdded++;
          report.push(`- [站内互链] 第 ${add.lineNumber} 行：\`[${add.anchor}](${add.url})\``);
        }
        report.push(`  > ${add.snippet}`);
      }
      report.push('');
      console.log(`[RinBackfill] ${APPLY_MODE ? 'UPDATED' : 'PLANNED'} /feed/${feed.id} (+${plan.additions.length})`);
    } catch (err) {
      errors.push({ id, error: err.message });
      console.error(`[RinBackfill] ERROR /feed/${id}: ${err.message}`);
    }
  }

  report.splice(
    5,
    0,
    `- 检查文章数: **${targetIds.length}** 篇（跳过异常/单页: **${skippedCount}** 篇）`,
    `- 命中${APPLY_MODE ? '回写' : '拟修改'}篇数: **${updatedCount}** 篇（同步本地副本: **${localSyncedCount}** 篇）`,
    `- 站内互链: **${totalInternalAdded}** 条 | 主站深链: **${totalMothershipAdded}** 条 | 错误: **${errors.length}** 篇`
  );

  if (mothershipSummary.length > 0) {
    report.splice(10, 0, '', `## 主站深链总览（共 ${mothershipSummary.length} 篇）`, '', ...mothershipSummary, '');
  }

  if (errors.length > 0) {
    report.push('## 错误列表', '', ...errors.map((e) => `- \`/feed/${e.id}\`: ${e.error}`), '');
  }

  fs.writeFileSync(BACKUP_JSON_PATH, JSON.stringify(backups, null, 2) + '\n', 'utf8');
  fs.writeFileSync(REPORT_PATH, report.join('\n'), 'utf8');

  console.log('========================================');
  console.log(APPLY_MODE ? '✅ 线上回写完成' : '👀 预览与备份完成（未改动线上数据）');
  console.log(`检查: ${targetIds.length} | 跳过: ${skippedCount} | 命中: ${updatedCount} | 本地同步: ${localSyncedCount}`);
  console.log(`站内: +${totalInternalAdded} | 主站深链: +${totalMothershipAdded} | 错误: ${errors.length}`);
  console.log(`备份文件: ${BACKUP_JSON_PATH}`);
  console.log(`报告文件: ${REPORT_PATH}`);
  console.log('========================================');

  if (errors.length > 0) process.exit(1);
}

main().catch((err) => {
  console.error('[RinBackfill Fatal Error]', err.message);
  process.exit(1);
});
