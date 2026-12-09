import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserBookmarks } from '../extension/lib/bookmarks.js';
import { SyncEngine, detectBrowserLabel, suggestProfileLabel } from '../extension/lib/engine.js';
import { captureLocal } from '../extension/lib/capture.js';
import { changeFields, digest, forkActor, freshState, makeDocument, materialize, MAX_FILE_BYTES, mergeDocument, snapshotRecords, validateDocument } from '../extension/lib/model.js';
import { causalContext, changeContext, equalContexts, seenSequence } from '../extension/lib/causal-context.js';
import { DirectoryExchange, slugifyWorkspaceName, validWorkspaceSlug } from '../extension/lib/storage.js';
import { MemoryBookmarks, MemoryExchange, MemoryStore, participant, settle, start, treeContents } from './helpers.js';

// In-memory FileSystemDirectoryHandle implementation to exercise production
// DirectoryExchange (Hub directories, archiving, backup rotation, timeouts).
class VirtualFileHandle {
  constructor(name, content = '', lastModified = Date.now()) {
    this.kind = 'file';
    this.name = name;
    this.content = content;
    this.lastModified = lastModified;
  }
  async getFile() {
    const content = this.content;
    const lastModified = this.lastModified;
    return {
      size: new TextEncoder().encode(content).byteLength,
      lastModified,
      async text() { return content; },
    };
  }
  async createWritable() {
    let buffer = '';
    const file = this;
    return {
      async write(chunk) { buffer += String(chunk); },
      async close() { file.content = buffer; file.lastModified = Date.now(); },
      async abort() { buffer = ''; },
    };
  }
}

class VirtualDirectoryHandle {
  constructor(name = 'hub') {
    this.kind = 'directory';
    this.name = name;
    this.children = new Map();
    this.permission = 'granted';
  }
  async queryPermission() { return this.permission; }
  async isSameEntry(other) { return other === this; }
  async getFileHandle(name, { create = false } = {}) {
    const existing = this.children.get(name);
    if (existing) {
      if (existing.kind !== 'file') throw new DOMException('Type mismatch', 'TypeMismatchError');
      return existing;
    }
    if (!create) throw new DOMException('Not found', 'NotFoundError');
    const created = new VirtualFileHandle(name);
    this.children.set(name, created);
    return created;
  }
  async getDirectoryHandle(name, { create = false } = {}) {
    const existing = this.children.get(name);
    if (existing) {
      if (existing.kind !== 'directory') throw new DOMException('Type mismatch', 'TypeMismatchError');
      return existing;
    }
    if (!create) throw new DOMException('Not found', 'NotFoundError');
    const created = new VirtualDirectoryHandle(name);
    this.children.set(name, created);
    return created;
  }
  async removeEntry(name) {
    if (!this.children.has(name)) throw new DOMException('Not found', 'NotFoundError');
    this.children.delete(name);
  }
  entries() {
    const list = [...this.children.entries()];
    let index = 0;
    return {
      async next() {
        if (index >= list.length) return { done: true, value: undefined };
        return { done: false, value: list[index++] };
      },
    };
  }
}

function hubParticipant(rootDir, label = 'Chrome') {
  const store = new MemoryStore();
  store.data.set('directory', rootDir);
  // Preserve direct reference to VirtualDirectoryHandle so methods survive get/set.
  const handles = new Map([['directory', rootDir]]);
  const origGet = store.get.bind(store);
  const origSet = store.set.bind(store);
  store.get = async key => handles.has(key) ? handles.get(key) : origGet(key);
  store.set = async (key, value) => {
    if (value instanceof VirtualDirectoryHandle) { handles.set(key, value); return; }
    return origSet(key, value);
  };
  const api = new MemoryBookmarks();
  const bookmarks = new BrowserBookmarks(api);
  const engine = new SyncEngine({
    store, bookmarks,
    exchange: (handle, slug) => new DirectoryExchange(handle, slug),
    label,
  });
  return { store, api, engine };
}

test('初始化票据在读取期间换版或消失时，重读后接入已提交的工作区', async () => {
  for (const errorName of ['InvalidStateError', 'NotReadableError', 'NotFoundError']) {
    const dir = new VirtualDirectoryHandle();
    const exchange = new DirectoryExchange(dir);
    const winner = { schema: 1, type: 'BookMarkSync', id: crypto.randomUUID() };
    const claim = `BookMarkSync.init.${winner.id}.json`;
    await exchange.write(claim, { ticket: 1 });
    const handle = await dir.getFileHandle(claim);
    const getFile = handle.getFile.bind(handle);
    let read = false;
    handle.getFile = async () => {
      const file = await getFile();
      if (read) return file;
      read = true;
      return { ...file, async text() {
        await exchange.write('BookMarkSync.workspace.json', winner);
        await dir.removeEntry(claim);
        throw new DOMException('模拟文件快照失效', errorName);
      } };
    };
    assert.equal((await exchange.workspace({ create: true })).id, winner.id);
    assert.ok(read);
    assert.deepEqual([...dir.children.keys()], ['BookMarkSync.workspace.json']);
  }
});

test('同一总目录下的多工作区隔离同步：个人与工作 Profile 互不串线且可命名', async () => {
  const rootDir = new VirtualDirectoryHandle('BookMarkSyncHub');
  const chromePersonal = hubParticipant(rootDir, 'Chrome · 个人');
  const edgePersonal = hubParticipant(rootDir, 'Edge · 个人');
  const chromeWork = hubParticipant(rootDir, 'Chrome · 工作');
  const edgeWork = hubParticipant(rootDir, 'Edge · 工作');

  const initialInspect = await chromePersonal.engine.inspectDirectory();
  assert.equal(initialInspect.mode, 'empty');

  await chromePersonal.api.create({ parentId: '1', title: '个人视频', url: 'https://personal.example/video' });
  await chromeWork.api.create({ parentId: '1', title: '公司内网', url: 'https://work.example/intranet' });

  await chromePersonal.engine.configure({ workspaceSlug: 'personal', workspaceName: '个人书签', label: 'Chrome · 个人' });
  await chromePersonal.engine.setEnabled(true);
  await chromeWork.engine.configure({ workspaceSlug: 'work', workspaceName: '工作书签', label: 'Chrome · 工作' });
  await chromeWork.engine.setEnabled(true);

  const hubInfo = await edgePersonal.engine.inspectDirectory();
  assert.equal(hubInfo.mode, 'hub');
  assert.equal(hubInfo.workspaces.length, 2);
  assert.deepEqual(hubInfo.workspaces.map(item => item.slug).sort(), ['personal', 'work']);
  assert.equal(hubInfo.workspaces.find(item => item.slug === 'personal').workspace.name, '个人书签');
  assert.equal(hubInfo.workspaces.find(item => item.slug === 'work').peers[0].label, 'Chrome · 工作');

  await edgePersonal.engine.configure({ workspaceSlug: 'personal', label: 'Edge · 个人' });
  await edgePersonal.engine.setEnabled(true);
  await edgeWork.engine.configure({ workspaceSlug: 'work', label: 'Edge · 工作' });
  await edgeWork.engine.setEnabled(true);

  await settle(chromePersonal, edgePersonal);
  await settle(chromeWork, edgeWork);

  assert.deepEqual(treeContents(chromePersonal.api), treeContents(edgePersonal.api));
  assert.deepEqual(treeContents(chromeWork.api), treeContents(edgeWork.api));
  assert.equal(edgePersonal.api.find('1').children.length, 1);
  assert.equal(edgePersonal.api.find('1').children[0].title, '个人视频');
  assert.equal(edgeWork.api.find('1').children.length, 1);
  assert.equal(edgeWork.api.find('1').children[0].title, '公司内网');

  // Renaming workspace keeps auto-sync enabled and propagates to peer.
  const renamed = await chromeWork.engine.configure({ label: 'Chrome · 工作', workspaceName: '研发工作区', updateWorkspaceName: true });
  assert.equal(renamed.config.enabled, true);
  assert.equal(renamed.config.workspace.name, '研发工作区');
  const peerView = await edgeWork.engine.run();
  assert.equal(peerView.config.workspace.name, '研发工作区');
});

test('传统单目录保持向下兼容，inspectDirectory 识别为 single 模式', async () => {
  const legacyDir = new VirtualDirectoryHandle('LegacyShared');
  const a = hubParticipant(legacyDir, 'Chrome');
  const b = hubParticipant(legacyDir, 'Edge');
  await a.api.create({ parentId: '1', title: '传统目录书签', url: 'https://legacy.example/' });
  await a.engine.configure({ workspaceSlug: null, workspaceName: '旧目录' });
  await a.engine.setEnabled(true);

  const info = await b.engine.inspectDirectory();
  assert.equal(info.mode, 'single');
  assert.equal(info.workspace.name, '旧目录');
  assert.equal(info.peers.length, 1);
  assert.equal(info.suggestedLabel, 'Edge');

  await b.engine.configure({ workspaceSlug: null });
  await b.engine.setEnabled(true);
  await settle(a, b);
  assert.equal(b.api.find('1').children[0].title, '传统目录书签');
});

test('拒绝非法工作区 slug，并为中文或重名工作区生成安全目录名', async () => {
  assert.equal(validWorkspaceSlug('work-1'), true);
  assert.equal(validWorkspaceSlug('../escape'), false);
  assert.equal(validWorkspaceSlug('__proto__'), false);
  assert.equal(validWorkspaceSlug('a/b'), false);
  assert.equal(slugifyWorkspaceName('Work Space', []), 'work-space');
  assert.equal(slugifyWorkspaceName('Work Space', ['work-space']), 'work-space-2');
  assert.equal(slugifyWorkspaceName('个人书签', ['ws']), 'ws-2');

  const rootDir = new VirtualDirectoryHandle('Hub');
  const a = hubParticipant(rootDir);
  await assert.rejects(a.engine.configure({ workspaceSlug: '../bad' }), /标识无效/);
});

test('克隆 Profile 共享同一 actor 时自动检测冲突并自愈分叉，两端离线编辑均保留', async () => {
  const shared = new MemoryExchange();
  const original = participant(shared, 'Chrome · 原配置');
  const item = await original.api.create({ parentId: '1', title: '共享文档', url: 'https://clone.example/doc' });
  await start(original);

  // Clone IndexedDB state and browser bookmarks to simulate copying a Chromium Profile directory.
  const cloned = participant(shared, 'Chrome · 克隆配置');
  cloned.store.data.set('state', structuredClone(await original.engine.load()));
  cloned.api.tree = structuredClone(original.api.tree);
  cloned.api.nextId = original.api.nextId;

  const originalActor = (await original.engine.load()).actor;
  assert.equal((await cloned.engine.load()).actor, originalActor);

  // Original edits title and adds a bookmark, then publishes under originalActor.
  await original.api.update(item.id, { title: '原配置改名' });
  await original.api.create({ parentId: '1', title: '原配置新增', url: 'https://clone.example/original' });
  await original.engine.run();

  // Cloned profile concurrently edits URL of the same bookmark and adds its own bookmark.
  const clonedItem = cloned.api.find('1').children[0];
  await cloned.api.update(clonedItem.id, { url: 'https://clone.example/updated-url' });
  await cloned.api.create({ parentId: '1', title: '克隆端新增', url: 'https://clone.example/cloned' });

  const healedView = await cloned.engine.run();
  assert.equal(healedView.status.phase, 'ready');
  assert.notEqual(healedView.actor, originalActor, '克隆端必须切换到新的 actor 标识');
  assert.equal(healedView.status.actorHealed.from, originalActor);
  assert.equal(healedView.status.actorHealed.to, healedView.actor);

  // Validate published documents and converge both profiles.
  await settle(original, cloned);
  assert.deepEqual(treeContents(original.api), treeContents(cloned.api));
  const merged = original.api.find('1').children;
  assert.equal(merged.length, 3);
  const sharedDoc = merged.find(node => node.url === 'https://clone.example/updated-url');
  assert.ok(sharedDoc, '克隆端修改的 URL 应保留');
  assert.equal(sharedDoc.title, '原配置改名', '原配置修改的标题应保留');
  assert.ok(merged.some(node => node.title === '原配置新增'));
  assert.ok(merged.some(node => node.title === '克隆端新增'));
  assert.equal(shared.files.size, 2, '自愈后两个 Profile 各自拥有独立副本文件');
  for (const doc of shared.files.values()) {
    validateDocument(doc, doc.workspace);
  }
});

test('两克隆端读到同一副本后发布，同一位置插入和改名冲突均保留', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared);
  const first = await a.api.create({ parentId: '1', title: 'A', url: 'https://race.example/a' });
  await a.api.create({ parentId: '1', title: 'B', url: 'https://race.example/b' });
  await start(a);
  const seed = structuredClone(await a.engine.load());
  seed.clock.time = Date.now() + 60000; // Give both local edits identical clock times and ticks.
  await a.engine.save(seed); await b.engine.save(seed);
  b.api.tree = structuredClone(a.api.tree);
  b.api.nextId = a.api.nextId;
  for (const [peer, suffix] of [[a, 'X'], [b, 'Y']]) {
    await peer.api.update(first.id, { title: 'A-' + suffix });
    await peer.api.create({ parentId: '1', index: 1, title: suffix, url: 'https://race.example/' + suffix });
  }
  const read = shared.documents.bind(shared);
  let observed, resume;
  const captured = new Promise(resolve => { observed = resolve; });
  const wait = new Promise(resolve => { resume = resolve; });
  shared.documents = async () => {
    shared.documents = read;
    const before = await read();
    observed();
    await wait;
    return before;
  };
  const writing = b.engine.run();
  await captured;
  assert.equal((await a.engine.run()).status.phase, 'ready');
  resume();
  assert.equal((await writing).status.phase, 'ready');
  assert.equal(shared.files.size, 2);
  await settle(a, b);
  assert.notEqual((await a.engine.load()).actor, (await b.engine.load()).actor);
  assert.deepEqual(treeContents(a.api), treeContents(b.api));
  assert.deepEqual(a.api.find('1').children.slice(1, 3).map(item => item.title).sort(), ['X', 'Y']);
  assert.equal(a.api.find('1').children[3].title, 'B');
  assert.equal((await a.engine.summary()).conflicts.filter(item => item.field === 'title').length, 1);
  const writes = shared.writes;
  await settle(a, b);
  assert.equal(shared.writes, writes);
});

test('写盘后保存状态前崩溃（磁盘副本等于本地当前文档）不会误判为克隆 Profile', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared, 'Chrome');
  await a.api.create({ parentId: '1', title: '崩溃前写入', url: 'https://crash.example/' });
  const state = freshState();
  state.config = { ...state.config, workspace: shared.workspaceValue, label: 'Chrome', enabled: true };
  await captureLocal(state, await a.engine.bookmarks.read());
  const { actor } = state;
  const doc = makeDocument(state);
  // A pre-1.1 write can complete even though its local hash was not saved.
  await shared.write(`replica-${actor}.json`, doc);
  delete state.publishedSeq;
  state.publishedHash = 'stale-hash-before-crash';
  await a.store.set('state', state);

  const view = await a.engine.run();
  assert.equal(view.actor, actor, '不应误判分叉 actor');
  assert.equal(view.status.actorHealed, undefined);
  const migrated = await a.engine.load();
  const { publication, ...payload } = shared.files.get(migrated.publishedFile);
  assert.equal(migrated.publishedHash, await digest(payload));
});

test('写盘后保存前中断且重新编辑，恢复时保留身份并继续发布', async () => {
  const shared = new MemoryExchange(), a = participant(shared);
  const item = await a.api.create({ parentId: '1', title: '原始', url: 'https://crash-retry.example/' });
  await start(a);
  const { actor } = await a.engine.load();
  const write = shared.write.bind(shared);
  let durable;
  shared.write = async (...args) => {
    await write(...args);
    durable = await a.store.get('state');
    throw new Error('写盘之后中断');
  };
  await a.api.update(item.id, { title: '写盘前修改' });
  assert.equal((await a.engine.run()).status.phase, 'error');
  shared.write = write;
  assert.ok(durable.pendingPublish);
  await a.store.set('state', durable);
  await a.api.update(item.id, { title: '重试前又修改' });
  const after = await a.engine.run();
  assert.equal(after.actor, actor);
  assert.equal(after.status.actorHealed, undefined);
  assert.equal(shared.files.size, 1);
  assert.equal(Object.values([...shared.files.values()][0].records).find(r => r.title).title.value, '重试前又修改');
});

test('无 publishedSeq 的旧版克隆升级后保留新编辑，已发布历史不重签', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared);
  const item = await a.api.create({ parentId: '1', title: '旧标题', url: 'https://legacy-clone.example/' });
  const old = freshState();
  old.config = { ...old.config, label: 'Chrome', workspace: shared.workspaceValue, enabled: true };
  await captureLocal(old, await a.engine.bookmarks.read());
  old.publishedHash = await digest(makeDocument(old));
  delete old.publishedSeq;
  await shared.write(`replica-${old.actor}.json`, makeDocument(old));
  await b.engine.save(old);
  b.api.tree = structuredClone(a.api.tree);
  await a.api.update(item.id, { title: '原端已改名' });
  const advanced = structuredClone(old);
  await captureLocal(advanced, await a.engine.bookmarks.read(advanced.bindings));
  await shared.write(`replica-${old.actor}.json`, makeDocument(advanced));
  await b.api.update(item.id, { url: 'https://legacy-clone.example/changed' });
  const after = await b.engine.run();
  assert.equal(after.status.phase, 'ready');
  assert.notEqual(after.actor, old.actor);
  assert.deepEqual(after.conflicts, []);
  assert.equal(b.api.find(item.id).title, '原端已改名');
  assert.equal(b.api.find(item.id).url, 'https://legacy-clone.example/changed');
});

async function saveLegacyBranch(participant, state) {
  await participant.store.set('state', { ...state, records: makeDocument(state).records });
}

for (const time of [2000, 3000]) test(`旧版克隆同号改名（${time === 2000 ? '同一时间' : '时间不同'}）升级后均保留可恢复标题`, async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared);
  const item = await a.api.create({ parentId: '1', title: '原始', url: 'https://same-stamp.example/' });
  const baseline = freshState();
  baseline.config = { ...baseline.config, workspace: shared.workspaceValue, label: '旧端', enabled: true };
  await captureLocal(baseline, await a.engine.bookmarks.read(), 1000);
  baseline.publishedHash = await digest(makeDocument(baseline));
  delete baseline.publishedSeq;
  b.api.tree = structuredClone(a.api.tree);
  const aa = structuredClone(baseline), bb = structuredClone(baseline);
  const id = Object.keys(baseline.records).find(key => baseline.records[key].title);
  await a.api.update(item.id, { title: 'Z · 原端离线修改' });
  await b.api.update(item.id, { title: 'A · 克隆端离线修改' });
  await captureLocal(aa, await a.engine.bookmarks.read(aa.bindings), 2000);
  await captureLocal(bb, await b.engine.bookmarks.read(bb.bindings), time);
  const left = aa.records[id].title.stamp, right = bb.records[id].title.stamp;
  assert.equal(left.actor, right.actor);
  assert.equal(left.seq, right.seq);
  assert.equal(right.time, time);
  aa.publishedHash = await digest(makeDocument(aa));
  await shared.write(`replica-${baseline.actor}.json`, makeDocument(aa));
  await saveLegacyBranch(a, aa);
  await saveLegacyBranch(b, bb);

  assert.equal((await a.engine.run()).status.phase, 'ready');
  assert.equal((await b.engine.run()).status.phase, 'ready');
  await settle(a, b);
  assert.notEqual((await b.engine.load()).actor, baseline.actor);
  assert.deepEqual(treeContents(a.api), treeContents(b.api));
  const [winner, loser] = time === 2000 ? ['Z · 原端离线修改', 'A · 克隆端离线修改']
    : ['A · 克隆端离线修改', 'Z · 原端离线修改'];
  assert.equal(a.api.find(item.id).title, winner);
  const conflicts = (await a.engine.summary()).conflicts.filter(conflict => conflict.field === 'title');
  assert.deepEqual(conflicts.map(conflict => conflict.loser.value), [loser]);
  const writes = shared.writes;
  await settle(b, a);
  assert.equal(shared.writes, writes);
  await a.engine.restore(id, conflicts[0].key);
  await settle(a, b);
  assert.equal(b.api.find(item.id).title, loser);
  assert.deepEqual((await b.engine.summary()).conflicts, []);
});

for (const firstPublisher of ['original', 'clone', 'original-with-later-edit']) test(`旧版克隆同号排序保留同一间隙的两项（${firstPublisher}）`, async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared);
  for (const title of ['A', 'B']) await a.api.create({ parentId: '1', title, url: `https://legacy-order.example/${title}` });
  const baseline = freshState();
  baseline.config = { ...baseline.config, workspace: shared.workspaceValue, label: '旧端', enabled: true };
  await captureLocal(baseline, await a.engine.bookmarks.read(), 1000);
  baseline.publishedHash = await digest(makeDocument(baseline));
  delete baseline.publishedSeq;
  b.api.tree = structuredClone(a.api.tree);
  b.api.nextId = a.api.nextId;
  const aa = structuredClone(baseline), bb = structuredClone(baseline);
  for (const [peer, state, title] of [[a, aa, 'X'], [b, bb, 'Y']]) {
    await peer.api.create({ parentId: '1', index: 1, title, url: `https://legacy-order.example/${title}` });
    await captureLocal(state, await peer.engine.bookmarks.read(state.bindings), 2000);
  }
  assert.deepEqual(aa.records['root:toolbar'].children.stamp, bb.records['root:toolbar'].children.stamp);
  aa.publishedHash = await digest(makeDocument(aa));
  await shared.write(`replica-${baseline.actor}.json`, makeDocument(aa));
  await saveLegacyBranch(a, aa);
  await saveLegacyBranch(b, bb);

  const late = firstPublisher === 'original-with-later-edit';
  if (late) {
    assert.equal((await a.engine.run()).status.phase, 'ready');
    await a.api.create({ parentId: '1', title: 'Z', url: 'https://legacy-order.example/Z' });
    assert.equal((await a.engine.run()).status.phase, 'ready');
  }
  const initial = firstPublisher === 'clone' ? [b, a] : [a, b];
  await settle(...initial);
  const order = a.api.find('1').children.map(node => node.title);
  assert.equal(order[0], 'A');
  assert.deepEqual(order.slice(1, 3).sort(), ['X', 'Y']);
  assert.equal(order[3], 'B');
  if (late) assert.equal(order[4], 'Z');
  const writes = shared.writes;
  for (const peer of [a, b]) {
    peer.engine = new SyncEngine({ store: peer.store, bookmarks: peer.engine.bookmarks, exchange: () => shared, label: '旧端' });
  }
  await settle(...initial.toReversed());
  assert.equal(shared.writes, writes);
  assert.deepEqual(a.api.find('1').children.map(node => node.title), order);
  assert.deepEqual(b.api.find('1').children.map(node => node.title), order);
});

test('历经 320 次后台重启和本地新增后仍能发布，旧格式对端可合并', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared);
  await start(a);
  for (let i = 0; i < 320; i++) {
    a.engine = new SyncEngine({ store: a.store, bookmarks: a.engine.bookmarks, exchange: () => shared, label: 'Chrome' });
    const state = await a.engine.load();
    await a.api.create({ parentId: '1', title: `书签 ${i}`, url: `https://restart.example/${i}` });
    await captureLocal(state, await a.engine.bookmarks.read(state.bindings));
    await a.engine.save(state);
  }
  const state = await a.engine.load();
  assert.equal(Object.keys(state.vector).length, 321);
  assert.ok(Buffer.byteLength(JSON.stringify(makeDocument(state))) > MAX_FILE_BYTES);
  const legacy = freshState();
  legacy.config = { ...legacy.config, workspace: shared.workspaceValue, label: '旧端' };
  await b.api.create({ parentId: '1', title: '旧格式书签', url: 'https://legacy-restart.example/' });
  await captureLocal(legacy, await b.engine.bookmarks.read(), 1000);
  await shared.write(`replica-${legacy.actor}.json`, makeDocument(legacy));

  const published = await a.engine.run();
  assert.equal(published.status.phase, 'ready', published.status.message);
  const saved = await a.engine.load();
  const wire = shared.files.get(saved.publishedFile);
  assert.ok(Buffer.byteLength(JSON.stringify(wire)) < MAX_FILE_BYTES / 10);
  assert.deepEqual(validateDocument(wire, shared.workspaceValue.id).records, saved.records);
  await start(b);
  assert.deepEqual(treeContents(a.api), treeContents(b.api));
  assert.equal(published.bookmarks, 321);

  const invalid = structuredClone(wire);
  invalid.records['root:toolbar'].children.seen = invalid.causal.nodes.length + 1;
  assert.throws(() => validateDocument(invalid, shared.workspaceValue.id), /因果版本编码无效/);
});

test('因果树和模型只使用实际键，合法的同名旧标识仍可合并', () => {
  const context = causalContext({ toString: 2, hasOwnProperty: 3 });
  assert.equal(seenSequence(context, 'toString'), 2);
  const changed = changeContext(context, 'toString', undefined);
  assert.equal(seenSequence(changed, 'toString'), undefined);
  assert.equal(changed.size, 1);
  assert.ok(equalContexts(changed, causalContext({ hasOwnProperty: 3 })));
  const old = freshState('toString');
  old.config.workspace = { id: 'workspace-test' };
  changeFields(old, 'hasOwnProperty', { kind: 'bookmark', title: '标题', url: 'https://keys.example/',
    parent: 'root:toolbar', children: [], deleted: false }, 1000);
  const document = makeDocument(old, { compact: true });
  const state = freshState();
  mergeDocument(state, validateDocument(document, document.workspace));
  assert.deepEqual(materialize(state).children['root:toolbar'], ['hasOwnProperty']);
  assert.equal(state.vector.toString, 6);
});

test('合法旧标识的书签在浏览器中新增、更新和删除均能应用', async () => {
  const shared = new MemoryExchange(), a = participant(shared), source = freshState();
  source.config.workspace = shared.workspaceValue;
  const id = 'hasOwnProperty', url = 'https://logical-key.example/';
  changeFields(source, id, { kind: 'bookmark', title: '原始名称', url, parent: 'root:toolbar', children: [], deleted: false });
  const publish = () => shared.write(`replica-${source.actor}.json`, makeDocument(source));
  await publish();
  await start(a);
  assert.equal(a.api.find('1').children[0].title, '原始名称');
  changeFields(source, id, { title: '更新名称' });
  await publish();
  assert.equal((await a.engine.run()).status.plan.updates, 1);
  assert.equal(a.api.find('1').children[0].title, '更新名称');
  changeFields(source, id, { deleted: true });
  await publish();
  const preview = await a.engine.run({ preview: true });
  assert.equal(preview.status.plan.removes, 1);
  assert.equal(preview.status.planDetails[0].op, 'remove');
  const result = await a.engine.run();
  assert.equal(result.status.phase, 'ready');
  assert.equal(result.bookmarks, 0);
  assert.equal(a.api.find('1').children.length, 0);
});

test('上一版线性增量副本可读，原有因果计数保持一致', () => {
  const state = freshState('legacy-writer');
  state.config.workspace = { id: 'workspace-test' };
  changeFields(state, 'root:toolbar', { children: [] }, 1000);
  changeFields(state, 'root:other', { children: [] }, 1000);
  const doc = makeDocument(state);
  const original = structuredClone(doc);
  doc.records['root:toolbar'].children.seen = 0;
  doc.records['root:other'].children.seen = 1;
  doc.causal = [[], [[0, 1]]];
  const restored = validateDocument(doc, doc.workspace);
  assert.deepEqual(makeDocument({ ...state, records: restored.records }), original);
});

test('两端各 1,000 个交错会话的副本仍能合并并发布', async () => {
  const shared = new MemoryExchange(), a = participant(shared);
  for (const side of [0, 1]) {
    const state = freshState();
    state.config.workspace = shared.workspaceValue;
    for (let i = 0; i < 1000; i++) {
      state.editActor = `${state.actor}-${crypto.randomUUID()}`;
      const title = `书签 ${i}`, url = `https://interleaved.example/${side}/${i}`;
      changeFields(state, `bookmark-${side}-${i}`, { kind: 'bookmark', title, url,
        parent: 'root:toolbar', children: [], deleted: false }, 10000 + 2 * i + side);
      await a.api.create({ parentId: '1', title, url });
    }
    await shared.write(`replica-${state.actor}.json`, makeDocument(state, { compact: true }));
  }
  const view = await a.engine.configure();
  assert.equal(view.status.phase, 'preview', view.status.message);
  assert.equal(view.bookmarks, 2000);
  assert.equal(view.status.plan.total, 0);
  const after = await a.engine.setEnabled(true);
  assert.equal(after.status.phase, 'ready', after.status.message);
  assert.equal(after.bookmarks, 2000);
  const saved = await a.engine.load();
  assert.ok(Buffer.byteLength(JSON.stringify(shared.files.get(saved.publishedFile))) < MAX_FILE_BYTES);
});

test('分叉统一更新其他写入者、恢复记录和回放快照，保存后可重读', async () => {
  const shared = new MemoryExchange(), a = participant(shared);
  const state = freshState('cloned-writer');
  state.config.workspace = shared.workspaceValue;
  changeFields(state, 'bookmark-original', { kind: 'bookmark', title: '未发布修改', url: 'https://fork.example/',
    parent: 'root:toolbar', children: [], deleted: false }, 1000);
  const checkpoint = snapshotRecords(state.records);
  state.editActor = 'worker-writer';
  changeFields(state, 'bookmark-original', { title: '其他写入者' }, 2000);
  state.pendingApply = { id: 'checkpoint', records: checkpoint };
  state.conflicts.push({ key: 'bookmark-original:title:cloned-writer:2', id: 'bookmark-original', field: 'title',
    loser: checkpoint['bookmark-original'].title, winner: state.records['bookmark-original'].title });
  forkActor(state, 'replacement-writer', 1);
  await a.engine.save(state);
  const saved = await a.engine.load();
  const live = saved.records['bookmark-original'];
  const pending = saved.pendingApply.records['bookmark-original'];
  assert.equal(saved.vector['cloned-writer'], 1);
  assert.equal(live.title.stamp.actor, 'worker-writer');
  assert.equal(seenSequence(live.title.seen, 'replacement-writer'), pending.deleted.stamp.seq);
  assert.equal(seenSequence(live.title.seen, 'cloned-writer'), 1);
  assert.equal(pending.title.stamp.actor, 'replacement-writer');
  assert.deepEqual(saved.conflicts[0].loser, pending.title);
});

test('归档离线废弃 Profile 副本：移入 backups/archived-replicas 且保留已同步书签', async () => {
  const rootDir = new VirtualDirectoryHandle('Hub');
  const a = hubParticipant(rootDir, 'Chrome');
  const b = hubParticipant(rootDir, 'Edge');
  const c = hubParticipant(rootDir, 'Chrome (2)');

  await a.api.create({ parentId: '1', title: '保留书签', url: 'https://archive.example/keep' });
  await a.engine.configure({ workspaceSlug: 'team', workspaceName: '共享' });
  await a.engine.setEnabled(true);
  await b.engine.configure({ workspaceSlug: 'team', label: 'Edge' });
  await b.engine.setEnabled(true);
  await c.engine.configure({ workspaceSlug: 'team', label: 'Chrome (2)' });
  await c.engine.setEnabled(true);
  await settle(a, b, c);

  const cActor = (await c.engine.load()).actor;
  assert.equal((await a.engine.summary()).status.peers.length, 2);

  // Cannot archive self.
  await assert.rejects(a.engine.archivePeer((await a.engine.load()).actor), /不能移除当前/);

  // Archive offline profile c.
  const versions = (await a.engine.summary()).status.peers.find(peer => peer.actor === cActor).versions;
  const afterArchive = await a.engine.archivePeer(cActor, versions);
  assert.equal(afterArchive.status.peers.length, 1);
  assert.equal(afterArchive.status.peers.some(p => p.actor === cActor), false);

  const wsDir = await (await rootDir.getDirectoryHandle('workspaces')).getDirectoryHandle('team');
  assert.equal(versions.some(version => wsDir.children.has(version.name)), false);
  const archivedDir = await (await wsDir.getDirectoryHandle('backups')).getDirectoryHandle('archived-replicas');
  assert.equal([...archivedDir.children.keys()].some(name => name.startsWith(`replica-${cActor}.`)), true);

  await settle(a, b);
  assert.equal(a.api.find('1').children[0].title, '保留书签');
  assert.equal(b.api.find('1').children[0].title, '保留书签');
});

test('旧格式副本在归档写入时被更新，归档只隐藏确认过的旧版本', async () => {
  const dir = new VirtualDirectoryHandle();
  const a = hubParticipant(dir);
  await start(a);
  const exchange = new DirectoryExchange(dir);
  const b = participant(new MemoryExchange());
  const old = freshState();
  old.config = { ...old.config, workspace: (await a.engine.load()).config.workspace, label: '旧端' };
  await b.api.create({ parentId: '1', title: '已知条目', url: 'https://archive-race.example/known' });
  await captureLocal(old, await b.engine.bookmarks.read());
  const filename = `replica-${old.actor}.json`;
  await exchange.write(filename, makeDocument(old));
  await a.engine.run();
  const versions = (await a.engine.summary()).status.peers.find(peer => peer.actor === old.actor).versions;
  const backups = await dir.getDirectoryHandle('backups', { create: true });
  const archived = await backups.getDirectoryHandle('archived-replicas', { create: true });
  const getFile = archived.getFileHandle.bind(archived);
  archived.getFileHandle = async (...args) => {
    await b.api.create({ parentId: '1', title: '归档期间发布', url: 'https://archive-race.example/latest' });
    await captureLocal(old, await b.engine.bookmarks.read(old.bindings));
    await exchange.write(filename, makeDocument(old));
    return getFile(...args);
  };
  await a.engine.archivePeer(old.actor, versions);
  const after = await a.engine.run();
  assert.ok(after.status.peers.find(peer => peer.actor === old.actor));
  assert.ok(a.api.find('1').children.some(item => item.title === '归档期间发布'));
  assert.equal(dir.children.has(filename), true);
});

test('归档唯一发布端后新端仍可合并；归档数据有活跃后继后跳过读档', async () => {
  const root = new VirtualDirectoryHandle(), a = hubParticipant(root), b = hubParticipant(root);
  await a.api.create({ parentId: '1', title: '保留项', url: 'https://archive-only.example/keep' });
  const removed = await a.api.create({ parentId: '1', title: '删除项', url: 'https://archive-only.example/deleted' });
  await start(a);
  await a.api.remove(removed.id);
  await a.engine.run();

  const preview = await b.engine.configure({ workspaceSlug: null });
  assert.equal(preview.status.plan.creates, 1);
  const [old] = preview.status.peers;
  await b.engine.archivePeer(old.actor, old.versions);
  const exchange = new DirectoryExchange(root);
  assert.equal((await exchange.documents()).length, 0);
  const markerName = 'BookMarkSync.workspace.json';
  const marker = await root.getFileHandle(markerName);
  await root.removeEntry(markerName);
  assert.equal((await exchange.inspectDirectory()).mode, 'broken-single');
  await assert.rejects(exchange.workspace({ create: true }), /先恢复/);
  root.children.set(markerName, marker);

  const c = hubParticipant(root);
  await start(c);
  assert.deepEqual(c.api.find('1').children.map(node => node.title), ['保留项']);
  assert.deepEqual((await c.engine.summary()).status.peers, []);
  const [published] = await exchange.documents();
  assert.equal(published.document.publication.archives.length, 1);

  const backup = await (await root.getDirectoryHandle('backups')).getDirectoryHandle('archived-replicas');
  const archived = await backup.getFileHandle(published.document.publication.archives[0]);
  const original = archived.content;
  archived.content = '{';
  const d = hubParticipant(root);
  const joined = await d.engine.configure({ workspaceSlug: null });
  assert.equal(joined.status.phase, 'preview');
  assert.equal(joined.status.plan.creates, 1);

  const [current] = joined.status.peers;
  await d.engine.archivePeer(current.actor, current.versions);
  const e = hubParticipant(root);
  await start(e);
  assert.deepEqual(e.api.find('1').children.map(node => node.title), ['保留项']);
  assert.deepEqual((await e.engine.summary()).status.peers, []);
  archived.content = original;
});

test('没有可验证后继的损坏归档仍会阻止连接', async () => {
  const root = new VirtualDirectoryHandle(), a = hubParticipant(root), b = hubParticipant(root);
  await a.api.create({ parentId: '1', title: '唯一副本', url: 'https://archive-error.example/' });
  await start(a);
  const joined = await b.engine.configure();
  const [peer] = joined.status.peers;
  await b.engine.archivePeer(peer.actor, peer.versions);
  const backup = await (await root.getDirectoryHandle('backups')).getDirectoryHandle('archived-replicas');
  const [file] = backup.children.values();
  file.content = '{';
  await assert.rejects(hubParticipant(root).engine.configure(), /文件无法完整读取/);
});

async function setupArchiveResidue() {
  const root = new VirtualDirectoryHandle(), a = hubParticipant(root), b = hubParticipant(root);
  const remove = root.removeEntry.bind(root);
  await a.api.create({ parentId: '1', title: '第一份', url: 'https://archive-cleanup.example/old' });
  await start(a);
  const predecessor = (await a.engine.load()).publishedFile;
  root.removeEntry = async name => {
    if (name === predecessor) throw new Error('模拟前驱清理失败');
    return remove(name);
  };
  await a.api.create({ parentId: '1', title: '归档后保留', url: 'https://archive-cleanup.example/new' });
  assert.equal((await a.engine.run()).status.phase, 'ready');
  const successor = (await a.engine.load()).publishedFile;
  const [peer] = (await b.engine.configure()).status.peers;
  await assert.rejects(b.engine.archivePeer(peer.actor, peer.versions), /前驱清理失败/);
  assert.ok(root.children.has(predecessor) && root.children.has(successor));
  // A corrupt immutable predecessor is still covered by the verified archive.
  (await root.getFileHandle(predecessor)).content = '{';
  const archives = await (await root.getDirectoryHandle('backups')).getDirectoryHandle('archived-replicas');
  const [archive] = archives.children.values();
  return { root, a, b, predecessor, successor, archive, remove };
}

test('归档损坏时用完全匹配的有效原件，原件也损坏则拒绝同步', async () => {
  const { root, b, predecessor, successor, archive } = await setupArchiveResidue();
  archive.content = JSON.stringify({ ...JSON.parse(archive.content), label: '内容被更改' });
  const view = await b.engine.configure();
  assert.equal(view.status.phase, 'preview');
  assert.equal(view.status.plan.creates, 2);
  assert.equal(view.status.usesArchivedData, false);
  assert.equal(view.status.peers.length, 1);
  assert.ok(root.children.has(predecessor) && root.children.has(successor));
  (await root.getFileHandle(successor)).content = '{';
  const failed = await b.engine.run({ preview: true });
  assert.equal(failed.status.phase, 'error');
  assert.match(failed.status.message, /内容与记录不一致/);
  assert.equal(b.api.find('1').children.length, 0);
});

test('归档其他离线端时复用同步判定，已被替代的损坏前驱不会阻断', async () => {
  const { root, b, predecessor, successor } = await setupArchiveResidue();
  const c = hubParticipant(root, '第三端');
  await c.api.create({ parentId: '1', title: '第三端书签', url: 'https://fixture.example/archive-third' });
  await start(c);
  const actor = (await c.engine.load()).actor;
  const peer = (await b.engine.configure()).status.peers.find(item => item.actor === actor);
  await b.engine.archivePeer(peer.actor, peer.versions);
  const archives = await (await root.getDirectoryHandle('backups')).getDirectoryHandle('archived-replicas');
  assert.ok([...archives.children.keys()].some(name => name.startsWith(`replica-${actor}.`)));
  assert.ok(root.children.has(predecessor) && root.children.has(successor));
});

test('损坏前驱被占用时保留后继，清理成功后按顺序移除两者', async () => {
  const { root, b, predecessor, successor, remove } = await setupArchiveResidue();
  const exchange = new DirectoryExchange(root), unreadable = new Map();
  const snapshots = await exchange.documents({ unreadable });
  assert.ok(unreadable.has(predecessor));
  await exchange.cleanupArchivedPublications(snapshots);
  assert.ok(root.children.has(predecessor) && root.children.has(successor));
  await start(b);
  assert.ok(root.children.has(predecessor) && root.children.has(successor));
  assert.equal((await b.engine.run()).status.phase, 'ready');
  assert.ok(root.children.has(predecessor) && root.children.has(successor));
  const removed = [];
  root.removeEntry = async name => {
    if (root.children.has(name)) removed.push(name);
    await remove(name);
  };
  assert.equal((await b.engine.run()).status.phase, 'ready');
  assert.equal(root.children.has(predecessor), false);
  assert.equal(root.children.has(successor), false);
  assert.deepEqual(removed, [predecessor, successor]);
  assert.equal(b.api.find('1').children.length, 2);
  assert.deepEqual((await b.engine.summary()).status.peers, []);
});

test('旧清理在移除后继后中断，按需读已覆盖归档验证并恢复', async () => {
  const { root, b, predecessor, successor, archive, remove } = await setupArchiveResidue();
  await start(b);
  await remove(successor); // The old cleanup could remove the proof before its predecessor.
  const original = archive.content;
  archive.content = JSON.stringify({ ...JSON.parse(original), label: '归档校验不匹配' });
  const invalid = await b.engine.run();
  assert.equal(invalid.status.phase, 'error');
  assert.match(invalid.status.message, /文件无法完整读取/);
  assert.equal(root.children.has(predecessor), true);
  archive.content = original;
  const read = archive.getFile.bind(archive);
  let reads = 0;
  archive.getFile = async () => { reads++; return read(); };
  assert.equal((await b.engine.run()).status.phase, 'ready');
  assert.equal(root.children.has(predecessor), true);
  assert.ok(reads > 0);
  const newcomer = hubParticipant(root);
  await start(newcomer);
  assert.equal(newcomer.api.find('1').children.length, 2);
  root.removeEntry = remove;
  assert.equal((await b.engine.run()).status.phase, 'ready');
  assert.equal(root.children.has(predecessor), false);
  reads = 0;
  assert.equal((await b.engine.run()).status.phase, 'ready');
  assert.equal(reads, 0);
  assert.equal(b.api.find('1').children.length, 2);
});

test('原发布端在前驱被占用时重新发布，仍在新副本中保留前驱证据', async () => {
  const { root, a, predecessor, successor, remove } = await setupArchiveResidue();
  assert.equal((await a.engine.run()).status.phase, 'ready');
  assert.ok(root.children.has(predecessor) && root.children.has(successor));
  const published = (await a.engine.load()).publishedFile;
  const payload = JSON.parse((await root.getFileHandle(published)).content);
  assert.ok(payload.publication.replaces.includes(predecessor));
  root.removeEntry = remove;
  assert.equal((await a.engine.run()).status.phase, 'ready');
  assert.equal(root.children.has(predecessor), false);
  assert.equal(root.children.has(successor), false);
});

test('归档读取途中撤销权限时，即使后继可覆盖也进入授权恢复状态', async () => {
  const { root, b, archive, remove } = await setupArchiveResidue();
  root.removeEntry = remove;
  await start(b);
  const c = hubParticipant(root);
  const [peer] = (await c.engine.configure()).status.peers;
  await c.engine.archivePeer(peer.actor, peer.versions);
  const archives = await (await root.getDirectoryHandle('backups')).getDirectoryHandle('archived-replicas');
  const newer = [...archives.children.values()].find(file => file !== archive);
  assert.ok(JSON.parse(newer.content).publication.archives.includes(archive.name));
  archive.getFile = async () => { throw new DOMException('模拟撤销目录权限', 'NotAllowedError'); };
  let laterReads = 0;
  const readLater = newer.getFile.bind(newer);
  newer.getFile = async () => { laterReads++; return readLater(); };
  const result = await c.engine.run({ preview: true });
  assert.equal(result.status.phase, 'permission');
  assert.equal(laterReads, 0);
});

for (const kind of ['副本', '归档']) test(`读取首个${kind}超时即退出，剩余文件不再读取`, async t => {
  const root = new VirtualDirectoryHandle(), a = hubParticipant(root), b = hubParticipant(root);
  await start(a);
  await start(b);
  const exchange = new DirectoryExchange(root);
  const docs = await exchange.documents();
  const files = [];
  if (kind === '归档') {
    for (const source of docs) {
      await exchange.archiveReplica(source.document.writer, [{ name: source.name, hash: await digest(source.document) }]);
    }
    const dir = await (await root.getDirectoryHandle('backups')).getDirectoryHandle('archived-replicas');
    files.push(...dir.children.values());
  } else {
    for (const handle of root.children.values()) if (handle.name.startsWith('replica-')) files.push(handle);
  }
  assert.equal(files.length, 2);
  const [first, second] = files;
  const readFirst = first.getFile.bind(first);
  const readSecond = second.getFile.bind(second);
  let entered, reply, laterReads = 0;
  const waiting = new Promise(resolve => { entered = resolve; });
  first.getFile = () => { entered(); return new Promise(resolve => { reply = resolve; }); };
  second.getFile = async () => { laterReads++; return readSecond(); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const work = a.engine.run();
  await waiting;
  t.mock.timers.tick(10000);
  const result = await work;
  assert.equal(result.status.phase, 'error');
  assert.match(result.status.message, /一直没有响应/);
  assert.equal(laterReads, 0);
  reply(await readFirst());
  await Promise.resolve();
  assert.equal(laterReads, 0);
});

test('活跃后继可覆盖已损坏的不可变前驱，未被覆盖的旧文件仍阻止同步', async () => {
  const root = new VirtualDirectoryHandle(), a = hubParticipant(root), b = hubParticipant(root);
  await a.api.create({ parentId: '1', title: '已发布', url: 'https://retired-source.example/old' });
  await start(a);
  const predecessor = (await a.engine.load()).publishedFile;
  const remove = root.removeEntry.bind(root);
  root.removeEntry = async name => {
    if (name === predecessor) throw new Error('模拟前驱清理失败');
    await remove(name);
  };
  await a.api.create({ parentId: '1', title: '后继项', url: 'https://retired-source.example/new' });
  await a.engine.run();
  (await root.getFileHandle(predecessor)).content = '{';
  root.removeEntry = remove;
  await start(b);
  assert.equal(b.api.find('1').children.length, 2);
  assert.equal(root.children.has(predecessor), false);
  const legacy = await root.getFileHandle('replica-legacy-test.json', { create: true });
  legacy.content = '{';
  const result = await b.engine.run();
  assert.equal(result.status.phase, 'error');
  assert.match(result.status.message, /文件无法完整读取/);
  assert.equal(b.api.find('1').children.length, 2);
});

test('替代关系形成环时暂停应用并保留现有书签', async () => {
  const shared = new MemoryExchange(), a = participant(shared);
  await a.api.create({ parentId: '1', title: '本地书签', url: 'https://replica-cycle.example/' });
  await start(a);
  const sources = [freshState(), freshState()];
  const ids = sources.map(() => crypto.randomUUID());
  const names = sources.map((source, i) => `replica-${source.actor}.${ids[i]}.json`);
  for (const [i, state] of sources.entries()) {
    state.config.workspace = shared.workspaceValue;
    await shared.write(names[i], { ...makeDocument(state), publication: { id: ids[i], replaces: [names[1 - i]] } });
  }
  const before = a.api.mutations;
  const result = await a.engine.run();
  assert.equal(result.status.phase, 'error');
  assert.match(result.status.message, /形成循环/);
  assert.equal(a.api.mutations, before);
});

test('Hub 同名并发新建独立，根标识出现后仍列出两个子工作区', async () => {
  const dir = new VirtualDirectoryHandle(), a = hubParticipant(dir), b = hubParticipant(dir);
  assert.equal((await a.engine.inspectDirectory()).mode, 'empty');
  const [personal, work] = await Promise.all([
    a.engine.configure({ connection: 'new', workspaceName: '个人' }),
    b.engine.configure({ connection: 'new', workspaceName: '工作' }),
  ]);
  assert.notEqual(personal.config.workspaceSlug, work.config.workspaceSlug);
  await new DirectoryExchange(dir).workspace({ create: true });
  const listing = await a.engine.inspectDirectory();
  assert.ok(listing.workspace);
  assert.deepEqual(listing.workspaces.map(item => item.workspace.name).sort(), ['个人', '工作'].sort());
  await assert.rejects(a.engine.configure({ workspaceSlug: work.config.workspaceSlug, connection: 'join',
    expectedWorkspaceId: personal.config.workspace.id }), /已变化/);
});

test('Hub 标识写入未提交时，第二个工作区等待提交后继续创建', async () => {
  const root = new VirtualDirectoryHandle(), a = hubParticipant(root), b = hubParticipant(root);
  const open = root.getFileHandle.bind(root);
  const marker = 'BookMarkSync.hub.json';
  let entered, release, readPending, reads = 0;
  const writing = new Promise(resolve => { entered = resolve; });
  const finish = new Promise(resolve => { release = resolve; });
  const noticed = new Promise(resolve => { readPending = resolve; });
  root.getFileHandle = async (name, options) => {
    const file = await open(name, options);
    if (name === marker && options?.create) {
      const create = file.createWritable.bind(file);
      file.createWritable = async () => {
        const stream = await create();
        return { ...stream, async close() { entered(); await finish; await stream.close(); } };
      };
    } else if (name === marker && file.content === '' && ++reads === 2) readPending();
    return file;
  };
  const first = a.engine.configure({ connection: 'new', workspaceName: '首端' });
  await writing;
  const second = b.engine.configure({ connection: 'new', workspaceName: '次端' });
  await noticed;
  release();
  const connected = await Promise.all([first, second]);
  assert.ok(connected.every(item => item.status.phase === 'preview'));
  assert.equal((await a.engine.inspectDirectory()).workspaces.length, 2);
});

test('单目录并发初始化遇到延迟写入时，始终沿用已选中的工作区与已发布副本', async () => {
  const dir = new VirtualDirectoryHandle(), a = hubParticipant(dir), b = hubParticipant(dir);
  const open = dir.getFileHandle.bind(dir);
  const marker = 'BookMarkSync.workspace.json';
  let arrived, resume;
  const reachedMarker = new Promise(resolve => { arrived = resolve; });
  const unblock = new Promise(resolve => { resume = resolve; });
  let markerWrites = 0;
  dir.getFileHandle = async (name, options) => {
    if (name === marker && options?.create && ++markerWrites === 1) {
      arrived();
      await unblock;
    }
    return open(name, options);
  };
  await a.api.create({ parentId: '1', title: '首端书签', url: 'https://single-race.example/' });
  const first = a.engine.configure({ connection: 'single', workspaceName: '首个名称' });
  await reachedMarker;
  const second = b.engine.configure({ connection: 'single', workspaceName: '另一名称' });
  try {
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(markerWrites, 1);
  } finally { resume(); }
  const [initial, joined] = await Promise.all([first, second]);
  assert.equal(initial.config.workspace.id, joined.config.workspace.id);
  assert.equal(joined.config.workspace.name, '首个名称');
  await a.engine.setEnabled(true);
  const late = await hubParticipant(dir).engine.configure({ connection: 'single', workspaceName: '过期选择' });
  assert.equal(late.config.workspace.id, initial.config.workspace.id);
  assert.equal(late.status.plan.creates, 1);
  assert.equal(markerWrites, 1);
  await b.engine.setEnabled(true);
  await settle(a, b);
  assert.deepEqual(treeContents(a.api), treeContents(b.api));
});

test('单目录初始化期间另一端发布并归档，切换前重新确认归档来源', async () => {
  const root = new VirtualDirectoryHandle(), target = new VirtualDirectoryHandle('目标目录');
  const a = hubParticipant(root), author = hubParticipant(target), archiver = hubParticipant(target);
  await start(a);
  await author.api.create({ parentId: '1', title: '归档来源', url: 'https://switch-archive.example/' });
  const directoryKey = `selection:${crypto.randomUUID()}`;
  await a.store.set(directoryKey, target);
  let inject = false;
  a.engine.exchangeFactory = (handle, slug) => {
    const exchange = new DirectoryExchange(handle, slug);
    const workspace = exchange.workspace.bind(exchange);
    exchange.workspace = async options => {
      if (handle === target && options?.create && inject) {
        inject = false;
        await start(author);
        const [peer] = (await archiver.engine.configure()).status.peers;
        await archiver.engine.archivePeer(peer.actor, peer.versions);
        assert.deepEqual(await exchange.documents(), []);
      }
      return workspace(options);
    };
    return exchange;
  };
  const settings = { directoryKey, connection: 'single', workspaceSlug: null };
  const empty = await a.engine.configure(settings);
  assert.equal(empty.switchPreview.inbound.total, 0);
  inject = true;
  const updated = await a.engine.configure({ ...settings, switchConsent: empty.switchPreview.key });
  assert.equal(updated.switchPreview.inbound.creates, 1);
  assert.notEqual(updated.switchPreview.key, empty.switchPreview.key);
  assert.equal(updated.config.workspace.id, empty.config.workspace.id);
  assert.equal(await a.store.get('directory'), root);
});

test('损坏的 Hub 子工作区独立报告，健康工作区仍可连接同步', async () => {
  const dir = new VirtualDirectoryHandle(), a = hubParticipant(dir), b = hubParticipant(dir);
  const bad = await a.engine.configure({ connection: 'new', workspaceName: '损坏' });
  const good = await b.engine.configure({ connection: 'new', workspaceName: '健康' });
  await b.engine.setEnabled(true);
  const wsDir = await (await dir.getDirectoryHandle('workspaces')).getDirectoryHandle(bad.config.workspaceSlug);
  const marker = await wsDir.getFileHandle('BookMarkSync.workspace.json');
  for (const content of ['{', 'null']) {
    marker.content = content;
    const listing = await hubParticipant(dir).engine.inspectDirectory();
    assert.equal(listing.mode, 'hub');
    assert.deepEqual(listing.workspaces.map(item => item.slug), [good.config.workspaceSlug]);
    assert.deepEqual(listing.unavailableWorkspaces.map(item => item.slug), [bad.config.workspaceSlug]);
    assert.ok(listing.unavailableWorkspaces[0].message);
  }
  const c = hubParticipant(dir);
  const joined = await c.engine.configure({ connection: 'join', workspaceSlug: good.config.workspaceSlug,
    expectedWorkspaceId: good.config.workspace.id });
  assert.equal(joined.status.phase, 'preview');
  assert.equal((await c.engine.setEnabled(true)).status.phase, 'ready');
});

test('根目录或 Hub 标识损坏时健康子工作区仍可发现、连接和同步', async () => {
  const root = new VirtualDirectoryHandle(), a = hubParticipant(root);
  await a.api.create({ parentId: '1', title: '健康工作区书签', url: 'https://healthy-hub.example/' });
  const { config } = await a.engine.configure({ connection: 'new', workspaceName: '健康工作区' });
  await a.engine.setEnabled(true);
  await new DirectoryExchange(root).workspace({ create: true });
  const rootName = 'BookMarkSync.workspace.json', hubName = 'BookMarkSync.hub.json';
  const rootMarker = await root.getFileHandle(rootName), hubMarker = await root.getFileHandle(hubName);
  const originalRoot = rootMarker.content;
  rootMarker.content = '{';
  const badRoot = await a.engine.inspectDirectory();
  assert.deepEqual(badRoot.directoryIssues.map(issue => issue.file), [rootName]);
  assert.deepEqual(badRoot.workspaces.map(item => item.slug), [config.workspaceSlug]);
  rootMarker.content = originalRoot;
  hubMarker.content = '';
  const b = hubParticipant(root);
  const badHub = await b.engine.inspectDirectory();
  assert.deepEqual(badHub.directoryIssues.map(issue => issue.file), [hubName]);
  assert.deepEqual(badHub.workspaces.map(item => item.slug), [config.workspaceSlug]);
  const joined = await b.engine.configure({ connection: 'join', workspaceSlug: config.workspaceSlug,
    expectedWorkspaceId: config.workspace.id });
  assert.equal(joined.status.phase, 'preview');
  assert.equal((await b.engine.setEnabled(true)).status.phase, 'ready');
  assert.equal(b.api.find('1').children[0].title, '健康工作区书签');
});

test('同名普通文件占用多工作区路径时，仍可发现并连接根工作区', async () => {
  const root = new VirtualDirectoryHandle(), a = hubParticipant(root), b = hubParticipant(root);
  await a.api.create({ parentId: '1', title: '传统根目录', url: 'https://legacy-root.example/' });
  await start(a);
  await new DirectoryExchange(root).write('workspaces', { unrelated: true });
  const inspect = await b.engine.inspectDirectory();
  assert.deepEqual(inspect.directoryIssues.map(issue => issue.file), ['workspaces']);
  const result = await b.engine.configure({ connection: 'join', workspaceSlug: null, expectedWorkspaceId: inspect.workspace.id });
  assert.equal(result.status.phase, 'preview');
  assert.equal(result.status.plan.creates, 1);
});

test('切换前展示双向内容，取消或预览过期时保留原连接', async () => {
  const dir = new VirtualDirectoryHandle(), a = hubParticipant(dir), b = hubParticipant(dir);
  await a.api.create({ parentId: '1', title: '个人书签', url: 'https://switch.example/personal' });
  await b.api.create({ parentId: '1', title: '工作书签', url: 'https://switch.example/work' });
  await a.engine.configure({ workspaceSlug: 'personal' }); await a.engine.setEnabled(true);
  const target = await b.engine.configure({ workspaceSlug: 'work' }); await b.engine.setEnabled(true);
  const settings = { connection: 'join', workspaceSlug: 'work', expectedWorkspaceId: target.config.workspace.id };
  const first = await a.engine.configure(settings);
  assert.equal(first.config.workspaceSlug, 'personal');
  assert.equal(first.switchPreview.inbound.creates, 1);
  assert.deepEqual(first.switchPreview.outboundTitles, ['个人书签']);
  assert.equal((await new DirectoryExchange(dir, 'work').documents()).length, 1);
  await a.api.create({ parentId: '1', title: '预览后新增', url: 'https://switch.example/late' });
  const changed = await a.engine.configure({ ...settings, switchConsent: first.switchPreview.key });
  assert.equal(changed.config.workspaceSlug, 'personal');
  assert.equal(changed.switchPreview.outbound, 2);
  const joined = await a.engine.configure({ ...settings, switchConsent: changed.switchPreview.key });
  assert.equal(joined.config.workspaceSlug, 'work');
  assert.equal(joined.config.enabled, false);
  assert.equal((await new DirectoryExchange(dir, 'work').documents()).length, 1);
});

test('新旧目录的数据各自有效但合并超限时，原目录、身份与自动同步保留', async () => {
  const current = new VirtualDirectoryHandle('原目录'), next = new VirtualDirectoryHandle('新目录');
  const a = hubParticipant(current), b = hubParticipant(next, 'Edge');
  const long = 'x'.repeat(197000);
  for (let i = 0; i < 56; i++) {
    await a.api.create({ parentId: '1', title: `原目录 ${i}`, url: `https://fixture.example/current/${i}/${long}` });
    await b.api.create({ parentId: '1', title: `新目录 ${i}`, url: `https://fixture.example/next/${i}/${long}` });
  }
  await start(a); await start(b);
  const before = await a.store.get('state');
  const browser = treeContents(a.api);
  const directoryKey = `selection:${crypto.randomUUID()}`;
  await a.store.set(directoryKey, next);
  const settings = { directoryKey, connection: 'join', expectedWorkspaceId: (await b.engine.load()).config.workspace.id };
  const first = await a.engine.configure(settings);
  assert.equal(first.switchPreview.inbound.creates, 56);
  await assert.rejects(a.engine.configure({ ...settings, switchConsent: first.switchPreview.key }), /20 MiB/);
  assert.equal(await a.store.get('directory'), current);
  assert.deepEqual(await a.store.get('state'), before);
  assert.deepEqual(treeContents(a.api), browser);
  await a.api.create({ parentId: '2', title: '原目录仍在同步', url: 'https://fixture.example/still-connected' });
  assert.equal((await a.engine.run()).status.phase, 'ready');
  const [oldSource] = await new DirectoryExchange(current).documents();
  assert.equal(oldSource.document.writer, before.actor);
  assert.ok(Object.values(oldSource.document.records).some(record => record.title?.value === '原目录仍在同步'));
});

test('副本含相对网址时在写入书签和检查点前拒绝，移除坏副本后可继续', async () => {
  const root = new VirtualDirectoryHandle(), a = hubParticipant(root);
  await start(a);
  const exchange = new DirectoryExchange(root);
  const remote = freshState('fixture-url-writer');
  remote.config.workspace = (await a.engine.load()).config.workspace;
  for (const [i, url] of ['https://fixture.example/valid', 'example.com'].entries()) {
    changeFields(remote, `fixture-url-node-${i}`, { kind: 'bookmark', title: `样本 ${i}`,
      url, parent: 'root:toolbar', children: [], deleted: false });
  }
  const document = makeDocument(remote, { compact: true });
  const file = 'replica-fixture-url-writer.json';
  const saved = await a.engine.load();
  const mutations = a.api.mutations;
  await exchange.write(file, document);
  const invalid = await a.engine.run();
  assert.equal(invalid.status.phase, 'error');
  assert.match(invalid.status.message, /书签内容无效/);
  const after = await a.engine.load();
  assert.equal(after.pendingApply, null);
  assert.deepEqual(after.records, saved.records);
  assert.equal(a.api.mutations, mutations);
  await root.removeEntry(file);
  assert.equal((await a.engine.run()).status.phase, 'ready');
  assert.equal(a.api.mutations, mutations);
  for (const url of ['javascript:void(0)', 'chrome://bookmarks/', 'edge://favorites/']) {
    changeFields(remote, 'fixture-url-node-1', { url });
    assert.doesNotThrow(() => validateDocument(makeDocument(remote, { compact: true }), remote.config.workspace.id));
  }
});

test('同名目录且标识相同的两次连接也会使旧选择器失效', async () => {
  const root = new VirtualDirectoryHandle('同名'), target = new VirtualDirectoryHandle('同名');
  const a = hubParticipant(root);
  await start(a);
  const picked = await a.engine.inspectDirectory();
  const exchange = new DirectoryExchange(target);
  await exchange.write('BookMarkSync.workspace.json', picked.workspace);
  const fromOldPicker = { connection: 'new', workspaceName: '旧选择器', expectedConnectionRevision: picked.connectionRevision };
  const proposal = await a.engine.configure(fromOldPicker);
  assert.ok(proposal.switchPreview);
  const key = `selection:${crypto.randomUUID()}`;
  await a.store.set(key, target);
  const connected = await a.engine.configure({ directoryKey: key, expectedWorkspaceId: picked.workspace.id, connection: 'join' });
  assert.notEqual(connected.config.connectionRevision, picked.connectionRevision);
  await assert.rejects(a.engine.configure({ ...fromOldPicker, switchConsent: proposal.switchPreview.key }), /目录连接已变化/);
  assert.equal((await exchange.inspectDirectory()).workspaces.length, 0);
  assert.equal(await a.store.get('directory'), target);
});

test('多 Chromium 浏览器识别与防重名建议', () => {
  assert.equal(detectBrowserLabel('Mozilla/5.0 Chrome/130.0.0.0 Edg/130.0.0.0'), 'Edge');
  assert.equal(detectBrowserLabel('Mozilla/5.0 Chrome/130.0.0.0 OPR/114.0.0.0'), 'Opera');
  assert.equal(detectBrowserLabel('Mozilla/5.0 Chrome/130.0.0.0 Vivaldi/6.9'), 'Vivaldi');
  assert.equal(detectBrowserLabel('Mozilla/5.0 Chrome/130.0.0.0 Brave/1.70'), 'Brave');
  const maskedUA = 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36';
  assert.equal(detectBrowserLabel(maskedUA), 'Chromium');
  assert.equal(detectBrowserLabel(maskedUA, ['Google Chrome']), 'Chrome');
  assert.equal(detectBrowserLabel(maskedUA, ['Vivaldi']), 'Vivaldi');
  assert.equal(detectBrowserLabel(maskedUA, [], true), 'Brave');

  const peers = [
    { actor: 'actor-11111111', label: 'Chrome' },
    { actor: 'actor-22222222', label: 'Chrome (2)' },
  ];
  assert.equal(suggestProfileLabel('Chrome', peers, 'actor-self0000'), 'Chrome (3)');
  assert.equal(suggestProfileLabel('Edge', peers, 'actor-self0000'), 'Edge');
});

test('预览计划明细包含增改移删与文件夹排序，同时保持 status.plan 结构不变', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared, 'Chrome');
  const b = participant(shared, 'Edge');
  const first = await a.api.create({ parentId: '1', title: '第一项', url: 'https://plan.example/1' });
  const second = await a.api.create({ parentId: '1', title: '第二项', url: 'https://plan.example/2' });
  await start(a); await start(b); await settle(a, b);

  await b.engine.setEnabled(false);
  await a.api.move(second.id, { parentId: '1', index: 0 });
  await a.api.create({ parentId: '1', title: '第三项', url: 'https://plan.example/3' });
  await a.api.update(first.id, { title: '第一项已改名' });
  await a.engine.run();

  const preview = await b.engine.run({ preview: true });
  assert.deepEqual(preview.status.plan, { creates: 1, updates: 1, moves: 0, removes: 0, reorders: 1, total: 3 });
  assert.equal(preview.status.planDetails.some(item => item.op === 'create' && item.title === '第三项'), true);
  assert.equal(preview.status.planDetails.some(item => item.op === 'update' && item.title === '第一项已改名'), true);
  assert.equal(preview.status.planDetails.some(item => item.op === 'reorder' && item.title === '收藏栏'), true);
});

test('backup() 在子目录句柄挂起时按超时退出，不永久阻塞队列', async t => {
  let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const exchange = new DirectoryExchange({
    getDirectoryHandle() {
      entered();
      return new Promise(() => {});
    },
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const promise = exchange.backup('actor-12345678', [{ children: [{ children: [] }] }]);
  await waiting;
  t.mock.timers.tick(10000);
  await assert.rejects(promise, error => error.code === 'directory-timeout' && /打开备份目录/.test(error.message));
});
