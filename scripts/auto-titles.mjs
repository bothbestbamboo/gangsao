import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// ===== 核心配置（按需调整）=====
const LOW_WATERMARK = 15;            // 待发布少于 15 条时触发补货
const TARGET_ADD_COUNT = 5;          // 每次目标补充 5 条
const CANDIDATE_COUNT = 12;          // 每轮让 Gemini 生成候选数
const MAX_GENERATION_ROUNDS = 2;     // 最多补跑几轮
const ENABLE_SEMANTIC_REVIEW = true; // 开启二次语义查重复核
const AUTO_GIT_SYNC = true;          // 正式运行时自动 pull / commit / push
const GIT_BRANCH = 'main';
// 无指定方向时，单批 5 条配额（A=露台主线, B=户外SPA, C=庭院光伏离网, D=户外/泳池房卫浴）
const CATEGORY_QUOTA = { A: 2, B: 1, C: 1, D: 1 };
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
    const files = fs.readdirSync(BACKUP_DIR).filter((f) => /\.(md|mdx)$/i.test(f));
    for (const file of files) {
      const title = extractTitleFromMarkdown(fs.readFileSync(path.join(BACKUP_DIR, file), 'utf8'));
      if (title) {
        byKey.set(file, { filename: file, finalTitle: title, topic: '', published: true });
      }
    }
  }

  let pendingCount = 0;
  titlesList.forEach((row, idx) => {
    const pending = isTaskPending(row);
    if (pending) pendingCount++;

    const rowFilename = String(row.filename || '').trim();
    const rowTitle = String(row.title || '').trim();
    const rowTopic = String(row.topic || '').trim();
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
    pendingCount,
  };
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

function buildGenerationPrompt({ template, dedupTitles, coveredBrands, activeDirection, candidateCount, targetCount }) {
  const extraDirection = activeDirection
    ? `请优先围绕以下新选题方向规划（如该方向不足以撑起全部候选，可少量结合 A–D 分类拉开差异）：\n- 方向内容：${activeDirection.direction}\n- 目标市场：${activeDirection.targetMarket || 'Global'}`
    : '本次无额外指定方向，请严格按 A（户外露台主线 40%）、B（户外 SPA/桑拿露台 25%）、C（庭院光伏离网 20%）、D（户外/泳池房卫浴 15%）交错规划。';

  return template
    .replaceAll('{{CANDIDATE_COUNT}}', String(candidateCount))
    .replaceAll('{{TARGET_COUNT}}', String(targetCount))
    .replaceAll('{{EXTRA_DIRECTION}}', extraDirection)
    .replaceAll('{{COVERED_BRANDS}}', coveredBrands.length > 0 ? coveredBrands.join(', ') : '暂无')
    .replaceAll('{{EXISTING_TITLES}}', dedupTitles.join('\n'));
}

function extractJsonArray(rawText) {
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

  throw new Error('未在模型回复中找到合法 JSON 数组');
}

function extractJsonObject(rawText) {
  let cleaned = String(rawText || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) {
    throw new Error('未在模型回复中找到合法 JSON 对象');
  }
  return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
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

  const payload = candidates.map((c, idx) => ({
    index: idx,
    candidate: c.title,
    category: c.category || '',
    bridgeTarget: c.bridgeTarget || '',
    similarExisting: findTopSimilarTitles(c.title, referenceTitles, 5),
  }));

  const reviewPrompt = `
你是 www.gangsao.com（欧美庭院工程、露台翻新与户外生活博客）的资深英文 SEO 主编。请审核以下候选标题：
1. 是否与各自对应的 similarExisting（现有文章与排队 topic）或本批其他候选存在“搜索意图高度重叠 / 换皮重复”。
2. C 类（光伏能源）和 D 类（卫浴）标题是否自然挂钩“户外庭院 / 露台 / 泳池房 / 离网木屋”场景：如果硬写纯室内工业光伏器件（如集装箱储能液冷、MC4 压接）或纯室内马桶细节，判 keep: false。

判断标准：主题、品牌切角、工程问题明显不同且契合户外庭院定位，判 keep: true；重复或严重跑题判 keep: false。

待审核清单：
${JSON.stringify(payload, null, 2)}

只输出纯 JSON 对象，不要附加任何解释或表格：
{
  "results": [
    { "index": 0, "keep": true, "reason": "简短中文理由" }
  ]
}
`.trim();

  try {
    console.log(`[语义复核] 正在对 ${candidates.length} 条通过硬筛选的候选做重复度与定位复核...`);
    const raw = await requestGeminiWeb(reviewPrompt, '"results"', ROOT_DIR);
    const parsed = extractJsonObject(raw);
    const resultMap = new Map();
    if (Array.isArray(parsed.results)) {
      for (const r of parsed.results) {
        if (typeof r.index === 'number') resultMap.set(r.index, r);
      }
    }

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
  let rollingReferenceTitles = [...initialScan.dedupTitles];

  for (let round = 1; round <= MAX_GENERATION_ROUNDS && selected.length < TARGET_ADD_COUNT; round++) {
    const need = TARGET_ADD_COUNT - selected.length;
    const askCount = Math.max(CANDIDATE_COUNT, need * 2);
    console.log(`\n[生成第 ${round}/${MAX_GENERATION_ROUNDS} 轮] 目标还差 ${need} 条，向 Gemini 请求 ${askCount} 条候选...`);

    const prompt = buildGenerationPrompt({
      template,
      dedupTitles: rollingReferenceTitles,
      coveredBrands,
      activeDirection,
      candidateCount: askCount,
      targetCount: need,
    });

    let candidates = [];
    try {
      const raw = await requestGeminiWeb(prompt, '"diffNote"', ROOT_DIR);
      candidates = extractJsonArray(raw);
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
