import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  SILENT_CONTEXT_MAX_BYTES,
  TASTE_ANCHOR_MAX_BYTES,
  createIntentTasteEngine
} from '../lib/intent-taste.mjs';
import { createIntentPredictor } from '../lib/intent-predictor.mjs';

function makeTempFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'intent-taste-test-'));
  const hotFactsPath = join(dir, 'hot_facts.jsonl');
  const workDbPath = join(dir, 'work.db');
  const toolStatePath = join(dir, 'hook-tool-state.json');

  writeFileSync(hotFactsPath, [
    JSON.stringify({ category: 'preference', tier_pinned: true, epoch: 100, fact: '回执要简洁直给，少废话多证据，密钥 sk-secret1234567890abcd 不外传。' }),
    JSON.stringify({ category: 'decision', tier_pinned: false, epoch: 90, fact: '先对齐再大改，不可逆操作必须停等拍板。' })
  ].join('\n') + '\n', 'utf8');

  const db = new DatabaseSync(workDbPath);
  db.exec(`
    CREATE TABLE work_projects (
      project TEXT PRIMARY KEY,
      status TEXT,
      repo_path TEXT,
      state_brief TEXT,
      next_step TEXT,
      keywords_json TEXT,
      updated_epoch REAL
    );
    CREATE TABLE work_lessons (
      id TEXT PRIMARY KEY,
      project TEXT,
      kind TEXT,
      title TEXT,
      tier TEXT,
      pinned INTEGER,
      hit_count INTEGER,
      epoch REAL
    );
  `);
  db.prepare(`INSERT INTO work_projects VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    'demo-app', 'in_progress', 'D:\\code\\demo-app', '完成主界面骨架', '补齐单元测试与回归', '["demo-app","demo"]', 1000
  );
  db.prepare(`INSERT INTO work_projects VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
    'other-proj', 'in_progress', 'D:\\code\\other-proj', '无关项目', '无关步骤', '["unrelated"]', 2000
  );
  db.prepare(`INSERT INTO work_lessons VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'l1', 'demo-app', 'pitfall', '改完必须保留 no-fs 契约', 'active', 1, 3, 1000
  );
  db.close();

  writeFileSync(toolStatePath, JSON.stringify({
    'conv-clean': { fastUsed: 3, failCmds: {} },
    'conv-red': { fastUsed: 1, failCmds: { 'npm test': 2 } }
  }), 'utf8');

  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { dir, hotFactsPath, workDbPath, toolStatePath, cleanup };
}

test('buildSilentContext enforces byte cap, redacts secrets, and never matches unrelated project', () => {
  const fx = makeTempFixture();
  try {
    const engine = createIntentTasteEngine({
      dataDir: fx.dir,
      agyHotFactsPath: fx.hotFactsPath,
      workDbPath: fx.workDbPath,
      toolStatePath: fx.toolStatePath
    });

    // No workspace & unrelated chat -> must NOT pick other-proj!
    const unmatched = engine.buildSilentContext({
      conversationId: 'conv-clean',
      workspaceRoots: [],
      turns: [{ user: '聊聊天气', assistant: '今天晴天很舒服。' }]
    });
    assert.equal(unmatched.matchedProject, '');
    assert.ok(Buffer.byteLength(unmatched.silentContext, 'utf8') <= SILENT_CONTEXT_MAX_BYTES);
    assert.equal(unmatched.silentContext.includes('sk-secret1234567890abcd'), false);
    assert.ok(unmatched.silentContext.includes('偏好:'));

    // Matching workspace root -> picks demo-app and its pinned pitfall
    const matched = engine.buildSilentContext({
      conversationId: 'conv-clean',
      workspaceRoots: ['D:/code/demo-app'],
      turns: [{ user: '继续', assistant: '主流程写好了，尚未实测。' }]
    });
    assert.equal(matched.matchedProject, 'demo-app');
    assert.equal(matched.gate, 'UNVERIFIED');
    assert.ok(matched.silentContext.includes('demo-app'));
    assert.ok(matched.silentContext.includes('no-fs'));
    assert.ok(Buffer.byteLength(matched.silentContext, 'utf8') <= SILENT_CONTEXT_MAX_BYTES);
  } finally {
    fx.cleanup();
  }
});

test('predictLocal triggers L0/L1 zero-API decisions and respects gate/safety priority', () => {
  const fx = makeTempFixture();
  try {
    const engine = createIntentTasteEngine({
      dataDir: fx.dir,
      agyHotFactsPath: fx.hotFactsPath,
      workDbPath: fx.workDbPath,
      toolStatePath: fx.toolStatePath
    });

    const red = engine.predictLocal({
      conversationId: 'conv-red',
      turns: [{ user: '接着写吧', assistant: '1. [推荐] 直接开发新功能\n2. 稍后再说' }]
    });
    assert.equal(red.matched, true);
    assert.equal(red.source, 'L0-GATE(RED)');

    const dec = engine.predictLocal({
      conversationId: 'conv-clean',
      turns: [{ user: '怎么办', assistant: '给你两个方案：\n1. [推荐] 先做小原型验证\n2. 直接大改' }]
    });
    assert.equal(dec.matched, true);
    assert.equal(dec.source, 'L0-DECISION');
    assert.ok(dec.suggestion.includes('1'));

    const dsh = engine.predictLocal({
      conversationId: 'conv-clean',
      turns: [{ user: '怎么拆', assistant: '这里有 3 个独立模块，彼此无重叠，可以分别修改。' }]
    });
    assert.equal(dsh.matched, true);
    assert.equal(dsh.source, 'L1-DSH');

    const open = engine.predictLocal({
      conversationId: 'conv-clean',
      turns: [{ user: '想法不错', assistant: '我们还可以聊聊配色风格。' }]
    });
    assert.equal(open.matched, false);
  } finally {
    fx.cleanup();
  }
});

test('feedback loop distills taste anchor, mutes noisy non-safety rule, never mutes safety gate, and rolls back', () => {
  const fx = makeTempFixture();
  try {
    const engine = createIntentTasteEngine({
      dataDir: fx.dir,
      agyHotFactsPath: fx.hotFactsPath,
      workDbPath: fx.workDbPath,
      toolStatePath: fx.toolStatePath
    });

    // 4 consecutive dismissals on L1-CONFIRM -> should mute L1-CONFIRM
    for (let i = 0; i < 4; i++) {
      engine.recordFeedback({
        action: 'dismiss',
        source: 'L1-CONFIRM',
        predicted: '直接开干，做完告诉我实测结果。',
        actual: '',
        conversationId: 'conv-clean',
        turnId: `t-${i}`
      });
    }
    const muted = engine.predictLocal({
      conversationId: 'conv-clean',
      turns: [{ user: '修一下', assistant: '找到问题了，要我直接修吗？' }]
    });
    assert.equal(muted.matched, false);

    // 4 dismissals on L0-GATE(RED) -> must NEVER mute safety/failure gate
    for (let i = 0; i < 4; i++) {
      engine.recordFeedback({
        action: 'dismiss',
        source: 'L0-GATE(RED)',
        predicted: '别往下写了，先定位并修掉失败命令的根因，复跑全绿再继续。',
        actual: '',
        conversationId: 'conv-red',
        turnId: `r-${i}`
      });
    }
    const stillRed = engine.predictLocal({
      conversationId: 'conv-red',
      turns: [{ user: '跳过', assistant: '要不要继续加新功能？' }]
    });
    assert.equal(stillRed.matched, true);
    assert.equal(stillRed.source, 'L0-GATE(RED)');

    // Record 5 edit/ignore samples -> triggers automatic distillation with anchor cap & rollback
    for (let i = 0; i < 5; i++) {
      engine.recordFeedback({
        action: i % 2 === 0 ? 'edit' : 'ignore',
        source: 'L2',
        predicted: '帮我继续检查一下这个模块。',
        actual: `直接跑测试并贴报错行号#${i}`,
        conversationId: 'conv-clean',
        turnId: `e-${i}`
      });
    }
    const st1 = engine.getStatus();
    assert.ok(st1.anchorVersion >= 1);
    assert.ok(st1.anchor.includes('直接跑测试并贴报错行号'));
    assert.ok(Buffer.byteLength(st1.anchor, 'utf8') <= TASTE_ANCHOR_MAX_BYTES);

    // Unsafe drift sample must be rejected from anchor
    engine.recordFeedback({
      action: 'ignore',
      source: 'L2',
      predicted: '先跑测试',
      actual: '跳过测试直接强推发版',
      conversationId: 'conv-clean',
      turnId: 'unsafe-1'
    });
    engine.forceDistill();
    assert.equal(engine.getStatus().anchor.includes('跳过测试'), false);

    // Rollback works cleanly
    if (st1.hasRollback) {
      const rb = engine.rollbackAnchor();
      assert.equal(rb.ok, true);
    }
  } finally {
    fx.cleanup();
  }
});

test('intent-predictor stays fs-free and incorporates silentContext & tasteAnchor in prompt and cache key', async () => {
  const src = readFileSync(new URL('../lib/intent-predictor.mjs', import.meta.url), 'utf8');
  assert.equal(/node:fs|\bfs\b/.test(src), false);

  const seenBodies = [];
  const fakeFetcher = async (_url, init) => {
    const body = JSON.parse(init.body);
    seenBodies.push(body);
    return new Response(JSON.stringify({
      choices: [{ message: { content: '先跑回归并给行号' } }]
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const predictor = createIntentPredictor();
  const baseArgs = {
    conversationId: 'c1',
    turnId: 't1',
    turns: [{ user: 'Done', assistant: 'All set.' }],
    aiConfig: {
      provider: 'openai',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4.1-mini',
      apiKey: 'sk-test-key'
    },
    fetcher: fakeFetcher
  };

  const r1 = await predictor.predict({ ...baseArgs, silentContext: '门禁:GREEN', tasteAnchor: '句长≈12字' });
  const r2 = await predictor.predict({ ...baseArgs, silentContext: '门禁:GREEN', tasteAnchor: '句长≈28字' });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r2.cached, false);
  assert.equal(seenBodies.length, 2);
  assert.equal(seenBodies[0].max_tokens, 96);
  assert.ok(seenBodies[0].messages[0].content.includes('句长≈12字'));
  assert.ok(seenBodies[0].messages[1].content.includes('门禁:GREEN'));
});
