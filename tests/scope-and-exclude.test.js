import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserBookmarks } from '../extension/lib/bookmarks.js';
import { SyncEngine } from '../extension/lib/engine.js';
import { changeFields, freshState, makeDocument } from '../extension/lib/model.js';
import { DirectoryExchange } from '../extension/lib/storage.js';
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
  async *entries() {
    for (const pair of [...this.children.entries()]) yield pair;
  }
}

function diskParticipant(dir, label = 'Chrome') {
  const data = new Map([['directory', dir]]);
  const store = {
    async get(key) {
      const value = data.get(key);
      return value instanceof VirtualDirectoryHandle ? value : structuredClone(value);
    },
    async getPrefix(prefix) {
      return [...data.keys()].filter(key => key.startsWith(prefix)).sort().map(key => structuredClone(data.get(key)));
    },
    async set(key, value) {
      data.set(key, value instanceof VirtualDirectoryHandle ? value : structuredClone(value));
    },
    async setMany(entries, { clearPrefix } = {}) {
      if (clearPrefix) for (const key of data.keys()) if (key.startsWith(clearPrefix)) data.delete(key);
      for (const [key, value] of entries) await this.set(key, value);
    },
  };
  const api = new MemoryBookmarks();
  const bookmarks = new BrowserBookmarks(api);
  const engine = new SyncEngine({
    store,
    bookmarks,
    exchange: (handle, slug) => new DirectoryExchange(handle, slug),
    label,
  });
  return { store, api, engine };
}

test('仅同步指定文件夹模式：双端共享指定目录，外部私有书签完全隔离且不泄漏到备份', async () => {
  const dir = new VirtualDirectoryHandle('shared-hub');
  const a = diskParticipant(dir, 'Chrome');
  const b = diskParticipant(dir, 'Edge');

  // Private bookmarks outside the scoped folder on both ends.
  await a.api.create({ parentId: '1', title: 'Chrome 私有书签', url: 'https://private.example/chrome' });
  const aShared = await a.api.create({ parentId: '1', title: '公共共享' });
  await a.api.create({ parentId: aShared.id, title: '共享文档 A', url: 'https://shared.example/doc-a' });

  await b.api.create({ parentId: '1', title: 'Edge 私有书签', url: 'https://private.example/edge' });
  await b.api.create({ parentId: '2', title: 'Edge 私有其他', url: 'https://private.example/edge-other' });

  // A creates a folder-scoped workspace in the Hub bound to aShared.
  await a.engine.configure({
    workspaceName: '团队共享',
    workspaceScope: 'folder',
    scopeFolderId: aShared.id,
    connection: 'new',
  });
  await a.engine.setEnabled(true);

  const info = await b.engine.inspectDirectory();
  assert.equal(info.workspaces.length, 1);
  assert.equal(info.workspaces[0].workspace.scope, 'folder');

  // B joins the folder-scoped workspace with automatic folder creation.
  await assert.rejects(
    b.engine.configure({
      workspaceSlug: info.workspaces[0].slug,
      expectedWorkspaceId: info.workspaces[0].workspace.id,
      connection: 'join',
    }),
    error => error.code === 'scope-folder-required',
  );
  await b.engine.configure({
    workspaceSlug: info.workspaces[0].slug,
    expectedWorkspaceId: info.workspaces[0].workspace.id,
    connection: 'join',
    createScopeFolder: true,
  });
  await b.engine.setEnabled(true);
  await settle(a, b);

  const bScopeId = (await b.engine.load()).config.scopeFolderId;
  assert.ok(bScopeId);
  assert.deepEqual(b.api.find(bScopeId).children.map(node => node.title), ['共享文档 A']);
  // Private bookmarks on both ends are completely untouched.
  assert.ok(a.api.find('1').children.some(node => node.title === 'Chrome 私有书签'));
  assert.ok(!a.api.find('1').children.some(node => node.title === 'Edge 私有书签'));
  assert.ok(b.api.find('1').children.some(node => node.title === 'Edge 私有书签'));
  assert.ok(!b.api.find('1').children.some(node => node.title === 'Chrome 私有书签'));

  // B adds a bookmark inside its bound folder -> syncs into A's bound folder.
  await b.api.create({ parentId: bScopeId, title: '共享文档 B', url: 'https://shared.example/doc-b' });
  await settle(a, b);
  assert.deepEqual(a.api.find(aShared.id).children.map(node => node.title), ['共享文档 A', '共享文档 B']);
  assert.deepEqual(b.api.find(bScopeId).children.map(node => node.title), ['共享文档 A', '共享文档 B']);

  // Automatic backups in the shared workspace must NOT contain outside private bookmarks.
  const backups = await a.engine.listBackups();
  assert.ok(backups.length >= 1);
  const exchange = new DirectoryExchange(dir, info.workspaces[0].slug);
  for (const item of backups) {
    const payload = await exchange.readBackup(item.name);
    const json = JSON.stringify(payload.tree);
    assert.ok(!json.includes('Chrome 私有书签'), '备份不得泄漏 Chrome 外部私有书签');
    assert.ok(!json.includes('Edge 私有书签'), '备份不得泄漏 Edge 外部私有书签');
  }
});

test('指定文件夹被本地误删时安全暂停，不传播删除，重新绑定后恢复同步', async () => {
  const dir = new VirtualDirectoryHandle('scope-missing');
  const a = diskParticipant(dir, 'Chrome');
  const b = diskParticipant(dir, 'Edge');
  const aFolder = await a.api.create({ parentId: '1', title: '共享区' });
  await a.api.create({ parentId: aFolder.id, title: '重要共享书签', url: 'https://safe.example/1' });
  await a.engine.configure({ workspaceName: '共享', workspaceScope: 'folder', scopeFolderId: aFolder.id, connection: 'new' });
  await a.engine.setEnabled(true);

  const info = await b.engine.inspectDirectory();
  await b.engine.configure({
    workspaceSlug: info.workspaces[0].slug,
    expectedWorkspaceId: info.workspaces[0].workspace.id,
    connection: 'join',
    createScopeFolder: true,
  });
  await b.engine.setEnabled(true);
  await settle(a, b);

  // User accidentally deletes A's bound folder.
  await a.api.removeTree(aFolder.id);
  const errored = await a.engine.run();
  assert.equal(errored.status.phase, 'error');
  assert.match(errored.status.message, /绑定的同步文件夹/);

  // B's copy of the shared bookmark must remain intact!
  await b.engine.run();
  const bScopeId = (await b.engine.load()).config.scopeFolderId;
  assert.deepEqual(b.api.find(bScopeId).children.map(node => node.title), ['重要共享书签']);

  // Re-bind A to a fresh folder -> recovers the shared bookmark from workspace.
  const preview = await a.engine.configure({
    expectedWorkspaceId: info.workspaces[0].workspace.id,
    createScopeFolder: true,
  });
  assert.ok(preview.switchPreview);
  await a.engine.configure({
    expectedWorkspaceId: info.workspaces[0].workspace.id,
    createScopeFolder: true,
    switchConsent: preview.switchPreview.key,
  });
  await a.engine.setEnabled(true);
  await settle(a, b);
  const newAScopeId = (await a.engine.load()).config.scopeFolderId;
  assert.deepEqual(a.api.find(newAScopeId).children.map(node => node.title), ['重要共享书签']);
});

for (const slug of [null, 'scoped-folder']) test(`${slug ? 'Hub' : '单目录'}的文件夹工作区用独立标识版本，试用标识可原地升级`, async () => {
  const dir = new VirtualDirectoryHandle(), exchange = new DirectoryExchange(dir, slug);
  const created = await exchange.workspace({ create: true, scope: 'folder', name: '共享目录' });
  assert.equal(created.schema, 2);
  assert.deepEqual(await exchange.read('BookMarkSync.workspace.json'), created);
  const full = await new DirectoryExchange(new VirtualDirectoryHandle()).workspace({ create: true, scope: 'full' });
  assert.equal(full.schema, 1);
  assert.equal(full.scope, undefined);

  const old = { ...created, schema: 1 };
  await exchange.write('BookMarkSync.workspace.json', old);
  const replica = freshState('scope-legacy-peer');
  replica.config.workspace = old;
  changeFields(replica, 'fixture-shared-item', { kind: 'bookmark', title: '已共享',
    url: 'https://fixture.example/already-shared', parent: 'root:toolbar', deleted: false, children: [] });
  const document = makeDocument(replica, { compact: true });
  await exchange.write('replica-scope-legacy-peer.json', document);
  const info = await new DirectoryExchange(dir).inspectDirectory();
  assert.equal((slug ? info.workspaces[0].workspace : info.workspace).schema, 1);
  await assert.rejects(exchange.workspace({ expectedId: crypto.randomUUID() }), /工作区已变化/);
  assert.deepEqual(await exchange.read('BookMarkSync.workspace.json'), old);
  const upgraded = await exchange.workspace({ expectedId: old.id });
  assert.deepEqual(upgraded, created);
  assert.deepEqual(await exchange.read('replica-scope-legacy-peer.json'), document);
  const renamed = await exchange.workspace({ expectedId: old.id, updateName: true, name: '改名后的目录' });
  assert.equal(renamed.schema, 2);
  assert.equal(renamed.id, old.id);
  assert.equal(renamed.name, '改名后的目录');
});

test('本地排除目录：已有目录加入排除仅本地脱离不广播删除，新私有目录不上云且不进共享备份', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared, 'Chrome');
  const b = participant(shared, 'Edge');

  const syncedFolder = await a.api.create({ parentId: '1', title: '工作项目' });
  await a.api.create({ parentId: syncedFolder.id, title: '项目文档', url: 'https://work.example/doc' });
  await a.api.create({ parentId: '1', title: '公共首页', url: 'https://common.example/home' });
  await start(a);
  await start(b);
  await settle(a, b);

  // A creates a new private folder and excludes BOTH the already-synced folder and the new private folder.
  const privateFolder = await a.api.create({ parentId: '1', title: '本地隐私' });
  await a.api.create({ parentId: privateFolder.id, title: '隐私条目', url: 'https://secret.example/only-local' });
  const folders = await a.engine.listLocalFolders();
  assert.ok(folders.some(f => f.id === syncedFolder.id && f.path === '收藏栏 / 工作项目'));
  assert.ok(folders.some(f => f.id === privateFolder.id));

  await a.engine.setExcludedFolders([syncedFolder.id, privateFolder.id]);

  // Add another public bookmark on A and edit inside A's excluded folder.
  await a.api.create({ parentId: '1', title: '新增公共', url: 'https://common.example/new' });
  await a.api.create({ parentId: syncedFolder.id, title: '本地独占修改', url: 'https://work.example/local-only' });
  await settle(a, b);

  // B must STILL have '工作项目' (not deleted!), must NOT receive '本地隐私' or '本地独占修改', and MUST receive '新增公共'.
  const bToolbarTitles = b.api.find('1').children.map(node => node.title);
  assert.ok(bToolbarTitles.includes('工作项目'), '排除已有目录不得向对端广播删除');
  assert.ok(bToolbarTitles.includes('新增公共'));
  assert.ok(!bToolbarTitles.includes('本地隐私'));
  const bWork = b.api.find('1').children.find(node => node.title === '工作项目');
  assert.deepEqual(bWork.children.map(node => node.title), ['项目文档']);

  // A must NOT get a duplicate '工作项目' folder created by sync.
  assert.equal(a.api.find('1').children.filter(node => node.title === '工作项目').length, 1);

  // Shared backups written by A must NOT leak '本地隐私'.
  for (const backup of shared.backups) {
    assert.ok(!JSON.stringify(backup.tree).includes('隐私条目'), '共享备份不得包含已排除的私有目录');
  }

  // Un-excluding '工作项目' resumes syncing its new local bookmark to B.
  await a.engine.setExcludedFolders([privateFolder.id]);
  await settle(a, b);
  const bWorkAfter = b.api.find('1').children.find(node => node.title === '工作项目');
  assert.ok(bWorkAfter.children.some(node => node.title === '本地独占修改'));
  assert.ok(!b.api.find('1').children.some(node => node.title === '本地隐私'));
});

test('排除规则随 Profile 跨全量和文件夹工作区保留，返回原工作区继续认领旧身份', async () => {
  const dir = new VirtualDirectoryHandle(), a = diskParticipant(dir);
  const origin = new DirectoryExchange(dir);
  const second = new DirectoryExchange(dir, 'new-full');
  const scoped = new DirectoryExchange(dir, 'new-folder');
  const host = await a.api.create({ parentId: '1', title: '文件夹工作区的本地根' });
  const privateFolder = await a.api.create({ parentId: host.id, title: '本地排除目录' });
  const privateChild = await a.api.create({ parentId: privateFolder.id, title: '私有子目录' });
  const privateUrl = 'https://fixture.example/profile-private';
  const outsideUrl = 'https://fixture.example/previously-shared';
  const publicUrl = 'https://fixture.example/profile-public';
  await a.api.create({ parentId: privateChild.id, title: '私有项', url: privateUrl });
  const fromOutside = await a.api.create({ parentId: '1', title: '原来共享的项', url: outsideUrl });
  await a.api.create({ parentId: host.id, title: '公开项', url: publicUrl });
  await a.engine.configure({ connection: 'single' });
  await a.engine.setEnabled(true);
  const secondWorkspace = await second.workspace({ create: true, scope: 'full' });
  const scopedWorkspace = await scoped.workspace({ create: true, scope: 'folder' });
  const originId = (await a.engine.load()).config.workspace.id;
  const oldBindings = (await a.engine.load()).bindings;
  await a.engine.setExcludedFolders([privateFolder.id]);
  await a.api.move(fromOutside.id, { parentId: privateFolder.id });
  await a.engine.run();
  assert.ok((await a.engine.load()).config.excludedRecordIds.includes(oldBindings[fromOutside.id]));

  async function switchTo(settings, refreshExclusion = false) {
    const preview = await a.engine.configure(settings);
    assert.ok(preview.switchPreview);
    assert.ok(!preview.switchPreview.outboundTitles.includes('私有项'));
    assert.ok(!preview.switchPreview.outboundTitles.includes('原来共享的项'));
    await a.engine.configure({ ...settings, switchConsent: preview.switchPreview.key });
    if (refreshExclusion) await a.engine.setExcludedFolders([privateFolder.id]);
    assert.equal((await a.engine.setEnabled(true)).status.phase, 'ready');
    assert.deepEqual((await a.engine.load()).config.excludedNativeIds, [privateFolder.id]);
  }
  await switchTo({ connection: 'join', workspaceSlug: 'new-full', expectedWorkspaceId: secondWorkspace.id });
  for (const id of [privateFolder.id, privateChild.id]) {
    await assert.rejects(a.engine.configure({ connection: 'join', workspaceSlug: 'new-folder',
      expectedWorkspaceId: scopedWorkspace.id, scopeFolderId: id }), { code: 'scope-folder-excluded' });
  }
  await switchTo({ connection: 'join', workspaceSlug: 'new-folder', expectedWorkspaceId: scopedWorkspace.id, scopeFolderId: host.id });
  for (const exchange of [second, scoped]) {
    const published = JSON.stringify((await exchange.documents()).map(item => item.document));
    assert.ok(published.includes(publicUrl));
    assert.ok(!published.includes(privateUrl));
    assert.ok(!published.includes(outsideUrl));
  }
  assert.ok(!JSON.stringify(await a.engine.exportBackup()).includes(privateUrl));
  assert.ok(!JSON.stringify(await a.engine.exportBackup()).includes(outsideUrl));

  await switchTo({ connection: 'join', workspaceSlug: null, expectedWorkspaceId: originId }, true);
  const after = await a.engine.load();
  assert.ok(after.config.excludedRecordIds.includes(oldBindings[fromOutside.id]));
  assert.deepEqual(a.api.find(privateFolder.id).children.filter(node => node.url === outsideUrl).map(node => node.id), [fromOutside.id]);
  assert.ok(!a.api.find('1').children.some(node => node.url === outsideUrl));
  assert.ok(JSON.stringify((await origin.documents()).map(item => item.document)).includes(outsideUrl));
});

for (const race of [false, true]) test(`${race ? '并发初始化采用不同范围' : '初始化时目录权限失效'}，均保持原连接且无需清理孤儿文件夹`, async () => {
  const shared = new MemoryExchange(), a = participant(shared);
  shared.inspectDirectory = async () => ({ mode: 'empty' });
  shared.workspace = async () => {
    if (!race) throw new DOMException('模拟工作区创建前权限撤销', 'NotAllowedError');
    return { ...shared.workspaceValue, scope: 'full' };
  };
  const before = treeContents(a.api);
  await assert.rejects(a.engine.configure({ connection: 'single', workspaceScope: 'folder', createScopeFolder: true }),
    race ? { code: 'workspace-scope-changed' } : { name: 'NotAllowedError' });
  assert.deepEqual(treeContents(a.api), before);
  assert.equal((await a.engine.load()).config.workspace, null);
  assert.equal(shared.writes, 0);
});

test('文件夹工作区合并超限时，在创建本地绑定目录前结束', async () => {
  const shared = new MemoryExchange(), a = participant(shared);
  shared.workspaceValue.scope = 'folder';
  const longUrl = 'a'.repeat(190_000);
  for (const actor of ['fixture-remote-one', 'fixture-remote-two']) {
    const state = freshState(actor);
    state.config.workspace = shared.workspaceValue;
    for (let i = 0; i < 60; i++) {
      changeFields(state, `${actor}-${i}`, { kind: 'bookmark', title: '远端书签',
        url: `https://fixture.example/${i}/${longUrl}`, parent: 'root:toolbar', children: [], deleted: false });
    }
    await shared.write(`replica-${actor}.json`, makeDocument(state, { compact: true }));
  }
  const before = treeContents(a.api);
  await assert.rejects(a.engine.configure({ connection: 'join', createScopeFolder: true }), /20 MiB/);
  assert.deepEqual(treeContents(a.api), before);
  assert.equal((await a.engine.load()).config.workspace, null);
});

test('本地连接保存失败时回收本次创建的空绑定目录', async () => {
  const dir = new VirtualDirectoryHandle(), a = diskParticipant(dir);
  const before = treeContents(a.api);
  a.store.setMany = async () => { throw new Error('模拟本地事务保存失败'); };
  await assert.rejects(a.engine.configure({ connection: 'single', workspaceScope: 'folder', createScopeFolder: true }),
    /本地事务保存失败/);
  assert.deepEqual(treeContents(a.api), before);
  assert.equal((await a.engine.load()).config.workspace, null);
});

test('忽略误传的书签 ID，不把该书签当作被排除的目录或已删除项', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const item = await a.api.create({ parentId: '1', title: '普通书签', url: 'https://fixture.example/not-folder' });
  await start(a); await start(b);
  const settings = await a.engine.setExcludedFolders([item.id]);
  assert.deepEqual(settings.config.excludedNativeIds, []);
  await settle(a, b);
  assert.equal(a.api.find(item.id).url, item.url);
  assert.deepEqual(b.api.find('1').children.map(node => node.url), [item.url]);
});

for (const legacy of [false, true]) test(`${legacy ? '旧配置' : '新配置'}从排除父目录改为排除子目录，保留原书签身份`, async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const parent = await a.api.create({ parentId: '1', title: '父目录' });
  const child = await a.api.create({ parentId: parent.id, title: '子目录' });
  const item = await a.api.create({ parentId: child.id, title: '保留书签', url: 'https://fixture.example/excluded-child' });
  await start(a); await start(b);
  const original = (await a.engine.load()).bindings;
  await a.engine.setExcludedFolders([parent.id]);
  if (legacy) {
    const state = await a.engine.load();
    delete state.config.excludedFolders[0].detachedRecords;
    state.config.excludedRecordIds = [original[parent.id]];
    await a.engine.save(state);
  }
  await a.engine.setExcludedFolders([child.id]);
  await a.api.update(item.id, { title: '本地私有改名' });
  await settle(a, b);
  const state = await a.engine.load();
  assert.equal(state.bindings[parent.id], original[parent.id]);
  assert.deepEqual(new Set(state.config.excludedRecordIds), new Set([original[child.id], original[item.id]]));
  assert.deepEqual(a.api.find(parent.id).children.map(node => node.id), [child.id]);
  assert.deepEqual(a.api.find(child.id).children.map(node => node.id), [item.id]);
  assert.equal(b.api.find('1').children[0].children[0].children[0].title, '保留书签');
});

for (const alreadyExcluded of [false, true]) test(`移入${alreadyExcluded ? '已排除' : '随后排除'}目录，保留对端版本和本地原生身份`, async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const folder = await a.api.create({ parentId: '1', title: '私有目录' });
  const url = 'https://fixture.example/moved-to-private';
  const item = await a.api.create({ parentId: '1', title: '原共享标题', url });
  await start(a); await start(b);
  const originalId = (await a.engine.load()).bindings[item.id];
  if (alreadyExcluded) await a.engine.setExcludedFolders([folder.id]);
  await a.engine.setEnabled(false);
  await a.api.move(item.id, { parentId: folder.id });
  await a.api.update(item.id, { title: '私有改名' });
  await a.api.create({ parentId: folder.id, title: '新私有项', url: 'https://fixture.example/new-private' });
  await a.api.create({ parentId: '1', title: '公开新增项', url: 'https://fixture.example/public' });
  if (!alreadyExcluded) await a.engine.setExcludedFolders([folder.id]);
  await a.engine.setEnabled(true);
  await settle(a, b);
  const state = await a.engine.load();
  assert.ok(state.config.excludedRecordIds.includes(originalId));
  assert.equal(state.records[originalId].deleted.value, false);
  assert.deepEqual(a.api.find(folder.id).children.filter(node => node.url === url).map(node => node.id), [item.id]);
  assert.ok(!a.api.find('1').children.some(node => node.url === url));
  assert.ok(b.api.find('1').children.some(node => node.url === url && node.title === '原共享标题'));
  assert.ok(b.api.find('1').children.some(node => node.title === '公开新增项'));
  assert.ok(!JSON.stringify([...shared.files.values()]).includes('私有改名'));
  assert.ok(!JSON.stringify([...shared.files.values()]).includes('新私有项'));

  await a.api.move(item.id, { parentId: '1' });
  await settle(a, b);
  assert.equal((await a.engine.load()).bindings[item.id], originalId);
  assert.equal(b.api.find('1').children.filter(node => node.url === url).length, 1);
  assert.ok(b.api.find('1').children.some(node => node.url === url && node.title === '私有改名'));
});

test('旧排除目录的同名子目录无法唯一匹配时，拒绝缩小范围并保留原保护', async () => {
  const shared = new MemoryExchange(), a = participant(shared);
  const parent = await a.api.create({ parentId: '1', title: '旧排除父目录' });
  const first = await a.api.create({ parentId: parent.id, title: '同名子目录' });
  await a.api.create({ parentId: parent.id, title: '同名子目录' });
  await start(a);
  const originalId = (await a.engine.load()).bindings[parent.id];
  await a.engine.setExcludedFolders([parent.id]);
  const saved = await a.engine.load();
  delete saved.config.excludedFolders[0].detachedRecords;
  saved.config.excludedRecordIds = [originalId];
  await a.engine.save(saved);
  await a.engine.run();
  const before = treeContents(a.api);
  await assert.rejects(a.engine.setExcludedFolders([first.id]), { code: 'exclude-identity-unknown' });
  assert.deepEqual((await a.engine.load()).config.excludedNativeIds, [parent.id]);
  assert.deepEqual(treeContents(a.api), before);
});

for (const capture of ['本地导出', '同步权限失败']) test(`${capture}已暂存的未共享书签在排除后仍留在本端`, async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  await start(a); await start(b);
  await a.engine.setEnabled(false);
  const folder = await a.api.create({ parentId: '1', title: '暂存后排除的目录' });
  const url = 'https://fixture.example/unpublished-private';
  const item = await a.api.create({ parentId: folder.id, title: '未共享条目', url });
  if (capture === '本地导出') {
    assert.ok(JSON.stringify(await a.engine.exportBackup()).includes(url));
  } else {
    shared.denied = true;
    assert.equal((await a.engine.run({ force: true })).status.phase, 'permission');
    shared.denied = false;
  }
  const { bindings } = await a.engine.load();
  assert.ok(bindings[item.id]);
  await a.engine.setExcludedFolders([folder.id]);
  assert.equal((await a.engine.setEnabled(true)).status.phase, 'ready');
  await settle(a, b);

  const published = JSON.stringify([...shared.files.values()]);
  assert.ok(!published.includes(url));
  assert.ok(!published.includes(bindings[folder.id]));
  assert.ok(!published.includes(bindings[item.id]));
  assert.equal(b.api.find('1').children.length, 0);
  assert.equal(a.api.find(item.id).url, url);

  await a.engine.setExcludedFolders([]);
  await settle(a, b);
  assert.equal(b.api.find('1').children[0].children[0].url, url);
});

test('排除已共享的书签保留工作区的版本和冲突，未发布的私有编辑随解除排除恢复共享', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const folder = await a.api.create({ parentId: '1', title: '保留公开版本' });
  const url = 'https://fixture.example/shared-before-exclusion';
  const item = await a.api.create({ parentId: folder.id, title: '已发布版本', url });
  await start(a); await start(b);
  await a.engine.setEnabled(false);
  const privateTitle = '未发布私有标题';
  await a.api.update(item.id, { title: privateTitle });
  await a.engine.exportBackup();
  const bItem = b.api.find('1').children[0].children[0];
  await b.api.update(bItem.id, { title: '最新共享标题' });
  await b.engine.run();
  await a.engine.setExcludedFolders([folder.id]);
  await a.engine.setEnabled(true);
  await settle(a, b);
  assert.ok(!JSON.stringify([...shared.files.values()]).includes(privateTitle));
  assert.equal(a.api.find(item.id).title, privateTitle);
  assert.equal(b.api.find(bItem.id).title, '最新共享标题');

  await a.api.update(item.id, { title: '明确重新共享的标题' });
  await a.engine.setExcludedFolders([]);
  await settle(a, b);
  assert.equal(b.api.find(bItem.id).title, '明确重新共享的标题');
});

test('回滚排除前的历史快照时，工作区保留当前共享版本且不发布历史私有项', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const folder = await a.api.create({ parentId: '1', title: '回滚保护目录' });
  const url = 'https://fixture.example/rollback-excluded';
  const item = await a.api.create({ parentId: folder.id, title: '历史标题', url });
  await start(a); await start(b);
  await a.engine.setEnabled(false);
  const localUrl = 'https://fixture.example/rollback-private';
  await a.api.create({ parentId: folder.id, title: '历史快照中的本地新增', url: localUrl });
  const backup = await a.engine.exportBackup();
  const bItem = b.api.find('1').children[0].children[0];
  await b.api.update(bItem.id, { title: '最新共享标题' });
  await b.engine.run();
  await a.engine.setExcludedFolders([folder.id]);

  const preview = await a.engine.previewBackupRestore({ backup, mode: 'replace' });
  assert.equal(preview.plan.total, 0);
  assert.equal(preview.workspacePlan.total, 0);
  assert.equal((await a.engine.restoreBackup({ backup, consentKey: preview.key })).status.phase, 'paused');
  await b.engine.run();
  assert.equal(a.api.find(item.id).title, '历史标题');
  assert.equal(b.api.find(bItem.id).title, '最新共享标题');
  assert.ok(!JSON.stringify([...shared.files.values()]).includes(localUrl));
});

test('跨工作区回滚按历史身份排除私有目录，来源或映射不明确时拒绝整树回滚', async () => {
  const dir = new VirtualDirectoryHandle(), a = diskParticipant(dir), b = diskParticipant(dir, 'Edge');
  const privateUrl = 'https://fixture.example/excluded-cross-workspace-history';
  const folder = await a.api.create({ parentId: '1', title: '私有历史目录' });
  const item = await a.api.create({ parentId: folder.id, title: '历史私有书签', url: privateUrl });
  const publicUrl = 'https://fixture.example/public-cross-workspace-history';
  const publicItem = await a.api.create({ parentId: '1', title: '公开历史标题', url: publicUrl });
  await a.engine.configure({ connection: 'single' });
  await a.engine.setEnabled(true);
  const backup = await a.engine.exportBackup();
  await a.engine.setExcludedFolders([folder.id]);

  const target = new DirectoryExchange(dir, 'privacy-target');
  const workspace = await target.workspace({ create: true });
  const settings = { connection: 'join', workspaceSlug: 'privacy-target', expectedWorkspaceId: workspace.id };
  const connection = await a.engine.configure(settings);
  await a.engine.configure({ ...settings, switchConsent: connection.switchPreview.key });
  await a.engine.setEnabled(true);
  await b.engine.configure(settings);
  await b.engine.setEnabled(true);
  assert.deepEqual((await a.engine.load()).config.excludedRecordIds, []);
  assert.ok(!JSON.stringify(await target.documents()).includes(privateUrl));
  await a.api.update(publicItem.id, { title: '公开当前标题' });
  await settle(a, b);

  const before = treeContents(a.api);
  const priorFiles = await target.documents();
  for (const uncertain of [{ ...backup, coverage: undefined, recordIds: undefined },
    { ...backup, recordIds: backup.recordIds.filter(([nativeId]) => nativeId !== publicItem.id) }]) {
    // Omit unavailable metadata the same way a JSON upload does.
    const payload = JSON.parse(JSON.stringify(uncertain));
    await assert.rejects(a.engine.previewBackupRestore({ backup: payload, mode: 'replace' }), { code: 'backup-exclusion-mapping' });
  }
  assert.deepEqual(treeContents(a.api), before);
  assert.deepEqual(await target.documents(), priorFiles);
  const preview = await a.engine.previewBackupRestore({ backup, mode: 'replace' });
  assert.ok(preview.workspacePlan.details.some(change => change.title === '公开历史标题'));
  assert.ok(!preview.workspacePlan.details.some(change => [folder.title, item.title].includes(change.title)));
  assert.equal((await a.engine.restoreBackup({ backup, consentKey: preview.key })).status.phase, 'ready');
  await b.engine.run();
  assert.deepEqual(a.api.find('1').children.filter(node => node.title === folder.title).map(node => node.id), [folder.id]);
  assert.equal(a.api.find(item.id).url, privateUrl);
  assert.equal(b.api.find('1').children.find(node => node.url === publicUrl).title, '公开历史标题');
  assert.ok(!JSON.stringify(treeContents(b.api)).includes(privateUrl));
  assert.ok(!JSON.stringify(await target.documents()).includes(privateUrl));
});

test('排除目录后在本地执行整树快照回滚，保留对端被排除目录不被误删', async () => {
  const dir = new VirtualDirectoryHandle('exclude-rollback');
  const a = diskParticipant(dir, 'Chrome');
  const b = diskParticipant(dir, 'Edge');

  const work = await a.api.create({ parentId: '1', title: '共享开发' });
  await a.api.create({ parentId: work.id, title: '开发手册', url: 'https://dev.example/guide' });
  await a.api.create({ parentId: '1', title: '保留项', url: 'https://keep.example/1' });
  await a.engine.configure({ connection: 'single' });
  await a.engine.setEnabled(true);
  await b.engine.configure({ connection: 'join' });
  await b.engine.setEnabled(true);
  await settle(a, b);

  // A excludes '共享开发', exports snapshot, adds a temporary item, then rolls back to the snapshot.
  await a.engine.setExcludedFolders([work.id]);
  const backup = await a.engine.exportBackup();
  assert.ok(!JSON.stringify(backup.tree).includes('开发手册'));
  await a.api.create({ parentId: '1', title: '要回滚掉的项', url: 'https://temp.example/drop' });
  await settle(a, b);

  const preview = await a.engine.previewBackupRestore({ backup, mode: 'replace' });
  assert.equal(preview.plan.removes, 1);
  await a.engine.restoreBackup({ backup, mode: 'replace', consentKey: preview.key });
  await b.engine.run();

  // '要回滚掉的项' is rolled back on both, while B's '共享开发' is preserved via coverage.unavailableIds!
  assert.ok(!b.api.find('1').children.some(node => node.title === '要回滚掉的项'));
  assert.ok(b.api.find('1').children.some(node => node.title === '共享开发'));
  assert.equal(a.api.find('1').children.filter(node => node.title === '共享开发').length, 1);
});
