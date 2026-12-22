import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const AGY_DIR = join(homedir(), '.gemini', 'antigravity');
const DB_PATH = join(AGY_DIR, 'conversation_summaries.db');
const ANNOTATIONS_DIR = join(AGY_DIR, 'annotations');
const DAEMON_DIR = join(AGY_DIR, 'daemon');
const TRAJECTORIES_PATH = '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories';
const LOAD_PATH = '/exa.language_server_pb.LanguageServerService/LoadTrajectory';
const REFRESH_PATH = '/product.v1.ConversationService/ListConversations';

function postJson(hub, endpoint, body, timeoutMs = 15000, product = false) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: hub.hostname || '127.0.0.1', port: hub.port, path: endpoint, method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'Content-Length': payload.length,
        ...(product ? { 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': hub.token } : { 'x-codeium-csrf-token': hub.token })
      }, timeout: timeoutMs
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 160)}`));
        try { resolve(text ? JSON.parse(text) : {}); } catch { resolve({ raw: text }); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    req.end(payload);
  });
}

function parseAddress(address) {
  try {
    const url = new URL(address.includes('://') ? address : `http://${address}`);
    const port = Number(url.port);
    if (!port) return null;
    return { hostname: url.hostname, port };
  } catch { return null; }
}

function discoverHubs() {
  const envAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const envToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (envAddress && envToken) {
    const address = parseAddress(envAddress);
    if (address) return [{ ...address, token: envToken }];
  }
  try {
    return readdirSync(DAEMON_DIR).filter(file => /^hub_.*\.json$/i.test(file)).map(file => {
      const full = join(DAEMON_DIR, file);
      try {
        const record = JSON.parse(readFileSync(full, 'utf8'));
        const port = Number(record.httpPort || record.port);
        const token = record.csrfToken || record.csrf_token;
        if (!port || !token) return null;
        return { hostname: record.host || '127.0.0.1', port, token, mtime: statSync(full).mtimeMs };
      } catch { return null; }
    }).filter(Boolean).sort((a, b) => b.mtime - a.mtime);
  } catch { return []; }
}

function isArchived(id) {
  try {
    const path = join(ANNOTATIONS_DIR, `${id}.pbtxt`);
    return existsSync(path) && /\barchived\s*:\s*true\b/i.test(readFileSync(path, 'utf8'));
  } catch { return false; }
}

function recentIds(hours) {
  if (!existsSync(DB_PATH)) throw new Error(`Conversation database not found: ${DB_PATH}`);
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  try {
    const rows = db.prepare("SELECT conversation_id, last_modified_time FROM conversation_summaries WHERE parent_conversation_id = '' ORDER BY last_modified_time DESC LIMIT 500").all();
    const cutoff = Date.now() - hours * 3600000;
    return rows.filter(row => {
      const date = Date.parse(String(row.last_modified_time || ''));
      return row.conversation_id && Number.isFinite(date) && date >= cutoff && !isArchived(row.conversation_id);
    }).map(row => row.conversation_id);
  } finally { db.close(); }
}

async function withConcurrency(items, limit, worker) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await worker(items[next++]);
  }));
}

export function createHydrator({ getSettings }) {
  let timer = null;
  let firstTimer = null;
  let running = null;
  let lastResult = null;
  let lastError = null;
  const readSettings = () => typeof getSettings === 'function' ? getSettings() || {} : {};

  async function runNow() {
    if (running) return running;
    running = (async () => {
      const started = Date.now();
      const result = { ok: false, recent: 0, missing: 0, loaded: 0, failed: 0, durationMs: 0 };
      try {
        const rawHours = Number(readSettings().hydrateHours ?? 24);
        const hours = [24, 72, 168].includes(rawHours) ? rawHours : 24;
        const ids = recentIds(hours);
        result.recent = ids.length;
        let hub = null;
        const hubs = discoverHubs();
        for (const candidate of hubs) {
          try {
            await postJson(candidate, REFRESH_PATH, { pageSize: 1, includeArchived: false }, 2500, true);
            hub = candidate; break;
          } catch { /* try the next active hub */ }
        }
        if (!hub) throw new Error('No active Antigravity Hub found');
        const response = await postJson(hub, TRAJECTORIES_PATH, {}, 15000);
        const resident = response?.trajectorySummaries || {};
        const missing = ids.filter(id => !Object.hasOwn(resident, id));
        result.missing = missing.length;
        await withConcurrency(missing, 3, async id => {
          try { await postJson(hub, LOAD_PATH, { cascadeId: id }, 15000); result.loaded++; }
          catch { result.failed++; }
        });
        await postJson(hub, REFRESH_PATH, { pageSize: 1, includeArchived: false }, 15000, true);
        result.ok = true;
      } catch (error) {
        result.error = error.message;
        lastError = error.message;
      } finally {
        result.durationMs = Date.now() - started;
        lastResult = { ...result, time: new Date().toISOString() };
        if (result.ok) lastError = null;
      }
      return result;
    })().finally(() => { running = null; });
    return running;
  }

  function start() {
    if (timer || firstTimer) return;
    const tick = () => {
      if (readSettings().hydrateEnabled === false) return;
      void runNow().catch(error => { lastError = error.message; });
    };
    firstTimer = setTimeout(() => { firstTimer = null; tick(); }, 3000);
    firstTimer.unref?.();
    timer = setInterval(tick, 5 * 60 * 1000);
    timer.unref?.();
  }
  function stop() {
    if (firstTimer) clearTimeout(firstTimer);
    if (timer) clearInterval(timer);
    firstTimer = null; timer = null;
  }
  function status() {
    return { running: Boolean(running), lastRunAt: lastResult?.time || null, lastResult: lastResult ? { ...lastResult } : null, error: lastError };
  }
  return { start, stop, runNow, status };
}
