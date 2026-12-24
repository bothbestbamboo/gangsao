import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

// gangsao.com 线上后台发文，本地备份在 generated-posts/
const BACKUP_DIR = path.join(ROOT_DIR, 'generated-posts');
const TITLES_JSON_PATH = path.join(ROOT_DIR, 'scripts', 'titles.json');
const OUTPUT_PATH = path.join(ROOT_DIR, 'scripts', 'existing-titles.json');
const LOW_WATERMARK = 15;

function stripBom(str) {
  return String(str || '').replace(/^\uFEFF/, '');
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

function isTaskPending(item) {
  if (!item) return false;
  if (item.published === true) return false;
  if (item.published === false) return true;
  return !item.title || !item.title.trim();
}

function main() {
  if (!fs.existsSync(TITLES_JSON_PATH)) {
    throw new Error(`未找到 titles.json: ${TITLES_JSON_PATH}`);
  }

  const byKey = new Map();
  let mdFiles = 0;
  let mdExtracted = 0;
  const failed = [];

  if (fs.existsSync(BACKUP_DIR)) {
    const files = fs.readdirSync(BACKUP_DIR).filter((f) => /\.(md|mdx)$/i.test(f) && !/^_?index\.(md|mdx)$/i.test(f));
    mdFiles = files.length;
    for (const file of files) {
      const content = fs.readFileSync(path.join(BACKUP_DIR, file), 'utf8');
      const title = extractTitleFromMarkdown(content);
      if (title) {
        mdExtracted++;
        byKey.set(file, {
          filename: file,
          finalTitle: title,
          topic: '',
          published: true,
        });
      } else {
        failed.push(file);
      }
    }
  } else {
    console.warn(`⚠️ 未找到本地备份目录: ${BACKUP_DIR}，本次仅从 titles.json 提取。`);
  }

  let unpublishedCount = 0;
  const list = JSON.parse(stripBom(fs.readFileSync(TITLES_JSON_PATH, 'utf8')));
  list.forEach((row, idx) => {
    const pending = isTaskPending(row);
    if (pending) unpublishedCount++;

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

  const allEntries = Array.from(byKey.values());
  const uniqueTitleSet = new Set();
  for (const e of allEntries) {
    if (e.finalTitle) uniqueTitleSet.add(e.finalTitle);
    if (e.topic) uniqueTitleSet.add(e.topic);
  }

  const output = {
    updatedAt: new Date().toISOString(),
    stats: {
      mdFiles,
      mdExtracted,
      mdFailed: failed.length,
      totalRecords: allEntries.length,
      uniqueTitlesForDedup: uniqueTitleSet.size,
      unpublishedInQueue: unpublishedCount,
      lowWatermark: LOW_WATERMARK,
      needReplenish: unpublishedCount < LOW_WATERMARK,
    },
    entries: allEntries,
    dedupTitles: Array.from(uniqueTitleSet),
  };

  fs.writeFileSync(OUTPUT_PATH, `${JSON.stringify(output, null, 2)}\n`, 'utf8');

  console.log('=== 扫描完成 (gangsao.com) ===');
  console.log(`本地备份 MD 文件总数: ${mdFiles} | 成功提取标题: ${mdExtracted} | 失败: ${failed.length}`);
  if (failed.length > 0) console.log('提取失败文件（前10个）:', failed.slice(0, 10));
  console.log(`合并后总记录(含待发): ${output.stats.totalRecords} | 去重标题池: ${output.stats.uniqueTitlesForDedup}`);
  console.log(`当前待发布条数: ${unpublishedCount}（阈值 < ${LOW_WATERMARK}，是否需要补货: ${output.stats.needReplenish ? '是' : '否'}）`);
  console.log(`已输出至: ${OUTPUT_PATH}`);
}

main();
