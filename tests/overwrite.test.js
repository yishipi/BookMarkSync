import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryExchange, participant, settle, start, treeContents } from './helpers.js';

test('以本端覆盖工作区：预览差异、先存备份、覆盖对端较新修改并使对端收敛', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared, 'Chrome');
  const b = participant(shared, 'Edge');
  const keep = await a.api.create({ parentId: '1', title: '原始标题', url: 'https://overwrite.example/keep' });
  await a.api.create({ parentId: '1', title: '仅留在 A', url: 'https://overwrite.example/a-only' });
  await start(a);
  await start(b);
  await settle(a, b);

  // Pause A and let B diverge heavily (rename, add 25 items that A doesn't have).
  await a.engine.setEnabled(false);
  const bKeep = b.api.find('1').children.find(node => node.url === keep.url);
  await b.api.update(bKeep.id, { title: 'B 端改乱的标题' });
  for (let i = 0; i < 25; i++) {
    await b.api.create({ parentId: '1', title: `B 端杂项 ${i}`, url: `https://overwrite.example/junk-${i}` });
  }
  await b.engine.run();

  const preview = await a.engine.previewOverwrite({ direction: 'push' });
  assert.equal(preview.direction, 'push');
  assert.equal(preview.plan.total, 0);
  assert.equal(preview.workspacePlan.updates, 1);
  assert.equal(preview.workspacePlan.removes, 25);
  assert.ok(preview.workspacePlan.details.length > 0);

  const backupsBefore = shared.backups.length;
  const result = await a.engine.executeOverwrite({ direction: 'push', consentKey: preview.key });
  assert.equal(result.status.phase, 'paused');
  assert.equal(result.status.reason, '以本端覆盖工作区');
  assert.equal(shared.backups.length, backupsBefore + 1);

  // B pulls the overwrite (bypassing its own safeguard via explicit confirmation token).
  const blocked = await b.engine.run();
  assert.equal(blocked.status.phase, 'safeguard');
  await b.engine.run({ force: true, allowLargeChange: blocked.status.safeguard.token });
  assert.deepEqual(treeContents(a.api), treeContents(b.api));
  assert.equal(b.api.find('1').children.find(node => node.url === keep.url).title, '原始标题');
});

test('以工作区覆盖本端：放弃暂停期本地改动及误删，自动备份并与工作区完全对齐', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared, 'Chrome');
  const b = participant(shared, 'Edge');
  for (let i = 0; i < 22; i++) {
    await a.api.create({ parentId: '1', title: `工作书签 ${i}`, url: `https://pull.example/${i}` });
  }
  await start(a);
  await start(b);
  await settle(a, b);

  // B messes up locally while paused: deletes 20 bookmarks and adds 3 junk items.
  await b.engine.setEnabled(false);
  for (const child of b.api.find('1').children.slice(0, 20)) {
    await b.api.remove(child.id);
  }
  await b.api.create({ parentId: '1', title: '本地临时垃圾 1', url: 'https://pull.example/local-junk-1' });
  await b.api.create({ parentId: '1', title: '本地临时垃圾 2', url: 'https://pull.example/local-junk-2' });

  const preview = await b.engine.previewOverwrite({ direction: 'pull' });
  assert.equal(preview.direction, 'pull');
  assert.equal(preview.plan.creates, 20);
  assert.equal(preview.plan.removes, 2);
  assert.equal(preview.workspacePlan.total, 0);

  const backupsBefore = shared.backups.length;
  const result = await b.engine.executeOverwrite({ direction: 'pull', consentKey: preview.key });
  assert.equal(result.status.reason, '以工作区覆盖本端');
  assert.equal(shared.backups.length, backupsBefore + 1);
  assert.deepEqual(treeContents(a.api), treeContents(b.api));

  // Re-enabling B keeps both ends clean without propagating the discarded deletions.
  await b.engine.setEnabled(true);
  await settle(a, b);
  assert.deepEqual(treeContents(a.api), treeContents(b.api));
});

test('首次连接未同步时以工作区覆盖本端：不把本端杂乱书签污染进工作区', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared, 'Chrome');
  const b = participant(shared, 'Edge');
  await a.api.create({ parentId: '1', title: '干净工作区书签', url: 'https://clean.example/1' });
  await start(a);

  await b.api.create({ parentId: '1', title: '新装浏览器默认杂乱书签', url: 'https://messy.example/default' });
  await b.engine.configure({ intervalSeconds: 30 });
  assert.equal((await b.engine.load()).observed, null);

  const preview = await b.engine.previewOverwrite({ direction: 'pull' });
  assert.equal(preview.plan.creates, 1);
  assert.equal(preview.plan.removes, 1);
  assert.equal(preview.workspacePlan.total, 0);

  await b.engine.executeOverwrite({ direction: 'pull', consentKey: preview.key });
  await a.engine.run();
  assert.deepEqual(treeContents(a.api), treeContents(b.api));
  assert.deepEqual(a.api.find('1').children.map(node => node.title), ['干净工作区书签']);
});

test('单向覆盖安全护栏：空工作区拒绝 pull，预览后状态变化拒绝过期确认令牌', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared, 'Chrome');
  await a.api.create({ parentId: '1', title: '本地书签', url: 'https://guard.example/local' });
  await a.engine.configure({ intervalSeconds: 30 });

  await assert.rejects(a.engine.previewOverwrite({ direction: 'pull' }), /暂无已发布书签/);

  const preview = await a.engine.previewOverwrite({ direction: 'push' });
  await a.api.create({ parentId: '1', title: '预览后的新增', url: 'https://guard.example/late' });
  await assert.rejects(
    a.engine.executeOverwrite({ direction: 'push', consentKey: preview.key }),
    error => error.code === 'overwrite-changed',
  );
});

test('缺席账号根时以本端覆盖工作区，保留对端账号书签不误删', async () => {
  const shared = new MemoryExchange();
  const a = participant(shared, 'Chrome');
  const b = participant(shared, 'Edge');
  a.api.tree[0].children.push({ id: '40', parentId: '0', title: '账号收藏栏', folderType: 'bookmarks-bar', syncing: true, children: [] });
  await a.api.create({ parentId: '1', title: '本地书签', url: 'https://acct.example/local' });
  await a.api.create({ parentId: '40', title: '账号书签', url: 'https://acct.example/account' });
  await start(a);
  await start(b);
  await settle(a, b);

  // Account root temporarily disappears on A; B adds a bookmark in other bookmarks.
  a.api.tree[0].children = a.api.tree[0].children.filter(root => root.id !== '40');
  await b.api.create({ parentId: '2', title: 'B 端其他收藏夹', url: 'https://acct.example/other' });
  await b.engine.run();

  const preview = await a.engine.previewOverwrite({ direction: 'push' });
  await a.engine.executeOverwrite({ direction: 'push', consentKey: preview.key });
  await b.engine.run();

  // Account bookmark in toolbar is preserved, while B's non-incomplete-role addition is overwritten.
  assert.ok(b.api.find('1').children.some(node => node.title === '账号书签'));
  assert.equal(b.api.find('2').children.length, 0);
});

for (const direction of ['push', 'pull']) test(`账号根不可见时单向覆盖（${direction}）保留工作区改名和删除`, async () => {
  const shared = new MemoryExchange(), a = participant(shared, 'Chrome'), b = participant(shared, 'Edge');
  a.api.tree[0].children.push({ id: '40', parentId: '0', title: '账号收藏栏', folderType: 'bookmarks-bar', syncing: true, children: [] });
  const renamed = await a.api.create({ parentId: '40', title: '旧账号标题', url: 'https://fixture.example/absent-renamed' });
  const removed = await a.api.create({ parentId: '40', title: '待删除账号条目', url: 'https://fixture.example/absent-deleted' });
  await start(a); await start(b);
  await a.engine.setEnabled(false);
  a.api.tree[0].children = a.api.tree[0].children.filter(root => root.id !== '40');
  await b.api.update(b.api.find('1').children.find(node => node.url === renamed.url).id, { title: '新账号标题' });
  await b.api.remove(b.api.find('1').children.find(node => node.url === removed.url).id);
  await b.engine.run();

  const preview = await a.engine.previewOverwrite({ direction });
  assert.equal(preview.workspacePlan.total, 0);
  assert.equal(preview.plan.total, 0);
  assert.equal((await a.engine.executeOverwrite({ direction, consentKey: preview.key })).status.phase, 'paused');
  await b.engine.run();
  assert.deepEqual(b.api.find('1').children.map(({ title, url }) => ({ title, url })),
    [{ title: '新账号标题', url: renamed.url }]);
});

for (const direction of ['push', 'pull']) test(`单向覆盖（${direction}）后旧草稿仅在账号根重新可见时参与同步`, async () => {
  const shared = new MemoryExchange(), a = participant(shared), b = participant(shared, 'Edge');
  const root = { id: '40', parentId: '0', title: '账号收藏栏', folderType: 'bookmarks-bar', syncing: true, children: [] };
  a.api.tree[0].children.push(root);
  const url = 'https://fixture.example/account-draft';
  const item = await a.api.create({ parentId: root.id, title: '共同历史标题', url });
  await start(a); await start(b);
  const bItem = b.api.find('1').children.find(node => node.url === url);
  await b.api.update(bItem.id, { title: '最新共享标题' });
  await b.engine.run();

  await new Promise(resolve => setTimeout(resolve, 10));
  await a.api.update(item.id, { title: '本地待发布草稿' });
  await a.engine.exportBackup();
  a.api.tree[0].children = a.api.tree[0].children.filter(node => node.id !== root.id);
  const preview = await a.engine.previewOverwrite({ direction });
  assert.equal(preview.workspacePlan.total, 0);
  assert.equal((await a.engine.executeOverwrite({ direction, consentKey: preview.key })).status.phase, 'ready');
  await settle(a, b);
  assert.equal(b.api.find(bItem.id).title, '最新共享标题');
  assert.ok(!JSON.stringify([...shared.files.values()]).includes('本地待发布草稿'));

  a.api.tree[0].children.push(root);
  await settle(a, b);
  assert.equal(b.api.find(bItem.id).title, '本地待发布草稿');
});
