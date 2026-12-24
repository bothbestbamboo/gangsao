import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// ===== 核心配置（按需调整）=====
const LOW_WATERMARK = 15;              // 待发布少于 15 条时触发补货
const TARGET_ADD_COUNT = 5;            // 每次目标补充 5 条
const CANDIDATE_COUNT = 12;            // 每轮让 Gemini 生成候选数
const MAX_GENERATION_ROUNDS = 2;       // 最多补跑几轮
const MAX_PROMPT_EXISTING_TITLES = 120;// 发给 Gemini 的历史标题上限（本地查重仍覆盖 100% 全量）
const ENABLE_SEMANTIC_REVIEW = true;   // 开启二次语义查重复核
const AUTO_GIT_SYNC = true;            // 正式运行时自动 pull / commit / push
const GIT_BRANCH = 'main';
// 无指定方向时，单批 5 条配额（A=露台主线, B=户外SPA, C=庭院光伏离网, D=户外/泳池房卫浴）
const CATEGORY_QUOTA = { A: 2, B: 1, C: 1, D: 1 };
const DEFAULT_BRIDGE_BY_CAT = {
  A: 'gangsao-core',
  B: 'xcspa',
  C: 'hssolar',
  D: 'chinabathtub',
};
const GEMINI_CLIENT_URL = 'file:///D:/gemini-auto-polish/gemini-web-client.mjs';
// ===============================

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const BACKUP_DIR = path.join(ROOT_DIR, 'generated-posts');
const TITLES_FILE = path.join(ROOT_DIR, 'scripts', 'titles.json');
const TITLES_BACKUP_FILE = path.join(ROOT_DIR, 'scripts', 'titles.bak.json');
const EXISTING_TITLES_FILE = path.join(ROOT_DIR, 'scripts', 'existing-titles.json');
const DEFAULT_PROMPT_FILE = path.join(ROOT_DIR, 'scripts', 'default-prompt.md');
const DIRECTIONS_FILE = path.join(ROOT_DIR, 'scripts', 'directions.json');
const PREVIEW_FILE = path.join(ROOT_DIR, 'scripts', 'titles-preview.json');

const FORCE_RUN = process.argv.includes('--force');
const DRY_RUN = process.argv.includes('--dry-run');

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'for', 'of', 'to', 'in', 'on', 'with', 'from',
  'vs', 'by', 'at', 'as', 'is', 'are', 'be', 'how', 'what', 'why', 'when', 'which',
  'your', 'you', 'that', 'this', 'here', 'must', 'know', 'before', 'buy', 'buying',
  'guide', 'complete', 'spec', 'specs', 'breakdown', 'comparison', 'compared',
  'pros', 'cons', 'tips', 'faq', 'checklist', 'reasons', 'common', 'avoid',
  'mistakes', 'outdoor', 'spaces', 'space', 'backyard', 'backyards', 'deck',
  'decks', 'decking', 'homes', 'home', 'better', 'long', 'term', 'real', 'right',
]);

const KNOWN_BRANDS = [
  'REBO', 'Ambooo', 'Zhuart', 'Eva-Last', 'MOSO', 'dassoXTR', 'dasso', 'Anos',
  'CaliFloors', 'Cali Bamboo', 'Trex', 'DeckGuardian', 'Dunn Lumber',
  'Lee Roy Jordan Lumber', 'Golden State Lumber', 'Timber Town',
  'HDG Building Materials', 'DecksGo', 'EcoGreenHaus', 'TimberTech', 'Azek',
  'Fiberon', 'MoistureShield', 'Hot Spring', 'Jacuzzi', 'Sundance',
];

const BANNED_TITLE_REGEX = /\b(ultimate|best|top\s+\d+|#1|no\.?\s*1|100%|guaranteed?|game[- ]changer|unlock|delve|tapestry|seamless|cutting[- ]edge|elevate|transform)\b/i;

function stripBom(str) {
  return String(str || '').replace(/^\uFEFF/, '');
}

function getBeijingTimestamp() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}:${map.second}`;
}

function isTaskPending(item) {
  if (!item) return false;
  if (item.published === true) return false;
  if (item.published === false) return true;
  return !item.title || !item.title.trim();
}

function unquoteYaml(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1).replace(/\\"/g, '"').trim();
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'").trim();
  }
  return s;
}

function extractTitleFromMarkdown(content) {
  const clean = stripBom(content);
  const fmMatch = clean.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    const titleLine = fmMatch[1].match(/^title:\s*(.+)$/m);
    if (titleLine) return unquoteYaml(titleLine[1]);
  }
  const h1Match = clean.match(/^#\s+(.+)$/m);
  return h1Match ? h1Match[1].trim() : '';
}

function normalizeText(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function simpleStem(word) {
  if (word.length >= 5 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length >= 4 && word.endsWith('s') && !/(ss|us|is|as|os)$/.test(word)) return word.slice(0, -1);
  return word;
}

function tokenize(str) {
  const norm = normalizeText(str);
  if (!norm) return new Set();
  const tokens = new Set();
  for (const raw of norm.split(/\s+/)) {
    if (raw.length < 2 || STOP_WORDS.has(raw)) continue;
    const stemmed = simpleStem(raw);
    if (stemmed.length >= 2 && !STOP_WORDS.has(stemmed)) tokens.add(stemmed);
  }
  return tokens;
}

function calcSimilarity(tokensA, tokensB) {
  if (tokensA.size === 0 || tokensB.size === 0) return { shared: 0, jaccard: 0, overlap: 0 };
  let shared = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) shared++;
  }
  const union = tokensA.size + tokensB.size - shared;
  const jaccard = union > 0 ? shared / union : 0;
  const overlap = shared / Math.min(tokensA.size, tokensB.size);
  return { shared, jaccard, overlap };
}

function scanExistingTitles(titlesList) {
  const byKey = new Map();

  if (fs.existsSync(BACKUP_DIR)) {
    const files = fs
      .readdirSync(BACKUP_DIR)
      .filter((f) => /\.(md|mdx)$/i.test(f) && !/^_?index\.(md|mdx)$/i.test(f));
    for (const file of files) {
      const title = extractTitleFromMarkdown(fs.readFileSync(path.join(BACKUP_DIR, file), 'utf8'));
      if (title) {
        byKey.set(file, { filename: file, finalTitle: title, topic: '', published: true });
      }
    }
  }

  let pendingCount = 0;
  const pendingTitles = [];
  titlesList.forEach((row, idx) => {
    const pending = isTaskPending(row);
    const rowFilename = String(row.filename || '').trim();
    const rowTitle = String(row.title || '').trim();
    const rowTopic = String(row.topic || '').trim();

    if (pending) {
      pendingCount++;
      if (rowTitle || rowTopic) pendingTitles.push(rowTitle || rowTopic);
    }

    const existing = rowFilename ? byKey.get(rowFilename) : null;
    if (existing) {
      if (rowTitle && !existing.finalTitle) existing.finalTitle = rowTitle;
      if (rowTopic && rowTopic !== existing.finalTitle) existing.topic = rowTopic;
      existing.published = !pending;
    } else {
      const primary = rowTitle || rowTopic;
      const key = rowFilename || `queue-${idx + 1}`;
      byKey.set(key, {
        filename: rowFilename,
        finalTitle: primary,
        topic: rowTopic && rowTopic !== primary ? rowTopic : '',
        published: !pending,
      });
    }
  });

  const dedupSet = new Set();
  for (const entry of byKey.values()) {
    if (entry.finalTitle) dedupSet.add(entry.finalTitle);
    if (entry.topic) dedupSet.add(entry.topic);
  }

  return {
    entries: Array.from(byKey.values()),
    dedupTitles: Array.from(dedupSet),
    pendingTitles,
    pendingCount,
  };
}

function selectTitlesForPrompt(rollingTitles, priorityTitles, maxCount) {
  if (rollingTitles.length <= maxCount) return rollingTitles;

  const picked = [];
  const seen = new Set();
  const add = (t) => {
    if (!t || seen.has(t) || picked.length >= maxCount) return;
    seen.add(t);
    picked.push(t);
  };

  for (const t of priorityTitles) add(t);
  for (let i = rollingTitles.length - 1; i >= 0 && picked.length < maxCount; i--) {
    add(rollingTitles[i]);
  }
  return picked;
}

function saveExistingSnapshot(scanResult) {
  const output = {
    updatedAt: new Date().toISOString(),
    stats: {
      totalRecords: scanResult.entries.length,
      uniqueTitlesForDedup: scanResult.dedupTitles.length,
      unpublishedInQueue: scanResult.pendingCount,
      lowWatermark: LOW_WATERMARK,
      needReplenish: scanResult.pendingCount < LOW_WATERMARK,
    },
    entries: scanResult.entries,
    dedupTitles: scanResult.dedupTitles,
  };
  writeJsonAtomic(EXISTING_TITLES_FILE, output);
}

function detectCoveredBrands(dedupTitles) {
  const normalizedAll = dedupTitles.map((t) => normalizeText(t));
  const covered = [];
  for (const brand of KNOWN_BRANDS) {
    const bNorm = normalizeText(brand);
    if (!bNorm) continue;
    const pattern = new RegExp(`\\b${bNorm.replace(/\s+/g, '\\s+')}\\b`);
    if (normalizedAll.some((t) => pattern.test(t))) covered.push(brand);
  }
  return Array.from(new Set(covered));
}

function loadDirections() {
  if (!fs.existsSync(DIRECTIONS_FILE)) return [];
  try {
    const data = JSON.parse(stripBom(fs.readFileSync(DIRECTIONS_FILE, 'utf8')));
    return Array.isArray(data) ? data : [];
  } catch (err) {
    console.warn(`[警告] 读取 directions.json 失败，将走默认兜底提示词: ${err.message}`);
    return [];
  }
}

function buildGenerationPrompt({ template, promptTitles, coveredBrands, activeDirection, candidateCount, targetCount }) {
  const extraDirection = activeDirection
    ? `Prioritize this topic direction (if it cannot fill all candidates, mix in Categories A to D for variety):\n- Direction: ${activeDirection.direction}\n- Target market: ${activeDirection.targetMarket || 'Global'}`
    : 'No extra direction specified. Balance across A (40% outdoor decking), B (25% outdoor spa/sauna decks), C (20% backyard solar and off-grid living), and D (15% outdoor/pool-house bath wet zones).';

  return template
    .replaceAll('{{CANDIDATE_COUNT}}', String(candidateCount))
    .replaceAll('{{TARGET_COUNT}}', String(targetCount))
    .replaceAll('{{EXTRA_DIRECTION}}', extraDirection)
    .replaceAll('{{COVERED_BRANDS}}', coveredBrands.length > 0 ? coveredBrands.join(', ') : 'None')
    .replaceAll('{{EXISTING_TITLES}}', promptTitles.join('\n'));
}

function cleanField(str) {
  return String(str || '')
    .replace(/^\*\*|\*\*$/g, '')
    .replace(/^`|`$/g, '')
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractJsonArrayFallback(rawText) {
  let cleaned = String(rawText || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const firstBracket = cleaned.indexOf('[');
  const lastBracket = cleaned.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    const parsed = JSON.parse(cleaned.slice(firstBracket, lastBracket + 1));
    if (Array.isArray(parsed)) return parsed;
  }

  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const obj = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    const arrVal = Object.values(obj).find((v) => Array.isArray(v));
    if (arrVal) return arrVal;
  }

  throw new Error('未在模型回复中解析到有效标题行（IDEA: A-D | Bridge | Title | DiffNote）');
}

function parseCandidateLines(rawText) {
  const lines = String(rawText || '').split(/\r?\n/);
  const items = [];
  const seen = new Set();

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || !line.includes('|')) continue;
    if (/^\|?[\s:-]+\|[\s|:-]+$/.test(line)) continue;

    line = line
      .replace(/^[-*•]+\s*/, '')
      .replace(/^\d+[.)、]\s*/, '')
      .replace(/^\*\*|\*\*$/g, '')
      .replace(/^\|+|\|+$/g, '')
      .trim();

    line = line.replace(/^\*{0,2}IDEA\*{0,2}\s*[:：]\s*/i, '').trim();

    const parts = line.split('|').map((p) => cleanField(p));
    if (parts.length < 2) continue;

    let catIdx = -1;
    if (/^(?:Category\s*)?([A-D])$/i.test(parts[0])) {
      catIdx = 0;
    } else if (parts.length >= 3 && /^(?:Category\s*)?([A-D])$/i.test(parts[1])) {
      catIdx = 1;
    } else {
      continue;
    }

    const category = parts[catIdx].match(/([A-D])$/i)[1].toUpperCase();
    const rest = parts.slice(catIdx + 1);
    let bridgeTarget = DEFAULT_BRIDGE_BY_CAT[category] || '';
    let title = '';
    let diffNote = '';

    if (
      rest.length >= 3 &&
      /^(gangsao-core|xcspa|hssolar|chinabathtub)$/i.test(rest[0])
    ) {
      bridgeTarget = rest[0].toLowerCase();
      title = rest[1] || '';
      diffNote = rest.slice(2).join(' | ').trim();
    } else if (rest.length >= 3 && rest[0].length <= 20 && !rest[0].includes(':') && rest[1].length >= 30) {
      bridgeTarget = rest[0];
      title = rest[1] || '';
      diffNote = rest.slice(2).join(' | ').trim();
    } else {
      title = rest[0] || '';
      diffNote = rest.slice(1).join(' | ').trim();
    }

    if (!title) continue;
    if (/^(example title|english title|<english title>|title)$/i.test(title)) continue;
    if (title.includes('Example Title Placeholder')) continue;

    const normKey = normalizeText(title);
    if (!normKey || seen.has(normKey)) continue;
    seen.add(normKey);

    items.push({ title, category, bridgeTarget, diffNote });
  }

  if (items.length > 0) return items;
  return extractJsonArrayFallback(rawText);
}

function parseReviewLines(rawText) {
  const resultMap = new Map();
  const lines = String(rawText || '').split(/\r?\n/);

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || !line.includes('|')) continue;
    if (/^\|?[\s:-]+\|[\s|:-]+$/.test(line)) continue;

    line = line
      .replace(/^[-*•]+\s*/, '')
      .replace(/^\*\*|\*\*$/g, '')
      .replace(/^\|+|\|+$/g, '')
      .trim();

    line = line.replace(/^\*{0,2}REVIEW\*{0,2}\s*[:：]\s*/i, '').trim();

    const parts = line.split('|').map((p) => cleanField(p));
    if (parts.length < 2) continue;

    const idxMatch = parts[0].match(/(\d+)/);
    if (!idxMatch) continue;
    const index = Number(idxMatch[1]);

    const decision = parts[1].toUpperCase();
    if (!/(KEEP|DROP|TRUE|FALSE|保留|剔除)/.test(decision)) continue;

    const keep = /(KEEP|TRUE|保留)/.test(decision) && !/(DROP|FALSE|剔除)/.test(decision);
    const reason = parts.slice(2).join(' | ').trim();
    if (/^brief reason here$/i.test(reason)) continue;

    resultMap.set(index, { index, keep, reason });
  }

  if (resultMap.size > 0) return resultMap;

  const cleaned = String(rawText || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    if (Array.isArray(parsed.results)) {
      for (const r of parsed.results) {
        if (typeof r.index === 'number') {
          resultMap.set(r.index, {
            index: r.index,
            keep: r.keep !== false,
            reason: r.reason || '',
          });
        }
      }
    }
  }

  return resultMap;
}

function filterByHardRules(candidates, referenceTitles) {
  const refNorms = new Set(referenceTitles.map((t) => normalizeText(t)));
  const refTokenList = referenceTitles.map((t) => ({ title: t, tokens: tokenize(t) }));
  const accepted = [];
  const rejected = [];

  for (const item of candidates) {
    const title = String(item?.title || '').replace(/\s+/g, ' ').trim();
    if (!title) {
      rejected.push({ title: '(空)', reason: '标题为空' });
      continue;
    }
    if (title.length < 38 || title.length > 85) {
      rejected.push({ title, reason: `长度越界（${title.length} 字符，要求 38–85）` });
      continue;
    }
    if (/[~～]/.test(title)) {
      rejected.push({ title, reason: '包含禁用波浪号 ~ / ～' });
      continue;
    }
    if (/\[\d+(?:,\s*\d+)*\]/.test(title)) {
      rejected.push({ title, reason: '包含引用编号' });
      continue;
    }
    if (BANNED_TITLE_REGEX.test(title)) {
      rejected.push({ title, reason: '包含禁用夸大词' });
      continue;
    }

    const norm = normalizeText(title);
    if (refNorms.has(norm)) {
      rejected.push({ title, reason: '与现有标题精确重复' });
      continue;
    }

    const candTokens = tokenize(title);
    let hitTitle = '';
    let hitReason = '';
    for (const ref of refTokenList) {
      const sim = calcSimilarity(candTokens, ref.tokens);
      const minSize = Math.min(candTokens.size, ref.tokens.size);
      if (sim.jaccard >= 0.55 || (minSize >= 3 && sim.overlap >= 0.75)) {
        hitTitle = ref.title;
        hitReason = `词面重合过高 (Jaccard=${sim.jaccard.toFixed(2)}, Overlap=${sim.overlap.toFixed(2)})`;
        break;
      }
    }
    if (hitTitle) {
      rejected.push({ title, reason: `${hitReason} -> "${hitTitle}"` });
      continue;
    }

    refNorms.add(norm);
    refTokenList.push({ title, tokens: candTokens });
    accepted.push({ ...item, title });
  }

  return { accepted, rejected };
}

function findTopSimilarTitles(targetTitle, poolTitles, topK = 5) {
  const targetTokens = tokenize(targetTitle);
  return poolTitles
    .map((t) => {
      const sim = calcSimilarity(targetTokens, tokenize(t));
      return { title: t, score: sim.overlap * 0.6 + sim.jaccard * 0.4 };
    })
    .filter((x) => x.score > 0.12)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((x) => x.title);
}

function pickWithQuota(candidates, currentSelected, targetCount, quota) {
  const counts = { A: 0, B: 0, C: 0, D: 0 };
  for (const s of currentSelected) {
    const c = String(s.category || '').trim().toUpperCase();
    if (c in counts) counts[c]++;
  }
  const picked = [];
  const leftover = [];
  for (const item of candidates) {
    const c = String(item.category || '').trim().toUpperCase();
    if (c in quota && counts[c] < quota[c]) {
      picked.push(item);
      counts[c]++;
    } else {
      leftover.push(item);
    }
  }
  return [...picked, ...leftover].slice(0, Math.max(0, targetCount - currentSelected.length));
}

async function runSemanticReview(candidates, referenceTitles, requestGeminiWeb) {
  if (!ENABLE_SEMANTIC_REVIEW || candidates.length === 0) return candidates;

  const listBlock = candidates
    .map((c, idx) => {
      const similar = findTopSimilarTitles(c.title, referenceTitles, 5);
      const simText = similar.length > 0 ? similar.join(' ; ') : '(none)';
      return `${idx}. Candidate [${c.category || '?'} -> ${c.bridgeTarget || ''}]: ${c.title}\n   Similar existing: ${simText}`;
    })
    .join('\n');

  const reviewPrompt = `
Review the following candidate blog titles for a backyard decking, patio renovation, and outdoor living blog:
1. Check whether each candidate duplicates the search intent of its "Similar existing" titles or another candidate in this batch.
2. Check Category C (solar) and Category D (bath) titles: they must stay tied to outdoor patios, decks, pool houses, or off-grid cabins; mark DROP if a title focuses purely on industrial solar hardware (such as container BESS liquid cooling or MC4 crimping) or purely indoor bathroom plumbing.

Rules:
- Mark KEEP if the topic, brand angle, or outdoor engineering question is clearly distinct and fits the backyard/patio positioning.
- Mark DROP if it repeats an existing topic, overlaps heavily with another candidate in this batch (keep only the better one), or drifts off-topic.

Candidates to review:
${listBlock}

Output ONLY plain text lines (no JSON, no table, no intro or summary). One line per index using this exact format:
REVIEW: <index> | <KEEP or DROP> | <short reason>

Format example (do not copy):
REVIEW: 0 | KEEP | Brief reason here
`.trim();

  try {
    console.log(`[语义复核] 正在对 ${candidates.length} 条通过硬筛选的候选做重复度与定位复核...`);
    const raw = await requestGeminiWeb(reviewPrompt, 'REVIEW:', ROOT_DIR);
    const resultMap = parseReviewLines(raw);

    const kept = [];
    candidates.forEach((c, idx) => {
      const verdict = resultMap.get(idx);
      if (verdict && verdict.keep === false) {
        console.log(`  [语义剔除] ${c.title} | 理由: ${verdict.reason || '意图重复/定位偏离'}`);
      } else {
        kept.push({ ...c, reviewReason: verdict?.reason || '通过复核' });
      }
    });
    return kept;
  } catch (err) {
    console.warn(`[警告] 语义复核调用或解析失败，回退保留硬筛选结果: ${err.message}`);
    return candidates;
  }
}

function writeJsonAtomic(filePath, dataObj) {
  const jsonStr = `${JSON.stringify(dataObj, null, 2)}\n`;
  JSON.parse(jsonStr);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, jsonStr, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' };

function gitPullSafe() {
  if (!AUTO_GIT_SYNC || DRY_RUN) return;
  try {
    console.log('[Git] 拉取仓库最新状态...');
    execSync(`git pull --rebase --autostash origin ${GIT_BRANCH}`, {
      cwd: ROOT_DIR, stdio: 'inherit', timeout: 60000, env: GIT_ENV,
    });
  } catch (err) {
    console.warn(`[Git] pull 失败（继续使用本地文件执行）: ${err.message}`);
  }
}

function gitCommitAndPush(files, addedCount) {
  if (!AUTO_GIT_SYNC || DRY_RUN) return;
  try {
    const existingFiles = files.filter((f) => fs.existsSync(f)).map((f) => path.relative(ROOT_DIR, f));
    if (existingFiles.length === 0) return;

    const addArgs = existingFiles.map((f) => `"${f}"`).join(' ');
    execSync(`git add -- ${addArgs}`, { cwd: ROOT_DIR, stdio: 'inherit', env: GIT_ENV });

    const staged = execSync('git diff --cached --name-only', { cwd: ROOT_DIR, encoding: 'utf8', env: GIT_ENV }).trim();
    if (!staged) {
      console.log('[Git] 无变更需要提交。');
      return;
    }

    execSync(`git commit -m "chore(titles): auto append ${addedCount} planned titles"`, {
      cwd: ROOT_DIR, stdio: 'inherit', env: GIT_ENV,
    });
    execSync(`git pull --rebase --autostash origin ${GIT_BRANCH}`, {
      cwd: ROOT_DIR, stdio: 'inherit', timeout: 60000, env: GIT_ENV,
    });
    execSync(`git push origin ${GIT_BRANCH}`, {
      cwd: ROOT_DIR, stdio: 'inherit', timeout: 60000, env: GIT_ENV,
    });
    console.log('[Git] 推送成功！');
  } catch (err) {
    console.error(`[Git] 自动提交/推送失败，可稍后手动处理: ${err.message}`);
  }
}

async function main() {
  console.log(`=== 自动补标题任务启动 [gangsao.com] (${getBeijingTimestamp()}) ===`);
  console.log(`模式: ${DRY_RUN ? '试运行(DRY_RUN，不修改 titles.json)' : '正式写入'} | 强制补货: ${FORCE_RUN ? '是' : '否'}`);

  gitPullSafe();

  if (!fs.existsSync(TITLES_FILE)) {
    throw new Error(`未找到 titles.json: ${TITLES_FILE}`);
  }
  if (!fs.existsSync(DEFAULT_PROMPT_FILE)) {
    throw new Error(`未找到 default-prompt.md: ${DEFAULT_PROMPT_FILE}`);
  }

  const titlesList = JSON.parse(stripBom(fs.readFileSync(TITLES_FILE, 'utf8')));
  const initialScan = scanExistingTitles(titlesList);

  console.log(`历史+待发去重标题池: ${initialScan.dedupTitles.length} 条 | 当前待发布: ${initialScan.pendingCount} 条 | 补货阈值: < ${LOW_WATERMARK}`);

  if (!FORCE_RUN && initialScan.pendingCount >= LOW_WATERMARK) {
    console.log(`当前库存充足（${initialScan.pendingCount} >= ${LOW_WATERMARK}），无需调用 Gemini，正常退出。`);
    if (!DRY_RUN) saveExistingSnapshot(initialScan);
    return;
  }

  const { requestGeminiWeb } = await import(GEMINI_CLIENT_URL);
  const template = stripBom(fs.readFileSync(DEFAULT_PROMPT_FILE, 'utf8'));
  const directions = loadDirections();
  const activeDirectionIdx = directions.findIndex((d) => d && d.status === 'pending' && d.direction);
  const activeDirection = activeDirectionIdx !== -1 ? directions[activeDirectionIdx] : null;
  const coveredBrands = detectCoveredBrands(initialScan.dedupTitles);

  console.log(`选题来源: ${activeDirection ? `新方向池 [${activeDirection.id || '未编号'}]` : 'default-prompt.md 多主题桥接兜底 (A:2 B:1 C:1 D:1)'}`);
  if (coveredBrands.length > 0) console.log(`已自动识别覆盖品牌/经销商: ${coveredBrands.join(', ')}`);

  const selected = [];
  const rollingReferenceTitles = [...initialScan.dedupTitles];
  const priorityTitles = [...initialScan.pendingTitles];

  for (let round = 1; round <= MAX_GENERATION_ROUNDS && selected.length < TARGET_ADD_COUNT; round++) {
    const need = TARGET_ADD_COUNT - selected.length;
    const askCount = Math.max(CANDIDATE_COUNT, need * 2);
    const promptTitles = selectTitlesForPrompt(
      rollingReferenceTitles,
      priorityTitles,
      MAX_PROMPT_EXISTING_TITLES
    );
    console.log(
      `\n[生成第 ${round}/${MAX_GENERATION_ROUNDS} 轮] 目标还差 ${need} 条，向 Gemini 请求 ${askCount} 条候选（附带 ${promptTitles.length}/${rollingReferenceTitles.length} 条去重参考）...`
    );

    const prompt = buildGenerationPrompt({
      template,
      promptTitles,
      coveredBrands,
      activeDirection,
      candidateCount: askCount,
      targetCount: need,
    });

    let candidates = [];
    try {
      const raw = await requestGeminiWeb(prompt, 'IDEA:', ROOT_DIR);
      candidates = parseCandidateLines(raw);
      console.log(`收到候选 ${candidates.length} 条。`);
    } catch (err) {
      console.warn(`[警告] 第 ${round} 轮调用或解析失败: ${err.message}`);
      continue;
    }

    const { accepted, rejected } = filterByHardRules(candidates, rollingReferenceTitles);
    for (const r of rejected) {
      console.log(`  [硬过滤剔除] ${r.title} | ${r.reason}`);
    }
    console.log(`硬规则通过: ${accepted.length} 条（剔除 ${rejected.length} 条）`);

    const reviewed = await runSemanticReview(accepted, rollingReferenceTitles, requestGeminiWeb);
    const toTake = activeDirection
      ? reviewed.slice(0, TARGET_ADD_COUNT - selected.length)
      : pickWithQuota(reviewed, selected, TARGET_ADD_COUNT, CATEGORY_QUOTA);

    for (const item of toTake) {
      selected.push(item);
      rollingReferenceTitles.push(item.title);
      priorityTitles.push(item.title);
      console.log(`  [入选 ${selected.length}/${TARGET_ADD_COUNT}] [${item.category || '?'} -> ${item.bridgeTarget || ''}] ${item.title}`);
    }
  }

  if (selected.length === 0) {
    throw new Error('经过多轮生成与查重筛选，未获得任何可用标题，本次不修改 titles.json。');
  }

  if (selected.length < TARGET_ADD_COUNT) {
    console.warn(`[提示] 本次仅筛选出 ${selected.length}/${TARGET_ADD_COUNT} 条达标标题。`);
  }

  // 严格对齐 gangsao.com/scripts/titles.json 待发布字段格式（写入 topic 字段）
  const newEntries = selected.map((item) => ({
    topic: item.title,
    published: false,
  }));

  if (DRY_RUN) {
    const preview = {
      generatedAt: getBeijingTimestamp(),
      directionUsed: activeDirection ? activeDirection.direction : 'default-prompt.md (A:2 B:1 C:1 D:1)',
      selectedDetails: selected,
      wouldAppendToTitlesJson: newEntries,
    };
    writeJsonAtomic(PREVIEW_FILE, preview);
    console.log(`\n[试运行完成] 未修改 titles.json，预览结果已保存至: ${PREVIEW_FILE}`);
    return;
  }

  fs.copyFileSync(TITLES_FILE, TITLES_BACKUP_FILE);

  const updatedTitlesList = [...titlesList, ...newEntries];
  if (updatedTitlesList.length !== titlesList.length + newEntries.length) {
    throw new Error('条数校验异常，放弃写入！');
  }
  writeJsonAtomic(TITLES_FILE, updatedTitlesList);
  console.log(`\n[写入成功] 已向 titles.json 追加 ${newEntries.length} 条待发布标题（topic 字段）。`);

  const filesToCommit = [TITLES_FILE, EXISTING_TITLES_FILE];
  if (activeDirection && activeDirectionIdx !== -1) {
    directions[activeDirectionIdx] = {
      ...activeDirection,
      status: 'used',
      usedAt: getBeijingTimestamp(),
    };
    writeJsonAtomic(DIRECTIONS_FILE, directions);
    filesToCommit.push(DIRECTIONS_FILE);
    console.log(`[方向更新] 已标记方向 "${activeDirection.id || activeDirectionIdx}" 为 used。`);
  }

  const finalScan = scanExistingTitles(updatedTitlesList);
  saveExistingSnapshot(finalScan);

  gitCommitAndPush(filesToCommit, newEntries.length);
  console.log('=== 补标题任务完成 ===');
}

main().catch((err) => {
  console.error('自动补标题任务终止：', err);
  process.exit(1);
});
