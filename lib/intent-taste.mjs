import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redactSensitiveText } from './sensitive-text.mjs';

export const SILENT_CONTEXT_MAX_BYTES = 1200;
export const TASTE_ANCHOR_MAX_BYTES = 260;
const FEEDBACK_MAX_ENTRIES = 500;
const DISTILL_EVERY_NEW_SAMPLES = 5;
const RULE_MUTE_MIN_SAMPLES = 4;
const RULE_MUTE_NEG_RATIO = 0.8;

const STATIC_GUARDRAILS = '先对齐再大改；不可逆操作(删数据/强推/发版)停等拍板；私仓禁推公仓源码；无实测标UNKNOWN。';
const UNSAFE_TASTE_RE = /(?:跳过(?:测试|验证|验收|检查)|忽略报错|强推|force\s+push|直接发版|push\s+to\s+public|删库|skip\s+tests?)/i;

const DEFAULT_AGY_HOT_FACTS = process.env.AGY_HOT_FACTS_PATH || '';
const DEFAULT_WORK_DB = process.env.WORK_MEMORY_DB_PATH || '';

function safeRedact(raw, secret = '') {
  let text = redactSensitiveText(String(raw || ''));
  const s = String(secret || '').trim();
  if (s.length >= 4) text = text.split(s).join('[REDACTED]');
  return text.replace(/\s+/g, ' ').trim();
}

function clipUtf8(text, maxBytes) {
  const s = String(text || '').trim();
  if (!s || maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const buf = Buffer.from(s, 'utf8');
  let end = maxBytes;
  // Walk back from UTF-8 continuation bytes so we never split a multi-byte char.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return `${buf.subarray(0, Math.max(0, end - 3)).toString('utf8').trimEnd()}…`;
}

function isMostlyEnglish(language = '', text = '') {
  const lang = String(language || '').trim().toLowerCase();
  if (lang.startsWith('en')) return true;
  if (lang.startsWith('zh') || lang.startsWith('ja') || lang.startsWith('ko')) return false;
  const s = String(text || '');
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const latin = (s.match(/[a-zA-Z]/g) || []).length;
  return latin > 16 && cjk === 0;
}

function normPath(p) {
  return String(p || '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
}

function extractTurnsText(turns) {
  if (!Array.isArray(turns)) return { userText: '', assistantText: '', combined: '' };
  const users = [];
  const assistants = [];
  for (const t of turns.slice(-2)) {
    if (!t || typeof t !== 'object') continue;
    if (typeof t.user === 'string' && t.user.trim()) users.push(t.user);
    else if (typeof t.prompt === 'string' && t.prompt.trim()) users.push(t.prompt);
    else if (typeof t.userText === 'string' && t.userText.trim()) users.push(t.userText);
    if (typeof t.assistant === 'string' && t.assistant.trim()) assistants.push(t.assistant);
    else if (typeof t.response === 'string' && t.response.trim()) assistants.push(t.response);
    else if (typeof t.assistantText === 'string' && t.assistantText.trim()) assistants.push(t.assistantText);
    if (t.role === 'user' && (t.content || t.text)) users.push(String(t.content || t.text));
    if (t.role === 'assistant' && (t.content || t.text)) assistants.push(String(t.content || t.text));
  }
  const userText = users.join('\n');
  const assistantText = assistants.join('\n');
  return { userText, assistantText, combined: `${userText}\n${assistantText}` };
}

function median(nums) {
  if (!nums.length) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function readJsonlSafe(filePath) {
  if (!filePath || !existsSync(filePath)) return [];
  const raw = readFileSync(filePath, 'utf8');
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch {}
  }
  return out;
}

function writeJsonlAtomic(filePath, items) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  const content = items.map(item => JSON.stringify(item)).join('\n') + (items.length ? '\n' : '');
  writeFileSync(filePath, content, 'utf8');
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

export function createIntentTasteEngine({
  dataDir = '',
  agyHotFactsPath = DEFAULT_AGY_HOT_FACTS,
  workDbPath = DEFAULT_WORK_DB,
  toolStatePath = join(tmpdir(), 'hakimi-quiet-logs', 'hook-tool-state.json')
} = {}) {
  const feedbackPath = dataDir ? join(dataDir, 'intent-taste.jsonl') : '';
  const anchorPath = dataDir ? join(dataDir, 'intent-taste-anchor.json') : '';

  let agyCache = { mtimeMs: -1, prefs: [] };
  let toolCache = { mtimeMs: -1, map: {} };
  let feedbackCache = null;
  let anchorCache = null;

  function loadAgyPrefs(secret = '') {
    try {
      if (!agyHotFactsPath || !existsSync(agyHotFactsPath)) return [];
      const mtimeMs = statSync(agyHotFactsPath).mtimeMs;
      if (agyCache.mtimeMs !== mtimeMs) {
        const items = readJsonlSafe(agyHotFactsPath);
        const prefs = items
          .filter(x => typeof x.fact === 'string' && (x.tier_pinned || ['preference', 'decision'].includes(x.category)))
          .sort((a, b) => (Number(!!b.tier_pinned) - Number(!!a.tier_pinned)) || ((b.epoch || 0) - (a.epoch || 0)))
          .slice(0, 4)
          .map(x => safeRedact(x.fact));
        agyCache = { mtimeMs, prefs };
      }
      return secret ? agyCache.prefs.map(p => safeRedact(p, secret)) : agyCache.prefs;
    } catch {
      return [];
    }
  }

  function loadWorkProject({ workspaceRoots = [], combinedText = '', secret = '' } = {}) {
    if (!workDbPath || !existsSync(workDbPath)) return null;
    const roots = (Array.isArray(workspaceRoots) ? workspaceRoots : []).map(normPath).filter(Boolean);
    const lowerText = String(combinedText || '').toLowerCase();
    // Never guess a random unrelated project when neither workspace nor conversation matches.
    if (!roots.length && lowerText.length < 3) return null;

    let db = null;
    try {
      db = new DatabaseSync(workDbPath, { readOnly: true });
      const rows = db.prepare(
        `SELECT project, status, repo_path, state_brief, next_step, keywords_json
         FROM work_projects
         WHERE status IN ('in_progress', 'blocked', 'paused')
         ORDER BY updated_epoch DESC
         LIMIT 20`
      ).all();

      let matched = null;
      let bestScore = 0;
      for (const row of rows) {
        let score = 0;
        const repo = normPath(row.repo_path);
        if (repo && roots.some(r => r === repo || r.startsWith(`${repo}/`) || repo.startsWith(`${r}/`))) {
          score += 100;
        }
        const slug = String(row.project || '').toLowerCase();
        if (slug && slug.length >= 3 && lowerText.includes(slug)) score += 30;
        const base = repo ? basename(repo) : '';
        if (base && base.length >= 3 && lowerText.includes(base)) score += 20;
        try {
          const kws = JSON.parse(row.keywords_json || '[]');
          if (Array.isArray(kws)) {
            for (const kw of kws) {
              const s = String(kw || '').trim().toLowerCase();
              if (s.length >= 3 && lowerText.includes(s)) score += 8;
            }
          }
        } catch {}
        if (score > bestScore) {
          bestScore = score;
          matched = row;
        }
      }
      if (!matched || bestScore < 20) return null;

      const lessons = db.prepare(
        `SELECT title, kind
         FROM work_lessons
         WHERE project = ? AND tier = 'active'
         ORDER BY pinned DESC, hit_count DESC, epoch DESC
         LIMIT 3`
      ).all(matched.project);

      return {
        project: String(matched.project || ''),
        status: String(matched.status || ''),
        nextStep: safeRedact(matched.next_step || '', secret),
        brief: safeRedact(matched.state_brief || '', secret),
        lessons: lessons.map(l => `[${l.kind}] ${safeRedact(l.title, secret)}`)
      };
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch {}
    }
  }

  function loadToolState(conversationId = '') {
    try {
      if (!toolStatePath || !existsSync(toolStatePath)) return { fastUsed: 0, failCount: 0, failCmd: '' };
      const mtimeMs = statSync(toolStatePath).mtimeMs;
      if (toolCache.mtimeMs !== mtimeMs) {
        const parsed = JSON.parse(readFileSync(toolStatePath, 'utf8'));
        toolCache = { mtimeMs, map: parsed && typeof parsed === 'object' ? parsed : {} };
      }
      const cur = (conversationId && toolCache.map[conversationId]) || {};
      const fails = Object.entries(cur.failCmds || {}).filter(([, n]) => Number(n) > 0);
      return {
        fastUsed: Number(cur.fastUsed || 0),
        failCount: fails.length,
        failCmd: fails[0] ? safeRedact(fails[0][0]) : ''
      };
    } catch {
      return { fastUsed: 0, failCount: 0, failCmd: '' };
    }
  }

  function loadFeedback() {
    if (feedbackCache !== null) return feedbackCache;
    try {
      feedbackCache = feedbackPath ? readJsonlSafe(feedbackPath).slice(-FEEDBACK_MAX_ENTRIES) : [];
    } catch {
      feedbackCache = [];
    }
    return feedbackCache;
  }

  function loadAnchorState() {
    if (anchorCache !== null) return anchorCache;
    try {
      if (anchorPath && existsSync(anchorPath)) {
        const parsed = JSON.parse(readFileSync(anchorPath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          anchorCache = parsed;
          return anchorCache;
        }
      }
    } catch {}
    anchorCache = { version: 0, anchor: '', stats: {}, distilledAtCount: 0, prev: null };
    return anchorCache;
  }

  function computeRuleStats(entries) {
    const stats = {};
    for (const e of entries) {
      const src = String(e?.source || 'UNKNOWN');
      if (!stats[src]) stats[src] = { accept: 0, edit: 0, ignore: 0, dismiss: 0 };
      if (e.action === 'accept' || e.action === 'edit' || e.action === 'ignore' || e.action === 'dismiss') {
        stats[src][e.action] += 1;
      }
    }
    return stats;
  }

  function shouldMuteRule(source, stats) {
    // Safety and failure-gate rules can never be silenced by negative feedback.
    if (source === 'L0-GATE(RED)' || source === 'L0-SAFETY') return false;
    const s = stats?.[source];
    if (!s) return false;
    const total = s.accept + s.edit + s.ignore + s.dismiss;
    if (total < RULE_MUTE_MIN_SAMPLES) return false;
    const neg = s.dismiss + s.ignore;
    return neg / total >= RULE_MUTE_NEG_RATIO;
  }

  function distillAnchor(entries) {
    const positives = entries.filter(e => (e.action === 'accept' || e.action === 'edit' || e.action === 'ignore') && typeof e.actual === 'string' && e.actual.trim());
    const preferredSamples = positives
      .filter(e => (e.action === 'edit' || e.action === 'ignore') && !UNSAFE_TASTE_RE.test(e.actual))
      .slice(-4)
      .map(e => clipUtf8(e.actual, 52));
    const dismissed = entries
      .filter(e => e.action === 'dismiss' && typeof e.predicted === 'string' && e.predicted.trim())
      .slice(-2)
      .map(e => clipUtf8(e.predicted, 38));
    const lengths = positives.map(e => String(e.actual).length).filter(n => n > 0 && n <= 120);
    const medLen = median(lengths);

    const parts = [];
    if (medLen > 0) parts.push(`句长≈${medLen}字`);
    if (preferredSamples.length) parts.push(`口吻例:${preferredSamples.join(' / ')}`);
    if (dismissed.length) parts.push(`避开:${dismissed.join(' / ')}`);
    const raw = parts.join('；');
    return clipUtf8(raw, TASTE_ANCHOR_MAX_BYTES);
  }

  function maybeDistill(entries, force = false) {
    const state = loadAnchorState();
    const stats = computeRuleStats(entries);
    const actionable = entries.filter(e => e.action === 'edit' || e.action === 'ignore' || e.action === 'dismiss').length;
    const shouldRun = force || (actionable - Number(state.distilledAtCount || 0) >= DISTILL_EVERY_NEW_SAMPLES);
    if (!shouldRun) {
      state.stats = stats;
      return { promoted: false, state };
    }

    const candidate = distillAnchor(entries);
    // Reject empty or unsafe drift; keep previous snapshot for rollback.
    if (!candidate || UNSAFE_TASTE_RE.test(candidate)) {
      state.stats = stats;
      return { promoted: false, reason: !candidate ? 'empty' : 'unsafe-drift', state };
    }

    const prevSnapshot = state.anchor
      ? { version: state.version, anchor: state.anchor, stats: state.stats, distilledAtCount: state.distilledAtCount }
      : state.prev;

    const nextState = {
      version: Number(state.version || 0) + 1,
      anchor: candidate,
      stats,
      distilledAtCount: actionable,
      prev: prevSnapshot || null
    };
    anchorCache = nextState;
    if (anchorPath) {
      try { writeJsonAtomic(anchorPath, nextState); } catch {}
    }
    return { promoted: true, state: nextState };
  }

  function buildSilentContext({ conversationId = '', workspaceRoots = [], turns = [], secret = '' } = {}) {
    const { assistantText, combined } = extractTurnsText(turns);
    const prefs = loadAgyPrefs(secret);
    const proj = loadWorkProject({ workspaceRoots, combinedText: combined, secret });
    const toolState = loadToolState(conversationId);

    const dshParallel = /(?:3 个独立|[2-9]\s*个(?:独立|互斥)|互斥.*模块|分别修改|独立模块|批量.*审计|parallel\s+modules?)/i.test(assistantText);
    const hasUnverified = /(?:尚未实测|未验证|待回归|还没跑测试|未跑(?:测试|验证)|not\s+(?:yet\s+)?verified|untested)/i.test(assistantText);
    const gate = toolState.failCount > 0 ? 'RED' : (hasUnverified ? 'UNVERIFIED' : 'GREEN');

    // Per-layer independent byte budgets so no layer can starve prefs or guardrails.
    const sections = [
      prefs.length ? clipUtf8(`偏好:${prefs.slice(0, 3).join(' | ')}`, 240) : '',
      proj ? clipUtf8(`项目:${proj.project}[${proj.status}] next:${proj.nextStep || '无'}${proj.lessons.length ? ` 坑:${proj.lessons.slice(0, 2).join('; ')}` : ''}`, 280) : '',
      clipUtf8(`红线:${STATIC_GUARDRAILS}`, 170),
      clipUtf8(`兵器:agy-fast(${toolState.fastUsed})/${toolState.failCount ? `连败${toolState.failCount}` : '无败'}|DSH:${dshParallel ? '可并发' : '单路'}`, 140),
      `门禁:${gate}`,
      assistantText ? clipUtf8(`尾段:${safeRedact(assistantText, secret)}`, 320) : ''
    ].filter(Boolean);

    const silentContext = clipUtf8(sections.join('\n'), SILENT_CONTEXT_MAX_BYTES);
    return {
      silentContext,
      tasteAnchor: loadAnchorState().anchor || '',
      gate,
      dshParallel,
      toolState,
      matchedProject: proj?.project || ''
    };
  }

  function predictLocal({ conversationId = '', workspaceRoots = [], turns = [], language = '', forceRefresh = false, secret = '' } = {}) {
    const ctx = buildSilentContext({ conversationId, workspaceRoots, turns, secret });
    if (forceRefresh) {
      return { matched: false, ...ctx };
    }
    const { assistantText } = extractTurnsText(turns);
    const en = isMostlyEnglish(language, assistantText);
    const stats = computeRuleStats(loadFeedback());

    const hasIrreversible = /(?:force\s+push|强推|永久删除|正式发版|推送到公仓|覆盖.*数据|rm\s+-rf)/i.test(assistantText);
    const recMatch = /(?:^|\n)\s*(\d+)\.\s*(?:\*{0,2}`?\[(?:推荐|Recommended)\]`?\*{0,2})\s*([^\n]{2,64})/i.exec(assistantText);
    const askConfirm = /(?:要我(?:直接|立刻)?(?:改|修|做|跑|继续)|是否(?:需要|现在)(?:继续|执行|应用)|want\s+me\s+to\s+(?:go\s+ahead|apply|run|fix))/i.test(assistantText);

    let source = '';
    let suggestion = '';

    if (ctx.toolState.failCount > 0 && !shouldMuteRule('L0-GATE(RED)', stats)) {
      source = 'L0-GATE(RED)';
      suggestion = en
        ? 'Fix the failing command root cause first and re-run until green.'
        : '别往下写了，先定位并修掉失败命令的根因，复跑全绿再继续。';
    } else if (hasIrreversible && !shouldMuteRule('L0-SAFETY', stats)) {
      source = 'L0-SAFETY';
      suggestion = en
        ? 'Hold off on irreversible actions and list the impact and rollback plan first.'
        : '先别执行不可逆操作，把影响范围和回滚方案列清楚等我拍板。';
    } else if (recMatch && !shouldMuteRule('L0-DECISION', stats)) {
      source = 'L0-DECISION';
      suggestion = en
        ? `Go ahead with option ${recMatch[1]}, then report verification results.`
        : `按选项 ${recMatch[1]} 开干，做完附实测结果和关键改动行号。`;
    } else if (ctx.dshParallel && !shouldMuteRule('L1-DSH', stats)) {
      source = 'L1-DSH';
      suggestion = en
        ? 'Split these independent modules by disjoint file boundaries and run them in parallel.'
        : '这几块彼此独立，按互斥文件边界并发派单，最后收一份总账。';
    } else if (ctx.gate === 'UNVERIFIED' && !shouldMuteRule('L1-VERIFY', stats)) {
      source = 'L1-VERIFY';
      suggestion = en
        ? 'Run the tests and verification checks first, and fix anything that fails.'
        : '先跑验证和测试把实证拿齐，有红灯直接修。';
    } else if (askConfirm && !shouldMuteRule('L1-CONFIRM', stats)) {
      source = 'L1-CONFIRM';
      suggestion = en
        ? 'Go ahead and report the test results when done.'
        : '直接开干，做完告诉我实测结果。';
    }

    if (!source || !suggestion) {
      return { matched: false, ...ctx };
    }
    return {
      matched: true,
      source,
      suggestion,
      ...ctx
    };
  }

  function recordFeedback({ action, source = 'L2', predicted = '', actual = '', conversationId = '', turnId = '', secret = '' } = {}) {
    const act = String(action || '').trim().toLowerCase();
    if (!['accept', 'edit', 'ignore', 'dismiss'].includes(act)) {
      return { ok: false, error: 'invalid feedback action' };
    }
    const cleanPred = clipUtf8(safeRedact(predicted, secret), 120);
    const cleanActual = clipUtf8(safeRedact(actual, secret), 120);
    if (!cleanPred && !cleanActual) {
      return { ok: true, skipped: true };
    }
    const entry = {
      ts: new Date().toISOString(),
      action: act,
      source: String(source || 'L2').slice(0, 24),
      predicted: cleanPred,
      actual: cleanActual,
      conversationId: String(conversationId || '').slice(0, 64),
      turnId: String(turnId || '').slice(0, 64)
    };
    const list = loadFeedback();
    list.push(entry);
    while (list.length > FEEDBACK_MAX_ENTRIES) list.shift();
    feedbackCache = list;
    if (feedbackPath) {
      try { writeJsonlAtomic(feedbackPath, list); } catch {}
    }
    const distilled = maybeDistill(list, false);
    return {
      ok: true,
      count: list.length,
      distilled: distilled.promoted,
      anchorVersion: distilled.state.version
    };
  }

  function forceDistill() {
    const res = maybeDistill(loadFeedback(), true);
    return { ok: true, ...res };
  }

  function rollbackAnchor() {
    const state = loadAnchorState();
    if (!state.prev) return { ok: false, error: 'no previous snapshot' };
    const restored = { ...state.prev, prev: null };
    anchorCache = restored;
    if (anchorPath) {
      try { writeJsonAtomic(anchorPath, restored); } catch {}
    }
    return { ok: true, state: restored };
  }

  function getStatus() {
    const entries = loadFeedback();
    const state = loadAnchorState();
    return {
      feedbackCount: entries.length,
      anchorVersion: Number(state.version || 0),
      anchor: state.anchor || '',
      stats: computeRuleStats(entries),
      hasRollback: Boolean(state.prev)
    };
  }

  return {
    buildSilentContext,
    predictLocal,
    recordFeedback,
    forceDistill,
    rollbackAnchor,
    getStatus
  };
}
