import { readFile, writeFile, mkdir, rename, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { initialSettings, validateSettings } from './public/shared.mjs';
import { syncAllLedgerGroups } from './ledger-sync.mjs';

export const emptyState = () => ({ version: 2, revision: 0, users: {}, identities: {}, sessions: {}, links: {}, circles: {}, ledgers: {} });

// All related changes (identity, circle membership and ledger) commit together.
// The original v1 files remain untouched as a recovery copy after migration.
export function createStore(dataDir, { debounceMs = 40, logger = console } = {}) {
  const file = path.join(dataDir, '_pocket-v2.json');
  let state;
  // Serialized form of `state`, kept in step so change detection costs one
  // stringify per run instead of two, and the flush writes this exact string
  // instead of serializing again. On a multi-MB ledger behind FUSE storage
  // those extra passes were seconds of queue time for every request.
  let serialized = null;
  let needsPersist = false;
  let dirty = false;
  let queue = Promise.resolve();
  let flushTimer = null;
  let flushing = null;

  async function load() {
    if (state) return state;
    let source;
    try {
      source = await readFile(file, 'utf8');
    } catch (error) {
      // Only an absent primary snapshot starts the legacy migration. A backup
      // or projection failure must never fall back to an empty database.
      if (error.code !== 'ENOENT') throw error;
      const candidate = await migrate();
      syncAllLedgerGroups(candidate);
      candidate.ledgerSyncVersion = 2;
      state = candidate;
      serialized = null;
      needsPersist = true;
      dirty = true;
      return state;
    }
    const candidate = JSON.parse(source);
    if (candidate.version !== 2) throw new Error('Unsupported data version');
    const migrationNeeded = candidate.ledgerSyncVersion !== 2;
    if (migrationNeeded) {
      // Publish no cached state until backup + migration succeed. A failed
      // first request therefore cannot make a second request bypass recovery.
      const backup = path.join(dataDir, '_pocket-before-owned-ledgers-v2.json');
      try { await writeFile(backup, source, { flag:'wx', mode:0o600, flush:true }); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // A prior interrupted write can leave this name occupied by an empty
        // or truncated file. Preserve it, but do not treat it as a safe backup.
        const saved = JSON.parse(await readFile(backup, 'utf8'));
        if (saved?.version !== 2 || !saved.users || typeof saved.users !== 'object' || Array.isArray(saved.users)
          || !saved.ledgers || typeof saved.ledgers !== 'object' || Array.isArray(saved.ledgers)) throw new Error('Invalid ledger migration backup');
      }
      candidate.ledgerSyncVersion = 2;
    }
    const changed = syncAllLedgerGroups(candidate);
    state = candidate;
    serialized = migrationNeeded || changed ? null : source;
    if (migrationNeeded || changed) { needsPersist = true; dirty = true; }
    return state;
  }
  async function migrate() {
    const db = emptyState();
    let shares = {};
    try { shares = JSON.parse(await readFile(path.join(dataDir, '_shares.json'), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    let files = [];
    try { files = await readdir(dataDir); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const name of files.filter(n => /^[a-zA-Z0-9_-]+\.json$/.test(n) && !n.startsWith('_'))) {
      const id = name.slice(0, -5), profile = JSON.parse(await readFile(path.join(dataDir, name), 'utf8'));
      if (!Array.isArray(profile.expenses)) continue;
      const settings = validateSettings(profile.settings);
      const legacyMembers = settings.consumers;
      db.ledgers[id] = { settings: { ...settings, consumers: [] }, expenses: profile.expenses.map(entry => ({ ...entry, ledgerId:entry.ledgerId || id, member: entry.member || legacyMembers.find(m => m.id === entry.consumer) || null })) };
      if (!id.startsWith('cir_')) db.users[id] = { id, name: 'Me', color: 'blue', avatar: 'cat', settings: { ...settings, consumers: [] }, activeCircleId: null };
    }
    for (const [id, p] of Object.entries(shares.userProfiles || {})) {
      db.users[id] = { id, name: p.name || 'Me', color: p.color || 'blue', avatar: p.avatar || 'cat', settings: db.users[id]?.settings || initialSettings(), activeCircleId: null };
    }
    for (const id of Object.keys(db.users)) {
      if (/^\d+$/.test(id)) db.identities[`telegram:${id}`] = id;
      db.ledgers[id] ||= { settings: initialSettings(), expenses: [] };
    }
    // Google subjects were previously stored without verification. Reauthentication
    // is mandatory; email aliases and old sessions never authorize a v2 request.
    for (const [key, id] of Object.entries(shares.accounts || {})) {
      if (/^(telegram:\d+|google:[a-zA-Z0-9_-]+)$/.test(key) && db.users[id]) db.identities[key] = id;
    }
    for (const c of Object.values(shares.circles || {})) {
      const members = [...new Set(c.members)].filter(id => db.users[id]);
      if (!members.length) continue;
      db.circles[c.id] = { ...c, members, admins: [members.includes(c.ownerId) ? c.ownerId : members[0]], invite: null };
      db.ledgers[c.ledgerId] ||= { settings: initialSettings(), expenses: [] };
    }
    const pairs = new Set();
    for (const [id, partner] of Object.entries(shares.pairPartners || {})) {
      if (!db.users[id] || !db.users[partner]) continue;
      const key = [id, partner].sort().join(':');
      if (pairs.has(key)) continue;
      pairs.add(key);
      const ledgerId = shares.ledgerOwners?.[id] || id;
      const circleId = `cir_${randomUUID()}`;
      const newLedger = `${circleId}_ledger`;
      db.ledgers[newLedger] = structuredClone(db.ledgers[ledgerId] || { settings: initialSettings(), expenses: [] });
      db.circles[circleId] = { id: circleId, name: 'Shared', members: [id, partner], admins: [id], ledgerId: newLedger, invite: null };
      db.users[id].activeCircleId = circleId; db.users[partner].activeCircleId = circleId;
    }
    for (const [id, circleId] of Object.entries(shares.activeCircles || {})) {
      if (db.circles[circleId]?.members.includes(id)) db.users[id].activeCircleId = circleId;
    }
    return db;
  }

  async function writeSnapshot(text) {
    await mkdir(dataDir, { recursive: true });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, text, { mode: 0o600 });
      // Antivirus scanners and readers can briefly hold the destination on
      // Windows. Retry the atomic swap without exposing a partial JSON file.
      for (let attempt = 0; ; attempt++) {
        try { await rename(temp, file); break; }
        catch (error) {
          if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 4) throw error;
          await new Promise(resolve => setTimeout(resolve, 5 * (attempt + 1)));
        }
      }
    } catch (error) {
      try { await unlink(temp); } catch {}
      throw error;
    }
  }

  // Flush the latest in-memory snapshot. A snapshot is immutable because each
  // run clones the current state before applying mutations. If a new mutation
  // arrives while the write is in flight, the loop writes the newer revision.
  async function flushLoop({ waitForQueue = true } = {}) {
    if (waitForQueue) await queue.catch(() => {});
    while (dirty) {
      if (serialized === null) serialized = JSON.stringify(state);
      const text = serialized;
      dirty = false;
      try {
        await writeSnapshot(text);
      } catch (error) {
        dirty = true;
        throw error;
      }
    }
  }
  function startFlush(waitForQueue) {
    if (flushing) return flushing;
    const work = flushLoop({ waitForQueue });
    flushing = work;
    work.finally(() => { if (flushing === work) flushing = null; }).catch(() => {});
    return work;
  }
  async function flush({ waitForQueue = true } = {}) {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    // A queued callback may not have marked dirty yet. Explicit flush/close
    // waits for it before deciding whether any snapshot needs writing.
    if (waitForQueue) await queue.catch(() => {});
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (flushing) {
      try { await flushing; } catch (error) {
        if (!dirty) throw error;
      }
    }
    if (!dirty) return;
    return startFlush(waitForQueue);
  }

  function scheduleFlush() {
    if (flushTimer) return;
    if (debounceMs <= 0) {
      // A microtask starts the write before the caller's await continuation,
      // while still coalescing mutations made in the same turn.
      queueMicrotask(() => {
        flushTimer = null;
        void flush({ waitForQueue: false }).catch(error => {
          try { logger.error?.('Store persistence failed:', error); } catch {}
        });
      });
      flushTimer = true;
      return;
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flush({ waitForQueue: false }).catch(error => {
        // Keep dirty=true so a later request or graceful shutdown retries.
        try { logger.error?.('Store persistence failed:', error); } catch {}
      });
    }, Math.max(0, debounceMs));
    flushTimer.unref?.();
  }

  const store = {
    async run(callback) {
      const task = queue.catch(() => {}).then(async () => {
        const current = await load();
        const next = structuredClone(current);
        const result = await callback(next);
        // Read-only polls do not rewrite the database or increment its
        // revision. One stringify of the clone, compared against the cached
        // serialization of the current state, decides.
        if (serialized === null) serialized = JSON.stringify(current);
        const nextText = JSON.stringify(next);
        if (needsPersist || nextText !== serialized) {
          next.revision = current.revision + 1;
          state = next;
          serialized = JSON.stringify(next);
          needsPersist = false;
          dirty = true;
          scheduleFlush();
          // A profile built inside the callback carries the pre-commit
          // revision; hand the client the committed one so its next
          // incremental poll can actually match.
          if (result && typeof result === 'object') {
            if (typeof result.revision === 'number') result.revision = next.revision;
            if (result.profile && typeof result.profile.revision === 'number') result.profile.revision = next.revision;
          }
        }
        return result;
      });
      queue = task;
      return task;
    },
    // Read-only fast path for high-frequency polls: same serial queue (so the
    // snapshot is consistent), but no clone, no change detection, no persist.
    // The callback receives the live state and must not mutate it.
    async read(callback) {
      const task = queue.catch(() => {}).then(async () => callback(await load()));
      queue = task;
      return task;
    },
    // Explicitly await all queued mutations and finish pending disk writes.
    // HTTP servers call this during close; tests and backup jobs may call it too.
    flush,
    async close() { await flush(); },
  };
  return store;
}
