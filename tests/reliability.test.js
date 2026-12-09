import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryExchange, participant, settle, start, treeContents } from './helpers.js';
import { SyncEngine } from '../extension/lib/engine.js';
import { DirectoryExchange } from '../extension/lib/storage.js';
import { changeFields, freshState, MAX_FILE_BYTES, makeDocument, validateDocument } from '../extension/lib/model.js';

test('应用后本地新增使发布超过上限，仍保留编辑并结束回放检查点', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared);
  await start(a); await start(b);
  await b.api.create({ parentId: '1', title: '对端新增', url: 'https://post-apply.example/remote' });
  await b.engine.run();
  const reader = a.engine.bookmarks;
  const apply = reader.apply.bind(reader);
  const additions = [];
  reader.apply = async (state, target, hooks) => {
    await apply(state, target, hooks);
    const largePart = 'x'.repeat(199000);
    for (let i = 0; i < 106; i++) {
      const item = await a.api.create({ parentId: '1', title: `本地新增 ${i}`, url: `https://post-apply.example/${i}/${largePart}` });
      additions.push(item.id);
    }
    return reader.read(state.bindings);
  };
  const failed = await a.engine.run();
  const saved = await a.engine.load();
  assert.equal(failed.status.phase, 'error');
  assert.match(failed.status.message, /20 MiB/);
  assert.equal(saved.pendingApply, null);
  assert.ok(additions.every(id => saved.observed[saved.bindings[id]].nativeId === id));
  reader.apply = apply;
  for (const [i, id] of additions.entries()) await a.api.update(id, { url: `https://post-apply.example/${i}` });
  assert.equal((await a.engine.run()).status.phase, 'ready');
  assert.equal(a.api.find('1').children.length, 107);
});

for (const point of ['操作前', '操作后日志前', '日志后']) test(`回放在${point}中断，重启后继续且保留本地编辑`, async () => {
  const shared = new MemoryExchange(), source = participant(shared), target = participant(shared);
  for (let i = 1; i <= 4; i++) {
    await source.api.create({ parentId: '1', title: `书签 ${i}`, url: `https://progress.example/${i}` });
  }
  await start(source);
  await target.engine.configure();
  const create = target.api.create.bind(target.api);
  const store = target.store;
  const set = store.set.bind(store);
  let durable, writes = 0;
  function interrupt() {
    durable = new Map(store.data);
    throw new Error('模拟后台中断');
  }
  if (point === '日志后') {
    store.set = async (key, value) => {
      await set(key, value);
      if (key.startsWith('applyProgress:') && ++writes === 3) interrupt();
    };
  } else {
    target.api.create = async options => {
      if (point === '操作前') interrupt();
      await create(options);
      interrupt();
    };
  }
  assert.equal((await target.engine.setEnabled(true)).status.phase, 'error');
  assert.ok(durable);
  store.data = durable; // Use only data that was durable before the error handler.
  store.set = set;
  target.api.create = create;
  if (point === '日志后') {
    const [renamed, moved, deleted] = target.api.find('1').children;
    await target.api.update(renamed.id, { title: '用户改名' });
    await target.api.move(moved.id, { parentId: '2' });
    await target.api.remove(deleted.id);
  }
  target.engine = new SyncEngine({ store, bookmarks: target.engine.bookmarks, exchange: () => shared, label: 'Edge' });
  await settle(target, source);
  const toolbar = target.api.find('1').children, other = target.api.find('2').children;
  assert.equal(toolbar.length + other.length, point === '日志后' ? 3 : 4);
  if (point === '日志后') {
    assert.ok(toolbar.some(node => node.title === '用户改名'));
    assert.equal(other.length, 1);
    assert.ok(!toolbar.some(node => node.url === 'https://progress.example/3'));
  }
  assert.deepEqual(treeContents(target.api), treeContents(source.api));
  assert.deepEqual(await store.getPrefix('applyProgress:'), []);
});

test('空书签库接收 250 和 2,000 项时，完整状态的写入次数相同', async () => {
  const fullWrites = [];
  for (const count of [250, 2000]) {
    const shared = new MemoryExchange(), source = freshState(), target = participant(shared);
    source.config.workspace = shared.workspaceValue;
    for (let i = 0; i < count; i++) {
      source.editActor = `${source.actor}-${crypto.randomUUID()}`;
      changeFields(source, `bookmark-${i}`, { kind: 'bookmark', title: `书签 ${i}`, url: `https://bulk-replay.example/${i}`,
        parent: 'root:toolbar', children: [], deleted: false }, 1000 + i);
    }
    await shared.write(`replica-${source.actor}.json`, makeDocument(source, { compact: true }));
    const preview = await target.engine.configure();
    assert.equal(preview.status.plan.creates, count);
    const store = target.store, set = store.set.bind(store);
    let writes = 0, progress = 0;
    store.set = async (key, value) => {
      if (key === 'state') writes++;
      if (key.startsWith('applyProgress:')) progress++;
      await set(key, value);
    };
    const after = await target.engine.setEnabled(true);
    assert.equal(after.status.phase, 'ready', after.status.message);
    assert.equal(target.api.find('1').children.length, count);
    assert.equal(progress, count);
    fullWrites.push(writes);
  }
  assert.equal(fullWrites[0], fullWrites[1]);
});

test('三个参与者双向编辑、离线恢复后收敛，旧副本不会复活删除项', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared), b = participant(shared, 'Edge'), c = participant(shared, 'Chrome · 工作');
  const original = await a.api.create({ parentId: '1', title: '共同书签', url: 'https://three.example/shared' });
  await start(a); await start(b); await start(c); await settle(a, b, c);
  await c.engine.setEnabled(false);
  await c.api.update(c.api.find('1').children[0].id, { title: '离线编辑' });
  await a.api.remove(original.id);
  await a.api.create({ parentId: '1', title: 'Chrome 新增', url: 'https://three.example/chrome' });
  await b.api.create({ parentId: '2', title: 'Edge 新增', url: 'https://three.example/edge' });
  await c.api.create({ parentId: '1', title: '工作配置新增', url: 'https://three.example/work' });
  await settle(a, b);
  await c.engine.setEnabled(true); await settle(c, a, b);
  assert.deepEqual(treeContents(a.api), treeContents(b.api));
  assert.deepEqual(treeContents(a.api), treeContents(c.api));
  assert.equal((await a.engine.summary()).bookmarks, 3);
  assert.equal((await a.engine.summary()).deleted[0].title, '离线编辑');
  assert.equal(shared.files.size, 3);
});

test('账号根目录暂时消失不能改写收藏栏的顺序版本', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared), b = participant(shared, 'Edge');
  const account = { id: '7', parentId: '0', title: '账号收藏栏', folderType: 'bookmarks-bar', syncing: true, children: [] };
  a.api.tree[0].children.push(account);
  for (const [index, parentId] of ['1', '7', '7', '1'].entries()) await a.api.create({ parentId, title: String(index), url: `https://roots.example/${index}` });
  await start(a); await start(b); await settle(a, b);
  const before = (await a.engine.load()).records['root:toolbar'].children;
  const otherBefore = treeContents(b.api);
  a.api.tree[0].children = a.api.tree[0].children.filter(node => node.id !== '7');
  await settle(a, b);
  assert.deepEqual((await a.engine.load()).records['root:toolbar'].children, before);
  assert.deepEqual(treeContents(b.api), otherBefore);
  a.api.tree[0].children.push(account); await settle(a, b);
  assert.deepEqual((await a.engine.load()).records['root:toolbar'].children, before);
});

for (const unpublished of [false, true]) test(`账号根缺席保留${unpublished ? '未发布新增' : '已共享书签'}的本地排序，仍同步可见排序`, async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const account = { id: '7', parentId: '0', title: '账号收藏栏', folderType: 'bookmarks-bar', syncing: true, children: [] };
  a.api.tree[0].children.push(account);
  for (const title of ['A', 'B']) {
    await a.api.create({ parentId: '1', title, url: `https://fixture.example/visible-order/${title}` });
  }
  const addAccountItems = async () => {
    for (const title of ['X', 'Y']) {
      await a.api.create({ parentId: account.id, title, url: `https://fixture.example/account-order/${title}` });
    }
  };
  if (!unpublished) await addAccountItems();
  await start(a); await start(b); await settle(a, b);
  if (unpublished) await addAccountItems();

  await a.api.move(a.api.find(account.id).children[1].id, { parentId: account.id, index: 0 });
  await a.engine.exportBackup();
  a.api.tree[0].children = a.api.tree[0].children.filter(root => root.id !== account.id);
  await a.api.move(a.api.find('1').children[1].id, { parentId: '1', index: 0 });
  await settle(a, b);
  const titles = () => b.api.find('1').children.map(node => node.title);
  assert.deepEqual(titles(), unpublished ? ['B', 'A'] : ['B', 'A', 'X', 'Y']);
  const writes = shared.writes;
  await settle(a, b);
  assert.equal(shared.writes, writes);

  const { bookmarks, label } = a.engine;
  a.engine = new SyncEngine({ store: a.store, bookmarks, exchange: () => shared, label });
  a.api.tree[0].children.push(account);
  await settle(a, b);
  assert.deepEqual(titles(), ['B', 'A', 'Y', 'X']);
});

test('账号根重新出现时，旧的浏览器顺序不会覆盖缺席期间的远端排序', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const account = { id: '7', parentId: '0', title: '账号收藏栏', folderType: 'bookmarks-bar', syncing: true, children: [] };
  a.api.tree[0].children.push(account);
  for (const title of ['X', 'Y']) {
    await a.api.create({ parentId: account.id, title, url: `https://fixture.example/remote-order/${title}` });
  }
  await start(a); await start(b); await settle(a, b);
  a.api.tree[0].children = a.api.tree[0].children.filter(root => root.id !== account.id);
  await b.api.move(b.api.find('1').children[1].id, { parentId: '1', index: 0 });
  await settle(b, a);
  a.api.tree[0].children.push(account);
  await settle(a, b);
  assert.deepEqual(a.api.find(account.id).children.map(node => node.title), ['Y', 'X']);
  assert.deepEqual(b.api.find('1').children.map(node => node.title), ['Y', 'X']);
});

test('多份本地和账号根目录无法交错排列时，静止状态不反复应用和备份', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared), b = participant(shared, 'Edge');
  a.api.tree[0].children.push({ id: '7', parentId: '0', title: '本地收藏栏', folderType: 'bookmarks-bar', syncing: false, children: [] });
  await a.api.create({ parentId: '1', title: '账号项', url: 'https://multiple-roots.example/account' });
  await a.api.create({ parentId: '7', title: '本地项', url: 'https://multiple-roots.example/local' });
  await start(a); await start(b); await settle(a, b);
  const local = b.api.find('1').children.find(node => node.title === '本地项');
  await b.api.move(local.id, { parentId: '1', index: 0 });
  await settle(b, a);
  const backups = shared.backups.length;
  const mutations = a.api.mutations;
  await settle(a, b);
  assert.equal(a.api.mutations, mutations);
  assert.equal(shared.backups.length, backups, '物理根目录之间不能交错的逻辑顺序不应反复应用');
});

test('根目录枚举顺序变化不发布编辑，单个实际目录内的拖动只调整它自己的位置', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared), b = participant(shared, 'Edge');
  a.api.tree[0].children.push({ id: '7', parentId: '0', title: '另一个收藏栏', folderType: 'bookmarks-bar', children: [] });
  for (const [parentId, title] of [['1', 'A'], ['1', 'B'], ['7', 'X'], ['7', 'Y']]) {
    await a.api.create({ parentId, title, url: 'https://root-order.example/' + title });
  }
  await start(a); await start(b); await settle(a, b);
  const toolbar = b.api.find('1');
  await b.api.move(toolbar.children.find(item => item.title === 'X').id, { parentId: '1', index: 1 });
  await settle(b, a);
  const titles = () => toolbar.children.map(item => item.title);
  assert.deepEqual(titles(), ['A', 'X', 'B', 'Y']);
  const writes = shared.writes;
  const vector = (await a.engine.load()).vector;
  a.api.tree[0].children.reverse();
  await settle(a, b);
  assert.equal(shared.writes, writes);
  assert.deepEqual((await a.engine.load()).vector, vector);
  await a.api.move(a.api.find('1').children[1].id, { parentId: '1', index: 0 });
  await settle(a, b);
  assert.deepEqual(titles(), ['B', 'X', 'A', 'Y']);
});

test('账号根目录不可用时延后其子树的新项，恢复后继续且不反复备份', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared), b = participant(shared, 'Edge');
  const account = { id: '7', parentId: '0', title: '账号收藏栏', folderType: 'bookmarks-bar', syncing: true, children: [] };
  a.api.tree[0].children.push(account);
  const folder = await a.api.create({ parentId: '7', title: '账号资料' });
  await start(a); await start(b); await settle(a, b);
  a.api.tree[0].children = a.api.tree[0].children.filter(node => node.id !== '7');
  await settle(a, b);
  await b.api.create({ parentId: b.api.find('1').children[0].id, title: '等待根目录恢复', url: 'https://unavailable.example/new' });
  await b.engine.run();
  const backups = shared.backups.length;
  await settle(a, b);
  assert.equal(shared.backups.length, backups);
  assert.equal(a.api.find('1').children.length, 0);
  a.api.tree[0].children.push(account); await settle(a, b);
  assert.equal(a.api.find(folder.id).children[0].title, '等待根目录恢复');
});

test('恢复授权只恢复预览，不替尚未启用的用户开始同步', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared), b = participant(shared, 'Edge');
  await a.api.create({ parentId: '1', title: '待接收', url: 'https://consent.example/' });
  await start(a);
  await b.engine.configure({ intervalSeconds: 30 });
  shared.denied = true;
  assert.equal((await b.engine.run({ preview: true })).status.phase, 'permission');
  shared.denied = false;
  const view = await b.engine.permissionRestored();
  assert.equal(view.status.phase, 'preview');
  assert.equal(view.config.enabled, false);
  assert.equal(b.api.find('1').children.length, 0);
  await b.engine.setEnabled(true);
  assert.equal(b.api.find('1').children[0].title, '待接收');
});

test('无效的新目录不会替换正在使用的目录或工作区', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared);
  await start(a);
  const original = await a.engine.load();
  const invalid = new MemoryExchange();
  invalid.files.set('replica-invalid-file.json', { schema: 99 });
  const key = `selection:${crypto.randomUUID()}`;
  await a.store.set(key, { name: 'bad-selection' });
  a.engine.exchangeFactory = handle => handle.name === 'bad-selection' ? invalid : shared;
  await assert.rejects(a.engine.configure({ directoryKey: key }), /格式/);
  assert.equal((await a.store.get('directory')).name, 'shared');
  assert.deepEqual(await a.engine.load(), original);
  assert.equal((await a.engine.run()).status.phase, 'ready');
});

test('切换工作区采用新参与者身份，并停在预览', async () => {
  const a = participant(new MemoryExchange());
  await start(a);
  const actor = (await a.engine.load()).actor;
  const next = new MemoryExchange();
  const key = `selection:${crypto.randomUUID()}`;
  await a.store.set(key, { name: 'next' });
  a.engine.exchangeFactory = () => next;
  const request = await a.engine.configure({ directoryKey: key });
  assert.equal((await a.engine.load()).actor, actor);
  assert.equal((await a.store.get('directory')).name, 'shared');
  const view = await a.engine.configure({ directoryKey: key, switchConsent: request.switchPreview.key });
  assert.notEqual(view.actor, actor, '不能重置同一 actor 的因果序号');
  assert.equal(view.status.phase, 'preview');
  assert.equal(view.config.enabled, false);
  assert.equal((await a.store.get('directory')).name, 'next');
});

test('回放已经完成后中断：下次无变更也必须清除中断标记', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared);
  const item = await a.api.create({ parentId: '1', title: '完成状态', url: 'https://checkpoint.example/' });
  await start(a);
  const state = await a.engine.load();
  state.pendingApply = { records: structuredClone(state.records) };
  await a.engine.save(state);
  const writes = shared.writes;
  await a.engine.run();
  assert.equal((await a.engine.load()).pendingApply, null);
  assert.equal(shared.writes, writes);
  await a.api.update(item.id, { title: '新编辑' });
  await a.engine.run();
  await a.api.update(item.id, { title: '完成状态' });
  await a.engine.run();
  assert.equal((await a.engine.summary()).bookmarks, 1);
  assert.equal(Object.values((await a.engine.load()).records).find(record => record.kind)?.title.value, '完成状态');
});

for (const action of ['edit', 'delete']) {
  test(`新建项目的检查点后中断，用户${action === 'edit' ? '修改' : '删除'}仍被捕获`, async () => {
    const shared = new MemoryExchange();
    const a = participant(shared), b = participant(shared, 'Edge');
    await start(a); await start(b);
    await a.api.create({ parentId: '1', title: '远端新增', url: 'https://new-interrupted.example/' });
    await a.engine.run();
    const get = b.api.get.bind(b.api);
    let interrupted = false;
    b.api.get = async id => {
      if (!interrupted && b.api.find(id).url === 'https://new-interrupted.example/') {
        interrupted = true;
        throw new Error('新建检查点后的中断');
      }
      return get(id);
    };
    assert.equal((await b.engine.run()).status.phase, 'error');
    const item = b.api.find('1').children[0];
    if (action === 'edit') await b.api.update(item.id, { title: '中断后编辑新项' });
    else await b.api.remove(item.id);
    await settle(b, a);
    assert.deepEqual(treeContents(a.api), treeContents(b.api));
    if (action === 'edit') assert.equal(a.api.find('1').children[0].title, '中断后编辑新项');
    else assert.equal(a.api.find('1').children.length, 0);
  });
}

test('删除应用期间重命名文件夹，恢复记录保留新标题', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared), b = participant(shared, 'Edge');
  const folder = await a.api.create({ parentId: '1', title: '原文件夹' });
  await start(a); await start(b); await settle(a, b);
  await a.api.removeTree(folder.id); await a.engine.run();
  const bFolder = b.api.find('1').children[0].id;
  const getChildren = b.api.getChildren.bind(b.api);
  let renamed = false;
  b.api.getChildren = async id => {
    if (id === bFolder && !renamed) { renamed = true; await b.api.update(id, { title: '删除期间重命名' }); }
    return getChildren(id);
  };
  await settle(b, a);
  assert.equal((await a.engine.summary()).deleted[0].title, '删除期间重命名');
});

test('拒绝发布端身份与文件名不一致的数据', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared);
  await start(a);
  const before = treeContents(a.api);
  shared.files.set('replica-wrong-name.json', makeDocument(await a.engine.load()));
  assert.equal((await a.engine.run()).status.phase, 'error');
  assert.deepEqual(treeContents(a.api), before);
});

test('读取内容时撤销权限，仍保留授权错误供界面恢复', async () => {
  const error = new DOMException('Permission denied', 'NotAllowedError');
  const exchange = new DirectoryExchange({ getFileHandle: async () => ({
    getFile: async () => ({ size: 0, text: async () => { throw error; } }),
  }) });
  await assert.rejects(exchange.read('replica-anything.json'), value => value === error);
});

test('Edge 中止新旧句柄比较后仍可选回原工作区并恢复同步', async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  await start(a); await start(b);
  await a.api.create({ parentId: '1', title: '恢复后接收', url: 'https://edge-reconnect.example/' });
  await a.engine.run();
  const { actor } = await b.engine.load();
  const key = `selection:${crypto.randomUUID()}`;
  const storedGet = b.store.get.bind(b.store);
  let compared = false;
  b.store.get = async name => name === key
    ? Object.defineProperty({ name: 'fresh' }, 'isSameEntry', { value: async () => {
      compared = true;
      throw new DOMException('The user aborted a request.', 'AbortError');
    } })
    : storedGet(name);
  const preview = await b.engine.configure({ directoryKey: key });
  assert.equal(compared, true);
  assert.equal(preview.actor, actor);
  assert.equal(preview.status.phase, 'preview');
  assert.equal(preview.config.enabled, false);
  assert.equal((await b.store.get('directory')).name, 'fresh');
  assert.equal(b.api.find('1').children.length, 0);
  assert.equal((await b.engine.setEnabled(true)).status.phase, 'ready');
  assert.deepEqual(treeContents(b.api), treeContents(a.api));
});

test('旧目录权限查询无响应时退出本轮，迟到的授权不会继续执行旧任务', async t => {
  const shared = new MemoryExchange(), a = participant(shared);
  await start(a);
  const before = treeContents(a.api);
  const writes = shared.writes, backups = shared.backups.length;
  let entered, reply;
  const checking = new Promise(resolve => { entered = resolve; });
  const exchange = new DirectoryExchange({ queryPermission() {
    entered();
    return new Promise(resolve => { reply = resolve; });
  } });
  a.engine.exchangeFactory = () => exchange;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = a.engine.run();
  await checking;
  t.mock.timers.tick(10000);
  const result = await run;
  assert.equal(result.status.phase, 'error');
  assert.match(result.status.message, /检查目录权限.*重新选择原共享目录/);
  reply('granted');
  a.engine.exchangeFactory = () => shared;
  assert.equal((await a.engine.run()).status.phase, 'ready');
  assert.deepEqual(treeContents(a.api), before);
  assert.equal(shared.writes, writes);
  assert.equal(shared.backups.length, backups);
});

test('同步时工作区标识丢失，不会自动写入一个新工作区', async () => {
  let writes = 0;
  const exchange = new DirectoryExchange({ getFileHandle: async (_name, options) => {
    if (options?.create) writes++;
    throw new DOMException('Missing', 'NotFoundError');
  } });
  await assert.rejects(exchange.workspace(), /标识文件丢失/);
  assert.equal(writes, 0);
});

test('目录已有副本但标识丢失，连接时拒绝重建标识', async () => {
  const exchange = new DirectoryExchange({
    async getFileHandle(_name, options) {
      assert.ok(!options?.create);
      throw new DOMException('Missing', 'NotFoundError');
    },
    async *entries() { yield ['replica-existing.json', { kind: 'file' }]; },
  });
  await assert.rejects(exchange.workspace({ create: true }), /先恢复/);
});

test('超大文档在打开写入流前拒绝，接收验证同样拒绝超限数据', async () => {
  let opened = false;
  const exchange = new DirectoryExchange({ getFileHandle: async () => { opened = true; } });
  const oversized = 'x'.repeat(MAX_FILE_BYTES);
  await assert.rejects(exchange.write('replica-oversized.json', oversized), /20 MiB/);
  assert.equal(opened, false);
  const a = participant(new MemoryExchange());
  await start(a);
  const doc = makeDocument(await a.engine.load());
  doc.unrecognizedPadding = oversized;
  assert.throws(() => validateDocument(doc, doc.workspace), /20 MiB/);
});

test('双方文档各自合规但合并超限时，在修改浏览器前停止', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared), b = participant(shared, 'Edge');
  for (const [index, item] of [a, b].entries()) {
    for (let i = 0; i < 108; i++) await item.api.create({ parentId: '1', title: String(index).repeat(100000), url: `https://large.example/${index}/${i}` });
    await item.engine.configure({ intervalSeconds: 30 });
  }
  await a.engine.setEnabled(true);
  const before = treeContents(b.api);
  const view = await b.engine.setEnabled(true);
  assert.equal(view.status.phase, 'error');
  assert.match(view.status.message, /20 MiB/);
  assert.deepEqual(treeContents(b.api), before);
  assert.equal(Object.values((await b.engine.load()).records).filter(record => record.kind).length, 108,
    '超限的远端合并不能污染已保存的本地状态');
});
