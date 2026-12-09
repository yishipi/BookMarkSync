import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncEngine } from '../extension/lib/engine.js';
import { MemoryExchange, participant, settle, start, treeContents } from './helpers.js';

async function seedBookmarks(peer, count, prefix = '书签') {
  const created = [];
  for (let i = 0; i < count; i++) {
    created.push(await peer.api.create({ parentId: '1', title: `${prefix} ${i}`, url: `https://safeguard.example/${prefix}/${i}` }));
  }
  return created;
}

test('小书签库（基数小于 20）即使全部删除也不会误触发熔断', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared, 'Chrome'), b = participant(shared, 'Edge');
  const items = await seedBookmarks(a, 15, '小库');
  await start(a); await start(b); await settle(a, b);

  for (const item of items) await a.api.remove(item.id);
  const out = await a.engine.run();
  assert.equal(out.status.phase, 'ready');
  const incoming = await b.engine.run();
  assert.equal(incoming.status.phase, 'ready');
  assert.equal(b.api.find('1').children.length, 0);
});

test('发布熔断（Outgoing Guard）：本地大规模删除不污染共享目录，多轮定时检查持续拦截，放行或恢复后恢复正常', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared, 'Chrome'), b = participant(shared, 'Edge');
  const items = await seedBookmarks(a, 30, '发布');
  await start(a); await start(b); await settle(a, b);
  const writesBefore = shared.writes;

  // Delete 20 out of 30 items (67% >= 50%, count >= 20).
  for (const item of items.slice(0, 20)) await a.api.remove(item.id);
  const blocked = await a.engine.run();
  assert.equal(blocked.status.phase, 'safeguard');
  assert.equal(blocked.status.safeguard.direction, 'outgoing');
  assert.equal(blocked.status.safeguard.removes, 20);
  assert.equal(blocked.status.safeguard.baseline, 30);
  assert.equal(shared.writes, writesBefore, '熔断期间不得向共享目录发布破坏性副本');
  assert.ok(blocked.status.planDetails.length >= 20);

  // Subsequent periodic sync ticks must remain blocked (no bypass on tick 2).
  const tick2 = await a.engine.run();
  assert.equal(tick2.status.phase, 'safeguard');
  assert.equal(tick2.status.safeguard.direction, 'outgoing');
  assert.equal(shared.writes, writesBefore);

  // Peer b must still keep all 30 bookmarks untouched.
  await b.engine.run();
  assert.equal(b.api.find('1').children.length, 30);

  // Wrong token is rejected.
  const wrongToken = await a.engine.run({ force: true, allowLargeChange: 'wrong-token' });
  assert.equal(wrongToken.status.phase, 'safeguard');
  assert.equal(shared.writes, writesBefore);

  // Confirming with the exact one-time token publishes the batch.
  const confirmed = await a.engine.run({ force: true, allowLargeChange: blocked.status.safeguard.token });
  assert.equal(confirmed.status.phase, 'ready');
  assert.equal(confirmed.status.safeguard, null);
  assert.ok(shared.writes > writesBefore);
});

test('拉取熔断（Incoming Guard）：对端确认发布大规模删除后，接收端仍独立拦截并保护本地书签直到确认', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared, 'Chrome'), b = participant(shared, 'Edge');
  const items = await seedBookmarks(a, 30, '拉取');
  await start(a); await start(b); await settle(a, b);

  // Turn off safeguard on sender a so it publishes 22 deletions directly.
  await a.engine.configure({ label: 'Chrome', intervalSeconds: 30, safeguard: { enabled: false, ratio: 0.5 } });
  for (const item of items.slice(0, 22)) await a.api.remove(item.id);
  assert.equal((await a.engine.run()).status.phase, 'ready');

  // Receiver b has default safeguard (50%) -> blocks 22/30 (73%) incoming removes.
  const blocked = await b.engine.run();
  assert.equal(blocked.status.phase, 'safeguard');
  assert.equal(blocked.status.safeguard.direction, 'incoming');
  assert.equal(blocked.status.safeguard.removes, 22);
  assert.equal(blocked.status.safeguard.baseline, 30);
  assert.equal(b.api.find('1').children.length, 30, '拉取熔断不得修改本地书签');
  assert.equal(blocked.bookmarks, 30);
  assert.equal(blocked.deletedCount, 0);
  assert.equal(Object.values((await b.engine.load()).records).filter(record => record.deleted?.value).length, 0);

  // Confirming with the one-time token applies the deletions.
  const confirmed = await b.engine.run({ force: true, allowLargeChange: blocked.status.safeguard.token });
  assert.equal(confirmed.status.phase, 'ready');
  assert.equal(confirmed.status.safeguard, null);
  assert.equal(b.api.find('1').children.length, 8);
  assert.deepEqual(treeContents(a.api), treeContents(b.api));
});

test('可调熔断阈值（30% / 80% / 关闭）按配置生效，暂停操作退出拦截态', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared, 'Chrome');
  const items = await seedBookmarks(a, 50, '阈值');
  await start(a);

  // With 30% threshold, deleting 20/50 (40%) triggers safeguard.
  await a.engine.configure({ label: 'Chrome', intervalSeconds: 30, safeguard: { enabled: true, ratio: 0.3 } });
  for (const item of items.slice(0, 20)) await a.api.remove(item.id);
  assert.equal((await a.engine.run()).status.phase, 'safeguard');

  // Pausing cleanly exits safeguard alert into paused.
  const paused = await a.engine.setEnabled(false);
  assert.equal(paused.status.phase, 'paused');
  assert.equal(paused.status.safeguard, null);

  // Raising threshold to 80% allows 40% deletion on resume.
  await a.engine.configure({ label: 'Chrome', intervalSeconds: 30, safeguard: { enabled: true, ratio: 0.8 } });
  const resumed = await a.engine.setEnabled(true);
  assert.equal(resumed.status.phase, 'ready');
  assert.equal(resumed.bookmarks, 30);
});

test('拉取熔断重启后只保留提示，移除误删副本后恢复同步', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const items = await seedBookmarks(a, 30, '撤回');
  await start(a); await start(b); await settle(a, b);
  await a.engine.configure({ safeguard: { enabled: false, ratio: 0.5 } });
  const initial = await b.engine.load();
  for (const item of items.slice(0, 22)) await a.api.remove(item.id);
  await a.engine.run();
  const blocked = await b.engine.run();
  const saved = await b.engine.load();
  assert.equal(blocked.status.phase, 'safeguard');
  for (const field of ['records', 'clock', 'vector', 'conflicts', 'pendingApply']) assert.deepEqual(saved[field], initial[field]);
  b.engine = new SyncEngine({ store: b.store, bookmarks: b.engine.bookmarks, exchange: () => shared, label: 'Edge' });
  assert.equal((await b.engine.run()).status.safeguard.token, blocked.status.safeguard.token);
  await b.engine.setEnabled(false);
  assert.equal((await b.engine.run()).bookmarks, 30);
  shared.files.delete((await a.engine.load()).publishedFile);
  assert.equal((await b.engine.setEnabled(true)).status.phase, 'ready');
  assert.equal(b.api.find('1').children.length, 30);
});

test('双向熔断用同一确认，恢复后同批书签的再次删除需要新令牌', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const items = await seedBookmarks(a, 60, '双向');
  const backup = { schema: 1, createdAt: 1000, tree: await a.api.getTree() };
  await start(a); await start(b); await settle(a, b);
  await a.engine.configure({ safeguard: { enabled: false, ratio: 0.5 } });
  for (const item of items.slice(0, 30)) await a.api.remove(item.id);
  await a.engine.run();
  for (const item of b.api.find('1').children.slice(30)) await b.api.remove(item.id);
  const blocked = await b.engine.run();
  assert.deepEqual(blocked.status.safeguard.batches.map(batch => [batch.direction, batch.removes]),
    [['incoming', 30], ['outgoing', 30]]);
  const token = blocked.status.safeguard.token;
  assert.equal((await b.engine.run({ force: true, allowLargeChange: token })).status.phase, 'ready');
  assert.equal(b.api.find('1').children.length, 0);

  const preview = await b.engine.previewBackupRestore({ backup });
  await b.engine.restoreBackup({ backup, consentKey: preview.key });
  await a.engine.run();
  for (const item of b.api.find('1').children) await b.api.remove(item.id);
  const next = await b.engine.run();
  assert.notEqual(next.status.safeguard.token, token);
  const writes = shared.writes;
  assert.equal((await b.engine.run({ force: true, allowLargeChange: token })).status.phase, 'safeguard');
  assert.equal(shared.writes, writes);
});

test('同方向恢复后重删同一批内容，旧确认令牌无法重复发布', async () => {
  const shared = new MemoryExchange(), a = participant(shared);
  const items = await seedBookmarks(a, 30, '重删');
  const backup = { schema: 1, createdAt: 1000, tree: await a.api.getTree() };
  await start(a);
  for (const item of items.slice(0, 20)) await a.api.remove(item.id);
  const token = (await a.engine.run()).status.safeguard.token;
  await a.engine.run({ force: true, allowLargeChange: token });
  const preview = await a.engine.previewBackupRestore({ backup });
  await a.engine.restoreBackup({ backup, consentKey: preview.key });
  const removedTitles = new Set(items.slice(0, 20).map(item => item.title));
  for (const item of a.api.find('1').children.filter(item => removedTitles.has(item.title))) await a.api.remove(item.id);
  const blocked = await a.engine.run({ force: true, allowLargeChange: token });
  assert.equal(blocked.status.safeguard.removes, 20);
  assert.notEqual(blocked.status.safeguard.token, token);
});

test('发布前复检应用期间的删除，确认后才写共享目录', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const items = await seedBookmarks(a, 30, '应用中删除');
  await start(a); await start(b); await settle(a, b);
  await b.api.create({ parentId: '2', title: '触发本地应用', url: 'https://safeguard.example/apply' });
  await b.engine.run();
  const bookmarks = a.engine.bookmarks;
  const apply = bookmarks.apply.bind(bookmarks);
  bookmarks.apply = async (...args) => {
    await apply(...args);
    for (const item of items.slice(0, 22)) await a.api.remove(item.id);
    return bookmarks.read(args[0].bindings);
  };
  const writes = shared.writes;
  const blocked = await a.engine.run();
  bookmarks.apply = apply;
  assert.equal(blocked.status.safeguard.direction, 'outgoing');
  assert.equal(blocked.status.safeguard.removes, 22);
  assert.equal(shared.writes, writes);
  assert.equal((await a.engine.load()).pendingApply, null);
  assert.equal((await a.engine.run()).status.safeguard.token, blocked.status.safeguard.token);
  assert.equal((await a.engine.run({ force: true, allowLargeChange: blocked.status.safeguard.token })).status.phase, 'ready');
});

for (const interruption of ['暂停', '目录撤权', '更新后暂停']) test(`熔断批次跨${interruption}和重启保留，即使新增书签使占比降到阈值以下`, async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const original = await seedBookmarks(a, 30, '原书签');
  await start(a); await start(b); await settle(a, b);
  await a.engine.configure({ safeguard: { enabled: false, ratio: 0.5 } });
  for (const item of original.slice(0, 22)) await a.api.remove(item.id);
  await a.engine.run();
  const blocked = await b.engine.run();
  assert.equal(blocked.status.safeguard.removes, 22);
  if (interruption === '更新后暂停') {
    const oldState = await b.store.get('state');
    delete oldState.pendingSafeguard;
    await b.store.set('state', oldState);
  }
  if (interruption !== '目录撤权') {
    assert.equal((await b.engine.setEnabled(false)).status.phase, 'paused');
  } else {
    shared.denied = true;
    assert.equal((await b.engine.run()).status.phase, 'permission');
    shared.denied = false;
  }
  await seedBookmarks(b, 20, '无关新增');
  b.engine = new SyncEngine({ store: b.store, bookmarks: b.engine.bookmarks, exchange: () => shared, label: 'Edge' });
  const again = interruption === '目录撤权' ? await b.engine.permissionRestored() : await b.engine.setEnabled(true);
  assert.equal(again.status.safeguard.removes, 22);
  assert.equal(again.status.safeguard.baseline, 50);
  assert.equal(b.api.find('1').children.length, 50);
  const confirmed = await b.engine.run({ force: true, allowLargeChange: again.status.safeguard.token });
  assert.equal(confirmed.status.phase, 'ready');
  assert.equal(b.api.find('1').children.length, 28);
});

test('更新检查间隔保留当前熔断阈值和批次，拒绝从旧表单提交的阈值', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const original = await seedBookmarks(a, 50, '阈值并发');
  await start(a); await start(b); await settle(a, b);
  await b.engine.configure({ label: 'Edge', intervalSeconds: 30,
    safeguard: { enabled: true, ratio: 0.3 }, expectedSafeguardRatio: 0.5 });
  await a.engine.configure({ safeguard: { enabled: false, ratio: 0.5 } });
  for (const node of original.slice(0, 20)) await a.api.remove(node.id);
  await a.engine.run();
  const blocked = await b.engine.run();
  assert.equal(blocked.status.safeguard.removes, 20);
  const saved = await b.engine.configure({ label: 'Edge', intervalSeconds: 60 });
  assert.equal(saved.config.safeguard.ratio, 0.3);
  assert.equal(saved.config.intervalSeconds, 60);
  assert.equal(saved.status.safeguard.token, blocked.status.safeguard.token);
  await assert.rejects(b.engine.configure({ label: 'Edge', intervalSeconds: 120,
    safeguard: { enabled: true, ratio: 0.8 }, expectedSafeguardRatio: 0.5 }), /熔断阈值已在另一设置页修改/);
  assert.equal(b.api.find('1').children.length, 50);
  assert.equal((await b.engine.summary()).config.intervalSeconds, 60);
});
