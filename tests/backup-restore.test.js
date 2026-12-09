import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserBookmarks } from '../extension/lib/bookmarks.js';
import { SyncEngine } from '../extension/lib/engine.js';
import { DirectoryExchange } from '../extension/lib/storage.js';
import { changeFields, freshState, makeDocument, MAX_FILE_BYTES } from '../extension/lib/model.js';
import { MemoryBookmarks, MemoryExchange, MemoryStore, participant, settle, start, treeContents } from './helpers.js';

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
    return { size: new TextEncoder().encode(content).byteLength, lastModified, async text() { return content; } };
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
  constructor(name = 'shared') {
    this.kind = 'directory';
    this.name = name;
    this.children = new Map();
  }
  async queryPermission() { return 'granted'; }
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

function diskParticipant(rootDir, label = 'Chrome') {
  const store = new MemoryStore();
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
  const engine = new SyncEngine({ store, bookmarks, exchange: (handle, slug) => new DirectoryExchange(handle, slug), label });
  return { store, api, engine };
}

test('历史快照列表、差异预览与因果安全整树回滚：恢复结果同步到对端且不被旧状态反覆盖', async () => {
  const dir = new VirtualDirectoryHandle('Shared');
  const chrome = diskParticipant(dir, 'Chrome');
  const edge = diskParticipant(dir, 'Edge');

  const folder = await chrome.api.create({ parentId: '1', title: '常用文档' });
  const keep = await chrome.api.create({ parentId: folder.id, title: '核心手册', url: 'https://backup.example/manual' });
  await chrome.api.create({ parentId: folder.id, title: '架构图', url: 'https://backup.example/arch' });
  await start(chrome); await start(edge); await settle(chrome, edge);

  // Trigger a minor change on Edge so Chrome creates an automatic backup before applying.
  await edge.api.create({ parentId: '1', title: '临时条目', url: 'https://backup.example/temp' });
  await settle(edge, chrome);

  const backups = await chrome.engine.listBackups();
  assert.ok(backups.length >= 1, '应用前应已自动生成备份快照');
  const targetBackup = backups.find(item => item.bookmarks === 2 && item.folders === 1);
  assert.ok(targetBackup, '应能列出包含 2 条书签 1 个文件夹的历史快照');
  assert.match(targetBackup.label, /Chrome/);

  // Simulate accidental destructive edits on Edge synced to Chrome.
  const edgeFolder = edge.api.find('1').children.find(node => node.title === '常用文档');
  await edge.api.removeTree(edgeFolder.id);
  await settle(edge, chrome);
  assert.equal(chrome.api.find('1').children.some(node => node.title === '常用文档'), false);

  // Preview rollback on Chrome.
  const preview = await chrome.engine.previewBackupRestore({ name: targetBackup.name, mode: 'replace' });
  assert.equal(preview.mode, 'replace');
  assert.equal(preview.plan.creates, 3); // 1 folder + 2 bookmarks
  assert.equal(preview.plan.removes, 1); // 临时条目 not in targetBackup
  assert.ok(preview.details.some(item => item.op === 'create' && item.title === '核心手册'));

  // Stale consent key is rejected.
  await assert.rejects(
    chrome.engine.restoreBackup({ name: targetBackup.name, mode: 'replace', consentKey: 'stale-key' }),
    /重新预览/,
  );

  // Execute causal-safe rollback and settle with Edge.
  const restored = await chrome.engine.restoreBackup({ name: targetBackup.name, mode: 'replace', consentKey: preview.key });
  assert.equal(restored.status.phase, 'ready');
  await settle(chrome, edge);

  assert.deepEqual(treeContents(chrome.api), treeContents(edge.api));
  const restoredFolder = edge.api.find('1').children.find(node => node.title === '常用文档');
  assert.ok(restoredFolder, '回滚后的文件夹应因果安全地传播到 Edge，不被旧删除反覆盖');
  assert.deepEqual(restoredFolder.children.map(node => node.title), ['核心手册', '架构图']);
  assert.equal(keep.url, restoredFolder.children[0].url);
});

test('外部导出的 JSON 备份支持安全导入到独立恢复文件夹，不删除现有书签；损坏或非法路径备份被安全拒绝', async () => {
  const dir = new VirtualDirectoryHandle('Shared');
  const a = diskParticipant(dir, 'Chrome');
  await a.api.create({ parentId: '1', title: '当前书签', url: 'https://current.example/' });
  await start(a);

  const externalBackup = {
    schema: 1,
    createdAt: Date.now() - 3600000,
    tree: [{
      id: '0', title: '', children: [
        {
          id: '1', parentId: '0', title: '书签栏', folderType: 'bookmarks-bar', children: [
            { id: '10', parentId: '1', title: '外部恢复项', url: 'https://external.example/1' },
          ],
        },
        { id: '2', parentId: '0', title: '其他书签', folderType: 'other', children: [] },
      ],
    }],
  };

  const preview = await a.engine.previewBackupRestore({ backup: externalBackup, mode: 'folder' });
  assert.equal(preview.mode, 'folder');
  assert.equal(preview.bookmarks, 1);
  assert.equal(preview.plan.removes, 0);

  const after = await a.engine.restoreBackup({ backup: externalBackup, mode: 'folder', consentKey: preview.key });
  assert.equal(after.status.phase, 'ready');
  assert.equal(a.api.find('1').children[0].title, '当前书签', '现有书签必须保持不变');
  const importFolder = a.api.find('2').children.find(node => node.title.startsWith('BookMarkSync 恢复 '));
  assert.ok(importFolder);
  assert.equal(importFolder.children[0].children[0].title, '外部恢复项');

  // Path traversal and corrupted backups are safely handled.
  const exchange = new DirectoryExchange(dir);
  await assert.rejects(exchange.readBackup('../BookMarkSync.workspace.json'), /文件名无效/);
  const backupsDir = await dir.getDirectoryHandle('backups', { create: true });
  const corrupt = await backupsDir.getFileHandle('backup-actor1234-9999999999999.json', { create: true });
  corrupt.content = '{broken';
  const listed = await a.engine.listBackups();
  assert.equal(listed.some(item => item.name === 'backup-actor1234-9999999999999.json' && item.corrupted), true);
});

test('冲突路径可视化解析、忽略冲突跨端传播以及恢复记录搜索与筛选', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared, 'Chrome · 工作');
  const b = participant(shared, 'Edge · 个人');
  const f1 = await a.api.create({ parentId: '1', title: '前端资料' });
  const f2 = await a.api.create({ parentId: '1', title: '后端资料' });
  const bm = await a.api.create({ parentId: '1', title: '共享文档', url: 'https://conflict-ui.example/doc' });
  await start(a); await start(b); await settle(a, b);

  // Create concurrent parent move conflict.
  await a.api.move(bm.id, { parentId: f1.id });
  const bBm = b.api.find('1').children.find(node => node.title === '共享文档');
  const bF2 = b.api.find('1').children.find(node => node.title === '后端资料');
  await b.api.move(bBm.id, { parentId: bF2.id });
  await settle(a, b);

  const view = await a.engine.summary({ filter: 'conflicts' });
  assert.equal(view.conflicts.length, 1);
  const conflict = view.conflicts[0];
  assert.equal(conflict.field, 'parent');
  assert.ok([conflict.winnerDisplay, conflict.loserDisplay].includes('收藏栏 / 前端资料'));
  assert.ok([conflict.winnerDisplay, conflict.loserDisplay].includes('收藏栏 / 后端资料'));
  assert.ok(conflict.winnerLabel && conflict.loserLabel);

  // Search filter matches readable folder path.
  const matched = await a.engine.summary({ query: '前端资料', filter: 'conflicts' });
  assert.equal(matched.conflicts.length, 1);
  const unmatched = await a.engine.summary({ query: '不存在的关键字', filter: 'conflicts' });
  assert.equal(unmatched.conflicts.length, 0);

  // Dismiss conflict and verify dismissal propagates to peer without changing bookmark parent.
  const parentBefore = a.api.find(bm.id).parentId;
  await a.engine.dismissConflict(conflict.key);
  await settle(a, b);
  assert.equal(a.api.find(bm.id).parentId, parentBefore);
  assert.equal((await a.engine.summary()).conflicts.length, 0);
  assert.equal((await b.engine.summary()).conflicts.length, 0);
});

test('独立文件夹导入保留此前已被拦截的本地书签', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  for (let i = 0; i < 30; i++) await a.api.create({ parentId: '1', title: `书签 ${i}`, url: `https://backup.example/${i}` });
  await start(a); await start(b); await settle(a, b);
  const backup = { schema: 1, tree: await b.api.getTree() };
  await a.engine.configure({ safeguard: { enabled: false, ratio: 0.5 } });
  for (const node of a.api.find('1').children.slice(0, 22)) await a.api.remove(node.id);
  await a.engine.run();
  const blocked = await b.engine.run();
  assert.equal(blocked.status.phase, 'safeguard');
  const preview = await b.engine.previewBackupRestore({ backup, mode: 'folder' });
  const after = await b.engine.restoreBackup({ backup, mode: 'folder', consentKey: preview.key });
  assert.equal(after.status.safeguard.direction, 'incoming');
  assert.equal(after.status.safeguard.removes, 22);
  assert.equal(b.api.find('1').children.length, 30);
  assert.equal(b.api.find('2').children.length, 1);
});

test('回滚预览使用暂停期间的本地编辑和最新远端，远端变化使确认失效', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  await a.api.create({ parentId: '1', title: '共同书签', url: 'https://backup.example/shared' });
  await start(a); await start(b); await settle(a, b);
  await b.engine.setEnabled(false);
  const backup = await b.engine.exportBackup();
  await b.api.create({ parentId: '1', title: '暂停期间的本地新增', url: 'https://backup.example/local' });
  const preview = await b.engine.previewBackupRestore({ backup });
  assert.equal(preview.plan.removes, 1);
  assert.equal(preview.workspacePlan.removes, 0);
  await a.api.create({ parentId: '1', title: '预览后的远端新增', url: 'https://backup.example/remote' });
  await a.engine.run();
  const saved = await b.store.get('state'), writes = shared.writes, backups = shared.backups.length;
  await assert.rejects(b.engine.restoreBackup({ backup, consentKey: preview.key }), /重新预览/);
  assert.deepEqual(await b.store.get('state'), saved);
  assert.equal(shared.writes, writes);
  assert.equal(shared.backups.length, backups);
  assert.equal(b.api.find('1').children.length, 2);
  const fresh = await b.engine.previewBackupRestore({ backup });
  assert.equal(fresh.workspacePlan.removes, 1);
  assert.equal(fresh.workspacePlan.removed[0].title, '预览后的远端新增');
  const done = await b.engine.restoreBackup({ backup, consentKey: fresh.key });
  assert.equal(done.status.phase, 'paused');
  assert.equal(b.api.find('1').children.length, 1);
  await a.engine.run();
  assert.equal(a.api.find('1').children.length, 1);
});

test('回滚与历史墓碑合并后超限，替换前拒绝且不保存状态', async () => {
  const shared = new MemoryExchange(), a = participant(shared);
  const long = 'x'.repeat(197000);
  for (let i = 0; i < 56; i++) await a.api.create({ parentId: '1', title: `现有 ${i}`, url: `https://backup.example/old/${i}/${long}` });
  await start(a);
  const backup = await a.engine.exportBackup();
  backup.tree[0].children[0].children = Array.from({ length: 56 }, (_, i) =>
    ({ title: `历史 ${i}`, url: `https://backup.example/restore/${i}/${long}` }));
  const preview = await a.engine.previewBackupRestore({ backup });
  const saved = await a.store.get('state'), before = treeContents(a.api), writes = shared.writes;
  await assert.rejects(a.engine.restoreBackup({ backup, consentKey: preview.key }), /20 MiB/);
  assert.deepEqual(await a.store.get('state'), saved);
  assert.deepEqual(treeContents(a.api), before);
  assert.equal(shared.writes, writes);
  assert.equal(shared.backups.length, 0);
});

test('暂停时导入独立文件夹不拉取已发布的普通删除', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const original = await a.api.create({ parentId: '1', title: '已有书签', url: 'https://fixture.example/current' });
  await start(a); await start(b); await settle(a, b);
  await b.engine.setEnabled(false);
  const backup = await b.engine.exportBackup();
  await a.api.remove(original.id);
  await a.engine.run();
  const preview = await b.engine.previewBackupRestore({ backup, mode: 'folder' });
  const writes = shared.writes;
  const result = await b.engine.restoreBackup({ backup, mode: 'folder', consentKey: preview.key });
  assert.equal(result.config.enabled, false);
  assert.equal(result.status.phase, 'paused');
  assert.equal(b.api.find('1').children.length, 1);
  assert.equal(b.api.find('2').children.length, 1);
  assert.equal(shared.writes, writes);
  await b.engine.setEnabled(true);
  assert.equal(b.api.find('1').children.length, 0);
});

test('回滚自己的移动书签映射快照保留对端原生根，不增建同名文件夹', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  await a.api.create({ parentId: '3', title: '移动书签', url: 'https://fixture.example/mobile' });
  b.api.tree[0].children = b.api.tree[0].children.filter(root => root.id !== '3');
  await start(a); await start(b); await settle(a, b);
  const backup = await b.engine.exportBackup();
  const [mapping] = backup.virtualRoots;
  assert.deepEqual(mapping, { id: b.api.find('2').children[0].id, role: 'root:mobile' });
  const invalidMapping = { ...backup, virtualRoots: [{ ...mapping, id: 'missing-folder' }] };
  await assert.rejects(b.engine.previewBackupRestore({ backup: invalidMapping }), /映射无效/);
  const { virtualRoots, ...legacy } = backup;
  await assert.rejects(a.engine.previewBackupRestore({ backup: legacy }), /无法可靠识别/);
  assert.equal((await a.engine.previewBackupRestore({ backup: legacy, mode: 'folder' })).plan.removes, 0);
  const preview = await b.engine.previewBackupRestore({ backup });
  assert.equal(preview.plan.total, 0);
  assert.equal(preview.workspacePlan.total, 0);
  await b.engine.restoreBackup({ backup, consentKey: preview.key });
  await settle(a, b);
  assert.equal(b.api.find('2').children.length, 1);
  assert.equal(b.api.find(mapping.id).children[0].title, '移动书签');
  assert.equal(a.api.find('3').children[0].title, '移动书签');
});

test('整树回滚需要可写的操作前备份，备份失败不修改书签或状态', async () => {
  const shared = new MemoryExchange(), a = participant(shared);
  await a.api.create({ parentId: '1', title: '不要覆盖', url: 'https://fixture.example/keep' });
  const backup = { schema: 1, tree: [{ children: [{ folderType: 'bookmarks-bar', children: [] }] }] };
  await assert.rejects(a.engine.previewBackupRestore({ backup }), /连接可写/);
  await assert.rejects(a.engine.restoreBackup({ backup, consentKey: 'old' }), /连接可写/);
  assert.equal((await a.engine.previewBackupRestore({ backup, mode: 'folder' })).plan.removes, 0);
  await start(a);
  const covered = await a.engine.exportBackup();
  covered.tree[0].children[0].children = [];
  const preview = await a.engine.previewBackupRestore({ backup: covered });
  const before = treeContents(a.api), saved = await a.store.get('state'), writes = shared.writes;
  shared.backup = async () => { throw new Error('模拟无法写入操作前快照'); };
  await assert.rejects(a.engine.restoreBackup({ backup: covered, consentKey: preview.key }), /无法写入/);
  assert.deepEqual(treeContents(a.api), before);
  assert.deepEqual(await a.store.get('state'), saved);
  assert.equal(shared.writes, writes);
});

for (const at of ['恢复目录创建后', '第一条书签写入后']) test(`独立导入在${at}中断后续跑原任务，完成前不发布`, async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  await a.api.create({ parentId: '1', title: '甲', url: 'https://fixture.example/a' });
  await a.api.create({ parentId: '1', title: '乙', url: 'https://fixture.example/b' });
  const backup = await a.engine.exportBackup();
  await start(a); await start(b); await settle(a, b);
  await b.engine.setEnabled(false);
  const preview = await b.engine.previewBackupRestore({ backup, mode: 'folder' });
  const create = b.api.create.bind(b.api);
  const writes = shared.writes;
  let stopped = false;
  b.api.create = async options => {
    const created = await create(options);
    const matches = at === '恢复目录创建后' ? options.title.startsWith('BookMarkSync · ') : options.title === '甲';
    if (!stopped && matches) {
      stopped = true;
      throw new Error('模拟原生创建完成后中断');
    }
    return created;
  };
  await assert.rejects(b.engine.restoreBackup({ backup, mode: 'folder', consentKey: preview.key }), /模拟原生创建完成后中断/);
  b.api.create = create;
  assert.equal((await b.engine.summary()).folderImportPending, true);
  assert.equal(shared.writes, writes);
  await a.engine.run();
  assert.equal(a.api.find('2').children.length, 0);
  b.engine = new SyncEngine({ store: b.store, bookmarks: b.engine.bookmarks, exchange: () => shared, label: 'Edge' });
  const resumed = await b.engine.resumeFolderImport();
  assert.equal(resumed.config.enabled, false);
  assert.equal((await b.engine.summary()).folderImportPending, false);
  assert.equal(shared.writes, writes);
  const [folder] = b.api.find('2').children;
  assert.equal(b.api.find('2').children.length, 1);
  assert.deepEqual(folder.children[0].children.map(node => node.title), ['甲', '乙']);
  await b.engine.setEnabled(true);
  await settle(a, b);
  assert.equal(a.api.find('2').children.length, 1);
  assert.deepEqual(treeContents(a.api), treeContents(b.api));
});

test('已删除记录按完整父目录路径搜索，仍遵守类型筛选', async () => {
  const a = participant(new MemoryExchange());
  const parent = await a.api.create({ parentId: '1', title: '技术资料' });
  const child = await a.api.create({ parentId: parent.id, title: '内部目录' });
  const node = await a.api.create({ parentId: child.id, title: '文档', url: 'https://fixture.example/document' });
  await start(a);
  await a.api.remove(node.id);
  await a.engine.run();
  const found = await a.engine.summary({ query: '收藏栏 / 技术资料 / 内部目录', filter: 'bookmarks' });
  assert.deepEqual(found.deleted.map(item => item.title), ['文档']);
  assert.equal((await a.engine.summary({ query: '技术资料', filter: 'folders' })).deletedCount, 0);
});

test('同一逻辑收藏栏中的账号根缺席时，快照回滚保留对端账号书签和后来新增的子项', async () => {
  const dir = new VirtualDirectoryHandle(), a = diskParticipant(dir, 'Chrome'), b = diskParticipant(dir, 'Edge');
  a.api.tree[0].children.push({ id: '40', parentId: '0', title: '账号收藏栏', folderType: 'bookmarks-bar', syncing: true, children: [] });
  await a.api.create({ parentId: '1', title: '本地收藏', url: 'https://fixture.example/local' });
  const account = await a.api.create({ parentId: '40', title: '账号目录' });
  await a.api.create({ parentId: account.id, title: '账号书签', url: 'https://fixture.example/account' });
  await start(a); await start(b); await settle(a, b);
  const accountId = (await a.engine.load()).bindings[account.id];
  a.api.tree[0].children = a.api.tree[0].children.filter(root => root.id !== '40');
  const backup = await a.engine.exportBackup();
  assert.ok(backup.coverage.unavailableIds.includes(accountId));
  assert.ok(!backup.coverage.roots.includes('40'));
  assert.deepEqual(backup.coverage.incompleteRoles, ['root:toolbar']);

  const peerFolder = b.api.find('1').children.find(node => node.title === '账号目录');
  await b.api.create({ parentId: peerFolder.id, title: '快照之后的账号书签', url: 'https://fixture.example/account-next' });
  await b.api.create({ parentId: '1', title: '快照之后的远端收藏栏书签', url: 'https://fixture.example/peer-toolbar' });
  await b.engine.run();
  await a.api.create({ parentId: '2', title: '快照之后的本地书签', url: 'https://fixture.example/local-next' });
  const preview = await a.engine.previewBackupRestore({ backup });
  assert.equal(preview.plan.removes, 1);
  assert.equal(preview.workspacePlan.removes, 0);
  await a.engine.restoreBackup({ backup, consentKey: preview.key });
  await b.engine.run();
  assert.deepEqual(b.api.find(peerFolder.id).children.map(node => node.title), ['账号书签', '快照之后的账号书签']);
  assert.ok(b.api.find('1').children.some(node => node.title === '快照之后的远端收藏栏书签'));
  const stored = await a.engine.listBackups();
  const exchange = new DirectoryExchange(dir);
  const onDisk = await Promise.all(stored.map(item => exchange.readBackup(item.name)));
  assert.ok(onDisk.some(item => item.coverage?.unavailableIds.includes(accountId)));
  const legacy = { ...backup };
  delete legacy.coverage;
  delete legacy.recordIds;
  await assert.rejects(b.engine.previewBackupRestore({ backup: legacy }), /无法可靠识别/);
  assert.equal((await b.engine.previewBackupRestore({ backup: legacy, mode: 'folder' })).plan.removes, 0);
});

test('整树回滚保留另一端仍在使用的书签身份，批量改名只作为更新同步', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  for (let n = 0; n < 20; n++) {
    await a.api.create({ parentId: '1', title: `原名 ${n}`, url: `https://fixture.example/rename/${n}` });
  }
  await start(a); await start(b); await settle(a, b);
  const backup = await a.engine.exportBackup();
  const nativeIds = b.api.find('1').children.map(item => item.id);
  for (const entry of a.api.find('1').children) await a.api.update(entry.id, { title: entry.title.replace('原名', '新名') });
  await settle(a, b);
  const preview = await b.engine.previewBackupRestore({ backup });
  assert.deepEqual(preview.plan, { creates: 0, updates: 20, moves: 0, removes: 0, reorders: 0, total: 20 });
  assert.equal(preview.workspacePlan.removes, 0);
  await b.engine.restoreBackup({ backup, consentKey: preview.key });
  assert.equal((await a.engine.run()).status.phase, 'ready');
  assert.deepEqual(b.api.find('1').children.map(item => item.id), nativeIds);
  assert.deepEqual(treeContents(a.api), treeContents(b.api));
  const malformed = structuredClone(backup);
  malformed.recordIds[0][1] = malformed.recordIds[1][1];
  await assert.rejects(b.engine.previewBackupRestore({ backup: malformed }), /书签标识映射无效/);
});

test('账号根暂时缺席时，曾被快照覆盖的书签改名回滚仍复用原身份', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  a.api.tree[0].children.push({ id: '40', parentId: '0', title: '账号根', folderType: 'bookmarks-bar', children: [] });
  const url = 'https://fixture.example/unavailable-rename';
  await a.api.create({ parentId: '40', title: '历史标题', url });
  await start(a); await start(b);
  const backup = await a.engine.exportBackup();
  const [peerNode] = b.api.find('1').children;
  a.api.tree[0].children = a.api.tree[0].children.filter(item => item.id !== '40');
  await b.api.update(peerNode.id, { title: '新标题' });
  await b.engine.run();
  const preview = await a.engine.previewBackupRestore({ backup });
  assert.equal(preview.workspacePlan.creates, 0);
  assert.equal(preview.workspacePlan.updates, 1);
  await a.engine.restoreBackup({ backup, consentKey: preview.key });
  await b.engine.run();
  assert.deepEqual(b.api.find('1').children.map(item => [item.id, item.title]), [[peerNode.id, '历史标题']]);
});

test('等价网址的旧格式快照重复回滚保持原生 ID 和零变更', async () => {
  const a = participant(new MemoryExchange());
  await start(a);
  const backup = await a.engine.exportBackup();
  backup.tree[0].children[0].children.push({ title: '站点', url: 'https://fixture.example' });
  const first = await a.engine.previewBackupRestore({ backup });
  await a.engine.restoreBackup({ backup, consentKey: first.key });
  const [original] = a.api.find('1').children;
  assert.equal(original.url, 'https://fixture.example/');
  const second = await a.engine.previewBackupRestore({ backup });
  assert.equal(second.plan.total, 0);
  assert.equal(second.workspacePlan.total, 0);
  await a.engine.restoreBackup({ backup, consentKey: second.key });
  assert.equal(a.api.find('1').children[0].id, original.id);
});

test('暂停期间导出未同步书签时保存身份，另一端按原 ID 回滚改名', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  await start(a); await start(b);
  await a.engine.setEnabled(false);
  const created = [];
  for (let n = 0; n < 20; n++) {
    created.push(await a.api.create({ parentId: '1', title: `原名 ${n}`, url: `https://fixture.example/paused-export/${n}` }));
  }
  const before = await a.engine.load();
  assert.ok(created.every(item => !Object.hasOwn(before.bindings, item.id)));
  const writes = shared.writes;
  const mutations = a.api.mutations;
  shared.denied = true;
  const backup = await a.engine.exportBackup();
  const exported = new Map(backup.recordIds);
  const after = await a.engine.load();
  assert.equal(exported.size, 20);
  assert.ok(created.every(item => exported.get(item.id) === after.bindings[item.id]));
  assert.equal(after.config.enabled, false);
  assert.equal(shared.writes, writes);
  assert.equal(a.api.mutations, mutations);

  shared.denied = false;
  await a.engine.setEnabled(true);
  await settle(a, b);
  const peerIds = b.api.find('1').children.map(item => item.id);
  for (const item of created) await a.api.update(item.id, { title: item.title.replace('原名', '新名') });
  await settle(a, b);
  const preview = await b.engine.previewBackupRestore({ backup });
  assert.deepEqual(preview.plan, { creates: 0, updates: 20, moves: 0, removes: 0, reorders: 0, total: 20 });
  await b.engine.restoreBackup({ backup, consentKey: preview.key });
  assert.equal((await a.engine.run()).status.phase, 'ready');
  assert.deepEqual(b.api.find('1').children.map(item => item.id), peerIds);
  assert.deepEqual(treeContents(a.api), treeContents(b.api));
});

test('暂停状态下单条恢复可在中断后局部续做，不拉取或发布无关变更', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const edited = await a.api.create({ parentId: '1', title: '共同标题', url: 'https://fixture.example/restore-one' });
  const removed = await a.api.create({ parentId: '1', title: '对端删除', url: 'https://fixture.example/restore-unrelated' });
  await start(a); await start(b);
  await a.api.update(edited.id, { title: 'Chrome 改名' });
  const bEdited = b.api.find('1').children.find(node => node.url === edited.url);
  await b.api.update(bEdited.id, { title: 'Edge 改名' });
  await settle(a, b);
  const [conflict] = (await b.engine.summary()).conflicts;
  await b.engine.setEnabled(false);
  await a.api.remove(removed.id);
  await a.engine.run();
  const writes = shared.writes;
  shared.denied = true;
  b.api.failAfter = b.api.mutations + 1;
  const attempt = await b.engine.restore(conflict.id, conflict.key);
  assert.equal(attempt.status.phase, 'error');
  assert.ok((await b.engine.load()).pendingApply.restoreIds.includes(conflict.id));
  b.engine = new SyncEngine({ store: b.store, bookmarks: b.engine.bookmarks, exchange: () => shared, label: 'Edge' });
  const resumed = await b.engine.run();
  assert.equal(resumed.status.phase, 'paused');
  assert.equal(b.api.find(bEdited.id).title, conflict.loser.value);
  assert.ok(b.api.find('1').children.some(node => node.url === removed.url));
  assert.equal(shared.writes, writes);
  shared.denied = false;
  await b.engine.setEnabled(true);
  await settle(a, b);
  assert.ok(!b.api.find('1').children.some(node => node.url === removed.url));
  assert.equal(a.api.find(edited.id).title, conflict.loser.value);
});

test('第二次暂停恢复保留前一项检查点，重启后完成已同意的两项本地恢复', async () => {
  const shared = new MemoryExchange(), a = participant(shared);
  const first = await a.api.create({ parentId: '1', title: '甲', url: 'https://fixture.example/paused-restore/a' });
  const second = await a.api.create({ parentId: '1', title: '乙', url: 'https://fixture.example/paused-restore/b' });
  await start(a);
  await a.api.remove(first.id); await a.api.remove(second.id);
  await a.engine.run();
  const deleted = (await a.engine.summary()).deleted;
  const firstId = deleted.find(item => item.title === first.title).id;
  const secondId = deleted.find(item => item.title === second.title).id;
  await a.engine.setEnabled(false);
  const writes = shared.writes;
  shared.denied = true;
  const create = a.api.create.bind(a.api);
  a.api.create = options => {
    if (options.title === first.title) throw new Error('模拟在写入前中断');
    return create(options);
  };
  assert.equal((await a.engine.restore(firstId)).status.phase, 'error');
  assert.equal((await a.engine.restore(secondId)).status.phase, 'error');
  assert.deepEqual((await a.engine.load()).pendingApply.restoreIds, [firstId, secondId]);
  assert.equal(a.api.find('1').children.length, 0);

  a.api.create = create;
  a.engine = new SyncEngine({ store: a.store, bookmarks: a.engine.bookmarks, exchange: () => shared, label: 'Chrome' });
  assert.equal((await a.engine.run()).status.phase, 'paused');
  assert.equal((await a.engine.load()).pendingApply, null);
  assert.deepEqual(a.api.find('1').children.map(node => node.title).sort(), ['乙', '甲'].sort());
  assert.equal(shared.writes, writes);
});

test('暂停恢复在原生创建成功但应答中断后重启，复用已创建书签且只同步一份', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const url = 'https://fixture.example/paused-restore/reconcile';
  const old = await a.api.create({ parentId: '1', title: '待恢复书签', url });
  await start(a); await start(b);
  await a.api.remove(old.id);
  await settle(a, b);
  const [deleted] = (await a.engine.summary()).deleted;
  await a.engine.setEnabled(false);
  const writes = shared.writes;
  shared.denied = true;
  const create = a.api.create.bind(a.api);
  a.api.create = async options => {
    await create(options);
    throw new Error('模拟原生创建成功后中断应答');
  };
  assert.equal((await a.engine.restore(deleted.id)).status.phase, 'error');
  const [committed] = a.api.find('1').children;
  assert.equal(committed.url, url);
  const pending = await a.engine.load();
  assert.deepEqual(pending.pendingApply.restoreIds, [deleted.id]);
  assert.equal(pending.bindings[committed.id], undefined);
  a.api.create = create;
  a.engine = new SyncEngine({ store: a.store, bookmarks: a.engine.bookmarks, exchange: () => shared, label: 'Chrome' });
  assert.equal((await a.engine.run()).status.phase, 'paused');
  assert.deepEqual(a.api.find('1').children.map(node => node.id), [committed.id]);
  assert.equal((await a.engine.load()).bindings[committed.id], deleted.id);
  assert.equal(shared.writes, writes);
  shared.denied = false;
  await a.engine.setEnabled(true);
  await settle(a, b);
  assert.deepEqual(b.api.find('1').children.map(node => node.url), [url]);
});

for (const paused of [false, true]) test(`${paused ? '暂停恢复' : '普通同步'}重启后认领未收到应答的虚拟根`, async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  a.api.tree[0].children = a.api.tree[0].children.filter(root => root.id !== '3');
  const regular = await a.api.create({ parentId: '2', title: '移动设备书签' });
  const url = 'https://fixture.example/virtual-root-replay';
  await start(a); await start(b);
  await b.api.create({ parentId: '3', title: '移动书签', url });
  await b.engine.run();

  let deletion;
  if (paused) {
    await settle(a, b);
    const [root] = (await a.engine.exportBackup()).virtualRoots;
    await a.api.removeTree(root.id);
    await settle(a, b);
    deletion = (await a.engine.summary()).deleted.find(item => item.url === url);
    assert.ok(deletion);
    await a.engine.setEnabled(false);
    shared.denied = true;
  }
  const writes = shared.writes;
  const create = a.api.create.bind(a.api);
  a.api.create = async options => {
    const node = await create(options);
    if (options.title.endsWith(' · root:mobile')) throw new Error('模拟虚拟根已创建但应答中断');
    return node;
  };
  const failed = await (paused ? a.engine.restore(deletion.id) : a.engine.run());
  assert.equal(failed.status.phase, 'error');
  const interrupted = await a.engine.load();
  const staged = a.api.find('2').children.find(node => node.title === `BookMarkSync · ${interrupted.pendingApply.id} · root:mobile`);
  assert.ok(staged);
  assert.equal(interrupted.bindings[staged.id], undefined);

  a.api.create = create;
  a.engine = new SyncEngine({ store: a.store, bookmarks: a.engine.bookmarks, exchange: () => shared, label: 'Chrome' });
  assert.equal((await a.engine.run()).status.phase, paused ? 'paused' : 'ready');
  const finished = await a.engine.load();
  assert.equal(finished.pendingApply, null);
  assert.equal(finished.bindings[staged.id], 'root:mobile');
  assert.equal(a.api.find(staged.id).title, '移动设备书签');
  assert.deepEqual(a.api.find(staged.id).children.map(node => node.url), [url]);
  assert.deepEqual(a.api.find('2').children.map(node => node.id), [regular.id, staged.id]);
  assert.ok(!Object.values(finished.records).some(record => record.title?.value.startsWith('BookMarkSync · ')));
  if (paused) {
    assert.equal(shared.writes, writes);
    shared.denied = false;
    await a.engine.setEnabled(true);
  }
  await settle(a, b);
  assert.deepEqual(b.api.find('2').children.map(node => node.title), [regular.title]);
  assert.deepEqual(b.api.find('3').children.map(node => node.url), [url]);
});

for (const bound of [false, true]) test(`切换工作区保留${bound ? '已绑定' : '未收到创建应答'}的暂存根角色和其中的书签`, async () => {
  const original = new VirtualDirectoryHandle('原工作区'), next = new VirtualDirectoryHandle('目标工作区');
  const a = diskParticipant(original), oldPeer = diskParticipant(original, '旧 Edge'), newPeer = diskParticipant(next, '新 Edge');
  a.api.tree[0].children = a.api.tree[0].children.filter(root => root.id !== '3');
  await start(a); await start(oldPeer); await start(newPeer);
  const oldUrl = 'https://fixture.example/old-workspace-mobile';
  await oldPeer.api.create({ parentId: '3', title: '原工作区的移动书签', url: oldUrl });
  await oldPeer.engine.run();

  const create = a.api.create.bind(a.api), update = a.api.update.bind(a.api);
  if (bound) {
    a.api.update = async (id, fields) => {
      if (a.api.find(id).title.endsWith(' · root:mobile')) throw new Error('模拟绑定后改名中断');
      return update(id, fields);
    };
  } else {
    a.api.create = async options => {
      const node = await create(options);
      if (options.title.endsWith(' · root:mobile')) throw new Error('模拟创建后应答中断');
      return node;
    };
  }
  assert.equal((await a.engine.run()).status.phase, 'error');
  a.api.create = create;
  a.api.update = update;
  const interrupted = await a.engine.load();
  const stageTitle = `BookMarkSync · ${interrupted.pendingApply.id} · root:mobile`;
  const staged = a.api.find('2').children.find(node => node.title === stageTitle);
  assert.ok(staged);
  assert.equal(interrupted.bindings[staged.id], bound ? 'root:mobile' : undefined);
  const local = await a.api.create({ parentId: staged.id, title: '本地移入的书签', url: 'https://fixture.example/staged-child' });
  const ordinary = await a.api.create({ parentId: '2', title: `BookMarkSync · ${crypto.randomUUID()} · root:mobile` });

  const directoryKey = `selection:${crypto.randomUUID()}`;
  await a.store.set(directoryKey, next);
  const expectedWorkspaceId = (await newPeer.engine.load()).config.workspace.id;
  const settings = { directoryKey, connection: 'join', expectedWorkspaceId };
  const mutations = a.api.mutations;
  const proposal = await a.engine.configure(settings);
  assert.deepEqual(proposal.switchPreview.outboundTitles.sort(), [ordinary.title, local.title].sort());
  assert.equal(a.api.mutations, mutations);
  assert.equal((await a.engine.load()).pendingApply.id, interrupted.pendingApply.id);

  const switched = await a.engine.configure({ ...settings, switchConsent: proposal.switchPreview.key });
  assert.equal(switched.status.phase, 'preview');
  assert.equal(a.api.mutations, mutations);
  const committed = await a.engine.load();
  assert.equal(committed.config.workspace.id, expectedWorkspaceId);
  assert.equal(committed.pendingApply, null);
  assert.equal(committed.bindings[staged.id], 'root:mobile');

  assert.equal((await a.engine.setEnabled(true)).status.phase, 'ready');
  await settle(a, newPeer);
  assert.equal(a.api.find(staged.id).title, '移动设备书签');
  assert.deepEqual(a.api.find(staged.id).children.map(node => node.id), [local.id]);
  assert.deepEqual(newPeer.api.find('2').children.map(node => node.title), [ordinary.title]);
  assert.deepEqual(newPeer.api.find('3').children.map(node => node.url), [local.url]);
});

test('同步及回滚的自动快照排除超限托管子树，保留可写树、旧根角色和虚拟映射', async () => {
  const dir = new VirtualDirectoryHandle(), a = diskParticipant(dir, 'Chrome'), b = diskParticipant(dir, 'Edge');
  const localUrl = 'https://fixture.example/managed/local';
  const remoteUrl = 'https://fixture.example/managed/remote';
  a.api.tree[0].children = a.api.tree[0].children.filter(root => root.id !== '3');
  await a.api.create({ parentId: '1', title: '本端普通书签', url: localUrl });
  await b.api.create({ parentId: '3', title: '移动书签', url: 'https://fixture.example/managed/mobile' });
  await start(a); await start(b); await settle(a, b);
  const [mapping] = (await a.engine.exportBackup()).virtualRoots;
  const long = 'x'.repeat(190000);
  const managedRoot = { id: '50', parentId: '0', title: '托管收藏夹', folderType: 'managed', children: Array.from({ length: 111 }, (_, i) =>
    ({ id: `managed-${i}`, title: `托管 ${i}`, url: `https://fixture.example/managed/${i}/${long}` })) };
  const legacyRoot = { id: 'legacy-other', parentId: '0', title: '额外的旧版根', children: [] };
  const managedChild = { id: 'nested-managed', title: '只读子目录', unmodifiable: 'managed', children: [
    { id: 'nested-item', title: '只读条目', url: 'https://fixture.example/managed/nested' },
  ] };
  a.api.tree[0].children.unshift(managedRoot, legacyRoot);
  a.api.find('1').children.push(managedChild);
  const raw = await a.api.getTree();
  assert.ok(new TextEncoder().encode(JSON.stringify(raw)).byteLength > MAX_FILE_BYTES);

  await b.api.create({ parentId: '1', title: '远端普通书签', url: remoteUrl });
  await b.engine.run();
  assert.equal((await a.engine.run()).status.phase, 'ready');
  assert.ok(a.api.find('1').children.some(node => node.url === remoteUrl));
  const { actor } = await a.engine.load();
  const [currentBackup] = (await a.engine.listBackups()).filter(item => item.actor === actor);
  const exchange = new DirectoryExchange(dir);
  const payload = await exchange.readBackup(currentBackup.name);
  assert.ok(!payload.tree[0].children.some(root => root.id === managedRoot.id));
  assert.deepEqual(payload.tree[0].children.find(root => root.id === '1').children.map(node => node.url), [localUrl]);
  assert.equal(payload.tree[0].children.find(root => root.id === legacyRoot.id).folderType, 'other');
  assert.deepEqual(payload.virtualRoots, [mapping]);
  assert.ok(payload.coverage.roots.includes(legacyRoot.id));
  assert.ok(payload.recordIds.length >= 2);

  const review = await a.engine.previewBackupRestore({ name: currentBackup.name });
  assert.equal(review.plan.removes, 1);
  const restored = await a.engine.restoreBackup({ name: currentBackup.name, consentKey: review.key });
  assert.equal(restored.status.phase, 'ready');
  assert.ok(!a.api.find('1').children.some(node => node.url === remoteUrl));
  assert.equal(a.api.find(managedRoot.id).children.length, 111);
  assert.ok(a.api.find(managedChild.id).children.length);
});

test('旧快照被占用时继续应用新书签，释放文件后恢复保留数量', async () => {
  const dir = new VirtualDirectoryHandle(), a = diskParticipant(dir, 'Chrome'), b = diskParticipant(dir, 'Edge');
  await start(a); await start(b);
  const { actor } = await a.engine.load();
  const backups = await dir.getDirectoryHandle('backups', { create: true });
  const exchange = new DirectoryExchange(backups);
  const backup = await a.engine.exportBackup();
  for (let i = 0; i < 10; i++) await exchange.write(`backup-${actor}-${1000000000000 + i}.json`, backup);
  const locked = `backup-${actor}-1000000000000.json`;
  const remove = backups.removeEntry.bind(backups);
  backups.removeEntry = name => {
    if (name === locked) throw new DOMException('模拟旧备份被占用', 'NoModificationAllowedError');
    return remove(name);
  };
  for (let i = 0; i < 2; i++) {
    await b.api.create({ parentId: '1', title: `远端 ${i}`, url: `https://fixture.example/locked-backup/${i}` });
    await b.engine.run();
    assert.equal((await a.engine.run()).status.phase, 'ready');
    assert.equal(a.api.find('1').children.length, i + 1);
    assert.equal(backups.children.size, 11);
  }
  backups.removeEntry = remove;
  await b.api.create({ parentId: '1', title: '解锁后新增', url: 'https://fixture.example/locked-backup/recovered' });
  await b.engine.run();
  assert.equal((await a.engine.run()).status.phase, 'ready');
  assert.equal(backups.children.size, 10);
});

test('同一设备标识的并发快照各自可恢复，兼容旧文件名', async () => {
  const dir = new VirtualDirectoryHandle(), chrome = new DirectoryExchange(dir), edge = new DirectoryExchange(dir);
  const actor = 'cloned-actor-12345678';
  const tree = title => [{ id: '0', children: [{ id: '1', folderType: 'bookmarks-bar',
    children: [{ id: '2', title, url: `https://fixture.example/${title}` }] }] }];
  const legacy = `backup-${actor}-1000000000000.json`;
  const backups = await dir.getDirectoryHandle('backups', { create: true });
  await new DirectoryExchange(backups).write(legacy, { schema: 1, tree: tree('Legacy') });
  await Promise.all([chrome.backup(actor, tree('Chrome')), edge.backup(actor, tree('Edge'))]);
  const items = await chrome.listBackups();
  assert.equal(items.length, 3);
  assert.equal(items.at(-1).name, legacy);
  const titles = [];
  for (const item of items) {
    assert.equal(item.actor, actor);
    assert.equal(item.corrupted, undefined);
    const restored = await chrome.readBackup(item.name);
    assert.equal(restored.sourceActor, actor);
    if (item.name !== legacy) {
      assert.ok(item.name.startsWith(`backup-${actor}-${restored.createdAt}.`));
    }
    titles.push(restored.tree[0].children[0].children[0].title);
  }
  assert.deepEqual(titles.sort(), ['Chrome', 'Edge', 'Legacy']);
});

for (const denied of [false, true]) test(`新快照写入后，旧快照读取${denied ? '无授权仍暂停应用' : '超时仍继续同步'}`, async () => {
  const dir = new VirtualDirectoryHandle(), a = diskParticipant(dir), b = diskParticipant(dir, 'Edge');
  await start(a); await start(b);
  const { actor } = await a.engine.load();
  const backups = await dir.getDirectoryHandle('backups', { create: true });
  const files = new DirectoryExchange(backups);
  const { tree } = await a.engine.exportBackup();
  for (let i = 0; i < 10; i++) await files.write(`backup-${actor}-${1000000000000 + i}.json`, { schema: 1, tree });
  const oldNames = new Set(backups.children.keys());
  const blocked = await backups.getFileHandle(`backup-${actor}-1000000000009.json`);
  const read = blocked.getFile.bind(blocked);
  let attempts = 0;
  blocked.getFile = async () => ({ ...await read(), async text() {
    attempts++;
    if (denied) throw new DOMException('模拟读取权限撤销', 'NotAllowedError');
    throw Object.assign(new Error('模拟读取旧快照超时'), { code: 'directory-timeout' });
  } });
  const url = 'https://fixture.example/old-snapshot-read';
  await b.api.create({ parentId: '1', title: '对端书签', url });
  await b.engine.run();
  const view = await a.engine.run();
  assert.equal(view.status.phase, denied ? 'permission' : 'ready');
  assert.deepEqual(a.api.find('1').children.map(node => node.url), denied ? [] : [url]);
  assert.equal(attempts, 1);
  assert.equal(backups.children.size, 11);
  const [name] = [...backups.children.keys()].filter(name => !oldNames.has(name));
  const snapshot = await new DirectoryExchange(dir).readBackup(name);
  assert.equal(snapshot.bookmarks, 0);

  blocked.getFile = read;
  const next = 'https://fixture.example/rotation-resumed';
  await b.api.create({ parentId: '1', title: '读取恢复后的书签', url: next });
  await b.engine.run();
  assert.equal((await a.engine.run()).status.phase, 'ready');
  assert.deepEqual(a.api.find('1').children.map(node => node.url).sort(), [url, next].sort());
  assert.equal(backups.children.size, 10);
});

test('空文件和损坏快照不挤占健康备份配额或隐藏可用的快照列表', async () => {
  const dir = new VirtualDirectoryHandle();
  const exchange = new DirectoryExchange(dir);
  const backups = await dir.getDirectoryHandle('backups', { create: true });
  const files = new DirectoryExchange(backups);
  const actor = 'backup-fixture';
  const tree = [{ id: '0', children: [{ children: [], folderType: 'bookmarks-bar' }] }];
  const oldPrefix = 1000000000000;
  for (let n = 0; n < 10; n++) {
    await files.write(`backup-${actor}-${oldPrefix + n}.json`, { schema: 1, tree });
  }
  const invalidStart = 1100000000000;
  for (let n = 0; n < 55; n++) {
    await backups.getFileHandle(`backup-${actor}-${invalidStart + n}.json`, { create: true });
  }
  const badName = `backup-${actor}-${invalidStart + 55}.json`;
  await files.write(badName, { schema: 1, tree: [{ children: [null] }] });
  const before = await exchange.listBackups();
  assert.equal(before.length, 50);
  assert.equal(before.filter(item => !item.corrupted).length, 10);

  await exchange.backup(actor, tree);
  assert.equal(backups.children.has(`backup-${actor}-${oldPrefix}.json`), false);
  for (let n = 1; n < 10; n++) assert.ok(backups.children.has(`backup-${actor}-${oldPrefix + n}.json`));
  const after = await exchange.listBackups();
  assert.equal(after.filter(item => !item.corrupted).length, 10);
  assert.ok(after.some(item => item.corrupted && item.name === badName));
  assert.ok(after.some(item => item.corrupted && item.name === `backup-${actor}-${invalidStart + 54}.json`));
});

test('轮换以内容确认缓存校验，元数据相同的损坏快照也不淘汰有效备份', async () => {
  const dir = new VirtualDirectoryHandle(), a = diskParticipant(dir, 'Chrome'), b = diskParticipant(dir, 'Edge');
  await start(a); await start(b);
  const { actor } = await a.engine.load();
  const backups = await dir.getDirectoryHandle('backups', { create: true });
  const files = new DirectoryExchange(backups);
  const tree = (await a.engine.exportBackup()).tree;
  for (let n = 0; n < 10; n++) await files.write(`backup-${actor}-${1000000000000 + n}.json`, { schema: 1, tree });
  const fullReads = [];
  const entries = backups.entries.bind(backups);
  backups.entries = () => {
    const iterator = entries();
    return { async next() {
      const entry = await iterator.next();
      if (entry.done) return entry;
      const [name, handle] = entry.value;
      const counted = { kind: handle.kind, async getFile() {
        const file = await handle.getFile();
        return { ...file, async text() {
          fullReads.push(name);
          return file.text();
        } };
      } };
      return { done: false, value: [name, counted] };
    } };
  };
  async function pull(n) {
    await b.api.create({ parentId: '1', title: `远端新项 ${n}`, url: `https://fixture.example/backup-cache/${n}` });
    await b.engine.run();
    assert.equal((await a.engine.run()).status.phase, 'ready');
  }
  await pull(1);
  assert.equal(fullReads.length, 10);
  fullReads.length = 0;
  await pull(2);
  assert.equal(fullReads.length, 10);

  const changedName = `backup-${actor}-1000000000009.json`;
  const changed = await backups.getFileHandle(changedName);
  const before = await changed.getFile();
  changed.content = changed.content.replace('"schema":1', '"schema":2');
  const after = await changed.getFile();
  assert.equal(after.size, before.size);
  assert.equal(after.lastModified, before.lastModified);
  fullReads.length = 0;
  await pull(3);
  assert.equal(fullReads.length, 11);
  assert.ok(fullReads.includes(changedName));
  const snapshots = await a.engine.listBackups();
  assert.equal(snapshots.filter(item => item.actor === actor && !item.corrupted).length, 10);
  assert.ok(snapshots.some(item => item.name === changedName && item.corrupted));
});

test('非法网址在两种恢复模式进入预览和检查点之前被拒绝', async () => {
  const shared = new MemoryExchange(), a = participant(shared);
  await a.api.create({ parentId: '1', title: '当前书签', url: 'https://fixture.example/current' });
  await start(a);
  const good = await a.engine.exportBackup();
  const before = treeContents(a.api), saved = await a.store.get('state'), writes = shared.writes;
  for (const url of ['', 'example.com']) {
    const backup = structuredClone(good);
    backup.tree[0].children[0].children.push({ title: '无效网址', url });
    for (const mode of ['folder', 'replace']) {
      await assert.rejects(a.engine.previewBackupRestore({ backup, mode }), /无法解析的书签网址/);
      await assert.rejects(a.engine.restoreBackup({ backup, mode, consentKey: 'previous' }), /无法解析的书签网址/);
    }
  }
  assert.deepEqual(treeContents(a.api), before);
  assert.deepEqual(await a.store.get('state'), saved);
  assert.equal(shared.writes, writes);
});

test('两种恢复拒绝不完整或自相矛盾的备份目录结构', async () => {
  const shared = new MemoryExchange(), a = participant(shared);
  await start(a);
  const good = await a.engine.exportBackup();
  const saved = await a.store.get('state');
  const before = treeContents(a.api);
  for (const malformed of [
    { title: '文件夹缺少子节点' },
    { title: '书签携带子节点', url: 'https://fixture.example/invalid-tree', children: [] },
  ]) {
    const backup = structuredClone(good);
    backup.tree[0].children[0].children.push(malformed);
    for (const mode of ['folder', 'replace']) {
      await assert.rejects(a.engine.previewBackupRestore({ backup, mode }), /子节点/);
      await assert.rejects(a.engine.restoreBackup({ backup, mode }), /子节点/);
    }
  }
  assert.equal((await a.engine.previewBackupRestore({ backup: good })).plan.total, 0);
  assert.equal((await a.engine.previewBackupRestore({ backup: good, mode: 'folder' })).bookmarks, 0);
  assert.deepEqual(await a.store.get('state'), saved);
  assert.deepEqual(treeContents(a.api), before);
  assert.equal(await a.store.get('folderImport'), undefined);
});

test('空账号根消失后跨同步和重启保留覆盖证据，回滚不删除远端新书签', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const account = { id: '40', parentId: '0', title: '空账号收藏栏', folderType: 'bookmarks-bar', syncing: true, children: [] };
  a.api.tree[0].children.push(account);
  await start(a); await start(b);
  a.api.tree[0].children = a.api.tree[0].children.filter(root => root.id !== account.id);
  await a.engine.run();
  a.engine = new SyncEngine({ store: a.store, bookmarks: a.engine.bookmarks, exchange: () => shared, label: 'Chrome' });
  const backup = await a.engine.exportBackup();
  assert.deepEqual(backup.coverage.unavailableIds, []);
  assert.deepEqual(backup.coverage.incompleteRoles, ['root:toolbar']);
  const other = participant(new MemoryExchange());
  await start(other);
  await assert.rejects(other.engine.previewBackupRestore({ backup }), /无法可靠识别/);
  const url = 'https://fixture.example/peer-after-empty-account';
  await b.api.create({ parentId: '1', title: '远端新书签', url });
  await b.engine.run();
  const preview = await a.engine.previewBackupRestore({ backup });
  assert.equal(preview.workspacePlan.removes, 0);
  assert.equal(preview.plan.creates, 1);
  await a.engine.restoreBackup({ backup, consentKey: preview.key });
  await settle(a, b);
  assert.ok(a.api.find('1').children.some(node => node.url === url));
  assert.ok(b.api.find('1').children.some(node => node.url === url));
  a.api.tree[0].children.push(account);
  assert.deepEqual((await a.engine.exportBackup()).coverage.incompleteRoles, []);
});

test('导入期间先前创建的书签被移除时，任务保留待处理且不发布半成品', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  await start(a); await start(b);
  const backup = await a.engine.exportBackup();
  backup.tree[0].children[0].children.push(
    { title: '先写入', url: 'https://fixture.example/late-remove/first' },
    { title: '后写入', url: 'https://fixture.example/late-remove/second' },
  );
  const before = (await b.engine.load()).records;
  const create = b.api.create.bind(b.api);
  b.api.create = async options => {
    const created = await create(options);
    if (created.title === '后写入') {
      const first = b.api.find(created.parentId).children.find(node => node.title === '先写入');
      await b.api.remove(first.id);
    }
    return created;
  };
  const preview = await b.engine.previewBackupRestore({ backup, mode: 'folder' });
  const writes = shared.writes;
  await assert.rejects(b.engine.restoreBackup({ backup, mode: 'folder', consentKey: preview.key }), /恢复目录已变化/);
  const task = await b.store.get('folderImport');
  assert.ok(task.containerId);
  assert.equal((await b.engine.summary()).folderImportPending, true);
  assert.deepEqual((await b.engine.load()).records, before);
  await a.engine.run();
  assert.equal(a.api.find('2').children.length, 0);
  assert.equal(shared.writes, writes);
  await b.engine.discardFolderImport(task.id);
  assert.equal((await b.engine.summary()).folderImportPending, false);
});

test('暂停时忽略冲突只保存本地确认，下一次同步才应用对端删除', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const edited = await a.api.create({ parentId: '1', title: '共同标题', url: 'https://fixture.example/title-conflict' });
  const removed = await a.api.create({ parentId: '1', title: '普通删除', url: 'https://fixture.example/unrelated-deletion' });
  await start(a); await start(b);
  await a.api.update(edited.id, { title: 'Chrome 改名' });
  const bEdited = b.api.find('1').children.find(node => node.url === edited.url);
  await b.api.update(bEdited.id, { title: 'Edge 改名' });
  await a.engine.run(); await b.engine.run(); await settle(a, b);
  const [conflict] = (await b.engine.summary()).conflicts;
  await b.engine.setEnabled(false);
  await a.api.remove(removed.id);
  await a.engine.run();
  const writes = shared.writes;
  const dismissed = await b.engine.dismissConflict(conflict.key);
  assert.equal(dismissed.status.phase, 'paused');
  assert.deepEqual(dismissed.conflicts, []);
  assert.ok(b.api.find('1').children.some(node => node.url === removed.url));
  assert.equal(shared.writes, writes);
  await b.engine.setEnabled(true);
  await a.engine.run();
  assert.ok(!b.api.find('1').children.some(node => node.url === removed.url));
  assert.deepEqual((await a.engine.summary()).conflicts, []);
});

for (const paused of [false, true]) test(`${paused ? '暂停' : '启用'}时采用冲突中的删除版本，原生应用成功后才解决冲突`, async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const seed = freshState('original-writer'), id = 'selected-record', childId = 'contained-record';
  seed.config.workspace = shared.workspaceValue;
  const selectedUrl = 'https://fixture.example/selected', keepUrl = 'https://fixture.example/keep';
  const time = Date.now();
  changeFields(seed, id, { kind: paused ? 'folder' : 'bookmark', title: '删除冲突',
    url: paused ? null : selectedUrl, parent: 'root:toolbar', children: [], deleted: true }, time);
  if (paused) changeFields(seed, childId, { kind: 'bookmark', title: '应保留的子项',
    url: selectedUrl, parent: id, children: [], deleted: false }, time);
  changeFields(seed, 'unrelated-record', { kind: 'bookmark', title: '无关书签',
    url: keepUrl, parent: 'root:toolbar', children: [], deleted: false }, time);
  const deletion = structuredClone(seed), retention = structuredClone(seed);
  deletion.actor = 'deleting-writer';
  retention.actor = 'keeping-writer';
  changeFields(deletion, id, { deleted: false }, time + 1);
  changeFields(deletion, id, { deleted: true }, time + 1);
  changeFields(retention, id, { deleted: false }, time + 2);
  for (const state of [deletion, retention]) {
    await shared.write(`replica-${state.actor}.json`, makeDocument(state, { compact: true }));
  }
  await start(a); await start(b);
  const conflict = (await a.engine.summary()).conflicts.find(item => item.field === 'deleted');
  assert.equal(conflict?.loser.value, true);
  assert.equal(conflict?.winner.value, false);
  const native = a.api.find('1').children.find(node => node.title === '删除冲突');
  if (paused) {
    await a.engine.setEnabled(false);
    const unrelated = b.api.find('1').children.find(node => node.url === keepUrl);
    await b.api.remove(unrelated.id);
    await b.engine.run();
    const writes = shared.writes;
    shared.denied = true;
    const remove = a.api.remove.bind(a.api);
    a.api.remove = async id => {
      await remove(id);
      if (id === native.id) throw new Error('模拟删除提交后应答中断');
    };
    const interrupted = await a.engine.restore(conflict.id, conflict.key);
    assert.equal(interrupted.status.phase, 'error');
    assert.ok(interrupted.conflicts.some(item => item.key === conflict.key));
    assert.ok(!(await a.engine.load()).resolvedConflicts.includes(conflict.key));
    a.api.remove = remove;
    a.engine = new SyncEngine({ store: a.store, bookmarks: a.engine.bookmarks, exchange: () => shared, label: 'Chrome' });
    assert.equal((await a.engine.run()).status.phase, 'paused');
    assert.ok(a.api.find('1').children.some(node => node.url === keepUrl));
    assert.deepEqual(a.api.find('2').children.map(node => node.url), [selectedUrl]);
    assert.equal(shared.writes, writes);
    shared.denied = false;
    await a.engine.setEnabled(true);
  } else {
    assert.equal((await a.engine.restore(conflict.id, conflict.key)).status.phase, 'ready');
    assert.ok(a.api.find('1').children.some(node => node.url === keepUrl));
  }
  const saved = await a.engine.load();
  assert.equal(saved.records[id].deleted.value, true);
  assert.ok(saved.resolvedConflicts.includes(conflict.key));
  assert.equal(saved.pendingApply, null);
  assert.throws(() => a.api.find(native.id), /No bookmark/);
  await b.engine.run();
  assert.ok(!b.api.find('1').children.some(node => node.title === '删除冲突'));
  assert.ok(!(await b.engine.summary()).conflicts.some(item => item.key === conflict.key));
});

test('未连接时导入独立文件夹，首次接入用远端标识匹配本地已有书签', async () => {
  const shared = new MemoryExchange(), remote = participant(shared), local = participant(shared, 'Edge');
  const url = 'https://fixture.example/first-join';
  const original = await remote.api.create({ parentId: '1', title: '改名前', url });
  await start(remote);
  await remote.api.update(original.id, { title: '共同书签' });
  await remote.engine.run();

  const native = await local.api.create({ parentId: '1', title: '共同书签', url });
  const importedUrl = 'https://fixture.example/import-only';
  const backup = { schema: 1, tree: [{ children: [{ title: '来源收藏栏', folderType: 'bookmarks-bar',
    children: [{ title: '仅导入的书签', url: importedUrl }] }] }] };
  const preview = await local.engine.previewBackupRestore({ backup, mode: 'folder' });
  await local.engine.restoreBackup({ backup, mode: 'folder', consentKey: preview.key });
  assert.ok((await local.engine.load()).observed);
  const { actor } = await local.engine.load();

  await local.engine.configure();
  assert.equal((await local.engine.load()).observed, null);
  await local.engine.setEnabled(true);
  await remote.engine.run();
  const saved = await local.engine.load();
  assert.equal(saved.actor, actor);
  assert.deepEqual(local.api.find('1').children.map(node => node.id), [native.id]);
  assert.equal(saved.bindings[native.id], (await remote.engine.load()).bindings[original.id]);
  assert.deepEqual(treeContents(local.api), treeContents(remote.api));
  assert.ok(JSON.stringify(treeContents(remote.api)).includes(importedUrl));
});

test('保护快照判为不可恢复时，同步和整树回滚都在修改前停止', async () => {
  const dir = new VirtualDirectoryHandle(), a = diskParticipant(dir);
  await start(a);
  const shallow = await a.engine.exportBackup();
  let parentId = '1';
  for (let depth = 0; depth < 129; depth++) {
    parentId = (await a.api.create({ parentId, title: `深层目录 ${depth}` })).id;
  }
  await a.api.create({ parentId, title: '深层书签', url: 'https://fixture.example/deep-snapshot' });
  await a.engine.run();

  const peer = freshState('deep-fixture-peer');
  peer.config.workspace = (await a.engine.load()).config.workspace;
  changeFields(peer, 'incoming-record', { kind: 'bookmark', title: '远端书签', url: 'https://fixture.example/remote-shallow',
    parent: 'root:toolbar', children: [], deleted: false });
  await new DirectoryExchange(dir).write('replica-deep-fixture-peer.json', makeDocument(peer, { compact: true }));
  const before = treeContents(a.api), mutations = a.api.mutations;
  const synced = await a.engine.run();
  assert.equal(synced.status.phase, 'error');
  assert.match(synced.status.message, /层级过深/);
  assert.equal((await a.engine.load()).pendingApply, null);
  assert.equal(a.api.mutations, mutations);

  const preview = await a.engine.previewBackupRestore({ backup: shallow });
  assert.ok(preview.plan.removes > 0);
  await assert.rejects(a.engine.restoreBackup({ backup: shallow, consentKey: preview.key }), /层级过深/);
  assert.equal((await a.engine.load()).pendingApply, null);
  assert.equal(a.api.mutations, mutations);
  assert.deepEqual(treeContents(a.api), before);
  assert.deepEqual(await a.engine.listBackups(), []);
});

test('首次连接执行回滚会复用内容相同的远端记录 ID', async () => {
  const shared = new MemoryExchange(), a = participant(shared);
  const remote = freshState('fixture-remote'), id = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  remote.config = { ...remote.config, workspace: shared.workspaceValue, label: 'Chrome' };
  const url = 'https://fixture.example/shared';
  changeFields(remote, id, { kind: 'bookmark', title: '共同书签', url, parent: 'root:toolbar',
    children: [], deleted: false }, 1000);
  changeFields(remote, 'root:toolbar', { children: [id] }, 1000);
  await shared.write('replica-fixture-remote.json', makeDocument(remote, { compact: true }));
  await a.api.create({ parentId: '1', title: '共同书签', url });
  await a.engine.configure();
  assert.equal((await a.engine.load()).observed, null);
  const backup = await a.engine.exportBackup();
  const preview = await a.engine.previewBackupRestore({ backup });
  assert.equal(preview.plan.total, 0);
  assert.equal(preview.workspacePlan.total, 0);
  await a.engine.restoreBackup({ backup, consentKey: preview.key });
  const saved = await a.engine.load();
  assert.deepEqual(Object.keys(saved.records).filter(key => saved.records[key].url), [id]);
  assert.equal(saved.records[id].deleted.value, false);
});

for (const change of ['删除暂存目录', '改名为最终标题']) test(`导入中断后${change}可放弃任务，正常书签仍可同步和导出`, async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  await a.api.create({ parentId: '1', title: '原有书签', url: 'https://fixture.example/existing' });
  await start(a); await start(b); await settle(a, b);
  const backup = await a.engine.exportBackup();
  backup.tree[0].children[0].children.push({ title: '续跑前失败', url: 'https://fixture.example/interruption' });
  const create = b.api.create.bind(b.api);
  b.api.create = async options => {
    if (options.title === '续跑前失败') throw new Error('模拟导入中断');
    return create(options);
  };
  const preview = await b.engine.previewBackupRestore({ backup, mode: 'folder' });
  await assert.rejects(b.engine.restoreBackup({ backup, mode: 'folder', consentKey: preview.key }), /模拟导入中断/);
  b.api.create = create;
  const task = await b.store.get('folderImport');
  if (change === '删除暂存目录') await b.api.removeTree(task.containerId);
  else await b.api.update(task.containerId, { title: task.title });
  assert.equal((await b.engine.run()).status.phase, 'error');
  assert.ok(await b.store.get('folderImport'));
  await a.engine.run();
  assert.equal(a.api.find('2').children.length, 0);
  await assert.rejects(b.engine.discardFolderImport('stale-task'), /任务已变化/);
  const before = treeContents(b.api), writes = shared.writes;
  const discarded = await b.engine.discardFolderImport(task.id);
  assert.equal(discarded.status.phase, 'ready');
  assert.equal(discarded.status.error, null);
  assert.equal((await b.engine.summary()).folderImportPending, false);
  assert.deepEqual(treeContents(b.api), before);
  assert.equal(shared.writes, writes);
  assert.ok(await b.engine.exportBackup());
  await a.api.create({ parentId: '1', title: '放弃之后的远端书签', url: 'https://fixture.example/later' });
  await a.engine.run();
  await b.engine.run();
  assert.ok(b.api.find('1').children.some(node => node.title === '放弃之后的远端书签'));
});

test('暂停时续跑成功清除自动重试留下的导入错误', async () => {
  const a = participant(new MemoryExchange());
  await a.api.create({ parentId: '1', title: '会重新导入', url: 'https://fixture.example/recover' });
  await start(a);
  const backup = await a.engine.exportBackup();
  const create = a.api.create.bind(a.api);
  a.api.create = async options => {
    if (options.title === '会重新导入') throw new Error('模拟导入错误');
    return create(options);
  };
  const preview = await a.engine.previewBackupRestore({ backup, mode: 'folder' });
  await assert.rejects(a.engine.restoreBackup({ backup, mode: 'folder', consentKey: preview.key }), /模拟导入错误/);
  await a.engine.setEnabled(false);
  assert.equal((await a.engine.run({ force: true })).status.phase, 'error');
  a.api.create = create;
  const restored = await a.engine.resumeFolderImport();
  assert.equal(restored.config.enabled, false);
  assert.equal(restored.status.phase, 'paused');
  assert.equal(restored.status.error, null);
});
