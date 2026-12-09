import { ROOTS, changeFields, materialize } from './model.js';
import { knownPhysicalRoots } from './capture.js';
import { childrenInFolder, mergeChildOrder, sameOrder, sameRelativeOrder } from './sibling-order.js';

const ROOT_NAMES = { 'root:toolbar': '收藏栏', 'root:other': '其他收藏夹', 'root:mobile': '移动设备书签' };
const ROOT_TYPES = { 'root:toolbar': 'bookmarks-bar', 'root:other': 'other', 'root:mobile': 'mobile' };
const VIRTUAL_ROOT_STAGE = /^BookMarkSync · ([a-f0-9-]{36}) · (root:(?:toolbar|other|mobile))$/;

// Project the shared tree onto writable native folders and apply it in small steps.
export class BrowserBookmarks {
  constructor(api) { this.api = api; }

  // A workspace switch recognizes temporary virtual roots from the old checkpoint.
  async read(bindings = {}, applyId, { stagedBindingsOnly = false, scope = 'full', scopeFolderId = null, excludedNativeIds = [] } = {}) {
    const tree = await this.api.getTree();
    const roots = [];
    let ignored = 0;
    const excludedSet = new Set(excludedNativeIds || []);
    function convert(node, root) {
      if (isManaged(node)) {
        ignored++;
        return null;
      }
      const staged = !root && node.url === undefined ? VIRTUAL_ROOT_STAGE.exec(node.title) : null;
      const boundRole = bindings[node.id];
      let virtualRoot = ROOTS.includes(boundRole) && (!stagedBindingsOnly || staged?.[2] === boundRole)
        ? boundRole : null;
      if (!virtualRoot && staged && staged[1] === applyId) virtualRoot = staged[2];
      if (!root && !virtualRoot && node.url === undefined && excludedSet.has(node.id)) {
        ignored++;
        return null;
      }
      if (virtualRoot && !root) {
        const virtual = convert(node, virtualRoot);
        virtual.virtual = true;
        if (staged?.[2] === virtualRoot) {
          virtual.staged = true;
          virtual.title = ROOT_NAMES[virtualRoot];
        }
        roots.push(virtual);
        return null;
      }
      return {
        id: node.id, parentId: node.parentId, root: root || null, kind: node.url === undefined ? 'folder' : 'bookmark',
        title: node.title, url: node.url ?? null, dateAdded: node.dateAdded || 0,
        syncing: Boolean(node.syncing), children: (node.children || []).map(child => convert(child)).filter(Boolean),
      };
    }
    const browserRoots = tree[0]?.children;
    if (!browserRoots?.length) throw new Error('浏览器暂时没有返回书签根目录，稍后重试。');
    if (scope === 'folder') {
      const target = scopeFolderId ? findWritableFolder(browserRoots, scopeFolderId) : null;
      if (!target) {
        throw Object.assign(new Error('绑定的同步文件夹不存在或已被移除，同步已暂停。请在设置页重新选择同步文件夹，本地与工作区书签均已保留。'),
          { code: 'scope-folder-missing' });
      }
      if (excludedSet.size && !findWritableFolder(browserRoots, scopeFolderId, 0, excludedSet)) {
        throw Object.assign(new Error('该文件夹位于本地排除范围内，请选择其他同步文件夹。'),
          { code: 'scope-folder-excluded' });
      }
      roots.push(convert(target, 'root:toolbar'));
      return { roots: roots.filter(Boolean), ignored, tree, scope: 'folder', scopeFolderId, excludedNativeIds };
    }
    for (const [index, node] of browserRoots.entries()) {
      const role = rootRole(node, index);
      if (!role || isManaged(node)) { ignored++; continue; }
      roots.push(convert(node, role));
    }
    return { roots: roots.filter(Boolean), ignored, tree, scope: 'full', scopeFolderId: null, excludedNativeIds };
  }

  async listFolders(state = {}) {
    const tree = await this.api.getTree();
    const browserRoots = tree[0]?.children || [];
    const bindings = state.bindings || {};
    const excluded = new Set(state.config?.excludedNativeIds || []);
    const scopeFolderId = state.config?.scopeFolderId || null;
    const folders = [];
    const walk = (nodes, parentPath, root, depth) => {
      for (const node of nodes) {
        if (isManaged(node) || node.url !== undefined) continue;
        if (ROOTS.includes(bindings[node.id])) continue;
        const title = node.title || '未命名文件夹';
        const path = parentPath ? `${parentPath} / ${title}` : title;
        const children = (node.children || []).filter(child => !isManaged(child));
        folders.push({
          id: node.id, title, path, root, depth, childCount: children.length,
          isExcluded: excluded.has(node.id), isScopeTarget: node.id === scopeFolderId,
        });
        walk(children, path, root, depth + 1);
      }
    };
    for (const [index, rootNode] of browserRoots.entries()) {
      const role = rootRole(rootNode, index);
      if (!role || isManaged(rootNode)) continue;
      walk(rootNode.children || [], ROOT_NAMES[role] || rootNode.title || role, role, 0);
    }
    return folders;
  }

  async createScopeFolder(title, parentRole = 'root:toolbar') {
    const tree = await this.api.getTree();
    const browserRoots = tree[0]?.children || [];
    const writable = browserRoots
      .map((node, index) => ({ node, role: rootRole(node, index) }))
      .filter(({ node, role }) => role && !isManaged(node));
    const parent = writable.find(item => item.role === parentRole)?.node ||
      writable.find(item => item.role === 'root:toolbar')?.node ||
      writable.find(item => item.role === 'root:other')?.node ||
      writable[0]?.node;
    if (!parent) throw new Error('没有可写的收藏夹根目录。');
    const cleanTitle = (String(title || '').trim().slice(0, 80)) || 'BookMarkSync 共享';
    const created = await this.api.create({ parentId: parent.id, title: cleanTitle });
    return { id: created.id, title: created.title };
  }

  // Native remove refuses non-empty folders, including a failed setup folder the user has filled.
  async removeEmptyScopeFolder(id) { await this.api.remove(id); }

  // Count membership changes per item and actual reorders per physical folder.
  async plan(state, target) {
    const current = state.observed || {};
    const availableRoots = new Set(ROOTS.flatMap(role => current[role]?.nativeIds || []));
    const unavailable = unavailableNodes(state, target, availableRoots);
    let creates = 0, updates = 0, moves = 0, removes = 0, reorders = 0;
    for (const [id, node] of Object.entries(target.nodes)) {
      if (unavailable.has(id)) continue;
      const actual = Object.hasOwn(current, id) ? current[id] : undefined;
      if (!actual) { creates++; continue; }
      if (actual.title !== node.title || actual.url !== node.url) updates++;
      if (actual.parent !== node.parent) moves++;
    }
    for (const id of Object.keys(current)) {
      if (!ROOTS.includes(id) && !unavailable.has(id) && !Object.hasOwn(target.nodes, id)) removes++;
    }
    for (const [id, ids] of Object.entries(target.children)) {
      const folder = Object.hasOwn(current, id) ? current[id] : undefined;
      if (folder?.kind !== 'folder' || unavailable.has(id)) continue;
      for (const nativeId of folder.nativeIds || [folder.nativeId]) {
        if (!sameRelativeOrder(childrenInFolder(current, id, nativeId), ids)) reorders++;
      }
    }
    return { creates, updates, moves, removes, reorders, total: creates + updates + moves + removes + reorders };
  }

  // Count only entries whose native root is currently available for removal.
  removalScope(state, target) {
    const current = state.observed || {};
    const roots = new Set(ROOTS.flatMap(role => current[role]?.nativeIds || []));
    const excluded = new Set(state.config?.excludedRecordIds || []);
    const eligible = Object.keys(current).filter(id => !ROOTS.includes(id) && !excluded.has(id) && roots.has(current[id].rootNativeId));
    return { baseline: eligible.length, ids: eligible.filter(id => !Object.hasOwn(target.nodes, id)) };
  }

  // Produce a bounded, human-readable list of planned changes for preview UI.
  async describePlan(state, target, limit = 60) {
    const current = state.observed || {};
    const availableRoots = new Set(ROOTS.flatMap(role => current[role]?.nativeIds || []));
    const unavailable = unavailableNodes(state, target, availableRoots);
    const parentTitle = parent => Object.hasOwn(ROOT_NAMES, parent) ? ROOT_NAMES[parent]
      : (Object.hasOwn(target.nodes, parent) && target.nodes[parent].title) ||
        (Object.hasOwn(current, parent) && current[parent].title) || '其他收藏夹';
    const items = [];
    const push = entry => { if (items.length < limit) items.push(entry); };
    for (const [id, node] of Object.entries(target.nodes)) {
      if (unavailable.has(id)) continue;
      const actual = Object.hasOwn(current, id) ? current[id] : undefined;
      if (!actual) {
        push({ op: 'create', kind: node.kind, title: node.title || '未命名', parentTitle: parentTitle(node.parent) });
        continue;
      }
      if (actual.title !== node.title || actual.url !== node.url) {
        push({ op: 'update', kind: node.kind, title: node.title || '未命名', parentTitle: parentTitle(node.parent) });
      }
      if (actual.parent !== node.parent) {
        push({ op: 'move', kind: node.kind, title: node.title || '未命名', parentTitle: parentTitle(node.parent) });
      }
    }
    for (const [id, actual] of Object.entries(current)) {
      if (!ROOTS.includes(id) && !unavailable.has(id) && !Object.hasOwn(target.nodes, id)) {
        push({ op: 'remove', kind: actual.kind, title: actual.title || '未命名', parentTitle: parentTitle(actual.parent) });
      }
    }
    for (const [id, ids] of Object.entries(target.children)) {
      const folder = Object.hasOwn(current, id) ? current[id] : undefined;
      if (folder?.kind !== 'folder' || unavailable.has(id)) continue;
      for (const nativeId of folder.nativeIds || [folder.nativeId]) {
        if (!sameRelativeOrder(childrenInFolder(current, id, nativeId), ids)) {
          push({ op: 'reorder', kind: 'folder', title: parentTitle(id), parentTitle: '' });
        }
      }
    }
    return items;
  }

  // Apply merged changes and checkpoint browser operations needed for recovery.
  async apply(state, target, { saveProgress, saveLateEdits, saveReorders }) {
    const applyId = state.pendingApply.id;
    const readOpts = bookmarkReadOptions(state);
    const snapshot = await this.read(state.bindings, applyId, readOpts);
    const api = this.api;
    async function finalizeVirtualRoot(nativeId, role) {
      // Once the staging title disappears, the durable binding identifies the root.
      if (state.bindings[nativeId] !== role) {
        state.bindings[nativeId] = role;
        await saveProgress({ type: 'bind', id: role, nativeId });
      }
      await api.update(nativeId, { title: ROOT_NAMES[role] });
    }
    const rootMap = new Map();
    for (const root of snapshot.roots) {
      if (root.staged) await finalizeVirtualRoot(root.id, root.root);
      const entries = rootMap.get(root.root) || [];
      entries.push(root);
      rootMap.set(root.root, entries);
    }
    const fallback = rootMap.get('root:other')?.[0] || rootMap.get('root:toolbar')?.[0];
    if (!fallback) throw new Error('没有可写的收藏夹根目录。');
    const native = new Map();
    const nativeParents = new Map();
    function index(node) {
      const id = state.bindings[node.id];
      if (id && !ROOTS.includes(id)) native.set(id, node.id);
      for (const child of node.children) { nativeParents.set(child.id, node.id); index(child); }
    }
    snapshot.roots.forEach(index);
    const availableRoots = new Set(snapshot.roots.map(root => root.id));
    // A known item missing from this newer snapshot was removed after capture.
    // Defer it and its target subtree; the final capture records the deletion.
    const missing = Object.keys(state.observed || {}).filter(id => !ROOTS.includes(id) && !native.has(id));
    const unavailable = unavailableNodes(state, target, availableRoots, missing);
    const restoring = state.pendingApply?.restoreIds ? new Set(state.pendingApply.restoreIds) : null;
    const required = new Set();
    for (const id of restoring || []) {
      let current = id;
      while (Object.hasOwn(target.nodes, current) && !required.has(current) &&
        (restoring.has(current) || !native.has(current))) {
        required.add(current);
        current = target.nodes[current].parent;
      }
    }
    for (const role of ROOTS) {
      if (rootMap.has(role) || !target.children[role]?.some(id => !unavailable.has(id) && (!restoring || required.has(id)))) continue;
      const folder = await api.create({ parentId: fallback.id, title: `BookMarkSync · ${applyId} · ${role}` });
      await finalizeVirtualRoot(folder.id, role);
      rootMap.set(role, [{ ...folder, title: ROOT_NAMES[role], root: role, children: [], syncing: fallback.syncing }]);
    }
    function parentNative(parent, existing) {
      if (!ROOTS.includes(parent)) return native.get(parent);
      const options = rootMap.get(parent) || [fallback];
      // Preserve existing local/account roots; new items prefer a root synced by the browser.
      if (existing && options.some(root => root.id === existing)) return existing;
      return (options.find(root => root.syncing) || options[0]).id;
    }
    const ensured = new Set();
    async function ensureNode(id) {
      if (!Object.hasOwn(target.nodes, id) || unavailable.has(id) || ensured.has(id) || (restoring && !required.has(id))) return;
      const node = target.nodes[id];
      // Final parents are positioned first, even when they already exist. This
      // permits ancestor swaps without intermediate moves that a crash could
      // mistake for a local edit.
      if (!ROOTS.includes(node.parent)) await ensureNode(node.parent);
      let nativeId = native.get(id);
      if (!nativeId) {
        const parentId = parentNative(node.parent);
        const created = await api.create({ parentId, title: node.title,
          ...(node.kind === 'bookmark' ? { url: node.url } : {}) });
        nativeId = created.id;
        native.set(id, nativeId);
        state.bindings[nativeId] = id;
        nativeParents.set(nativeId, parentId);
        let rootNativeId = parentId;
        while (nativeParents.has(rootNativeId)) rootNativeId = nativeParents.get(rootNativeId);
        // A durable acknowledgement lets the next capture distinguish edits
        // or deletion of a newly created item from an unfinished replay.
        const observed = { nativeId, rootNativeId, dateAdded: created.dateAdded || 0,
          kind: node.kind, title: node.title, url: node.url, parent: node.parent, children: [] };
        state.observed[id] = observed;
        // Keep sibling creation order so recovery can detect a later user sort.
        const arrivals = state.pendingApply.createdChildren ||= {};
        (arrivals[parentId] ||= []).push(id);
        await saveProgress({ type: 'create', id, nativeId, parentId, observed });
      }
      const [actual] = await api.get(nativeId);
      const old = Object.hasOwn(state.observed, id) ? state.observed[id] : undefined;
      const update = {};
      // If the browser/cloud changed a field since capture, leave it for the
      // next capture instead of overwriting it with a stale incoming value.
      if (actual.title !== node.title && (!old || actual.title === old.title)) update.title = node.title;
      if (node.kind === 'bookmark' && actual.url !== node.url && (!old || actual.url === old.url)) update.url = node.url;
      if (Object.keys(update).length) await api.update(nativeId, update);
      const parentId = parentNative(node.parent, actual.parentId);
      const currentParent = state.bindings[actual.parentId];
      if (actual.parentId !== parentId && (!old || currentParent === old.parent)) {
        await api.move(nativeId, { parentId });
        nativeParents.set(nativeId, parentId);
      }
      ensured.add(id);
    }
    for (const id of restoring || Object.keys(target.nodes)) await ensureNode(id);
    // Move surviving children out before deleting a parent. Never removeTree:
    // a cloud/user insertion during this pass must not be deleted as collateral.
    const stale = [...native.keys()].filter(id => (!restoring || restoring.has(id)) && !Object.hasOwn(target.nodes, id));
    async function preserveLateEdits(id, actual) {
      const old = Object.hasOwn(state.observed, id) ? state.observed[id] : undefined;
      if (!old) return;
      const updates = {};
      if (actual.title !== old.title) updates.title = actual.title;
      if (actual.url !== undefined && actual.url !== old.url) updates.url = actual.url;
      const parent = state.bindings[actual.parentId];
      if (parent && parent !== old.parent) updates.parent = parent;
      if (!Object.keys(updates).length) return;
      changeFields(state, id, updates);
      await saveLateEdits();
    }
    for (const id of stale.filter(id => state.records[id]?.kind?.value === 'bookmark')) {
      const [actual] = await this.api.get(native.get(id));
      await preserveLateEdits(id, actual);
      const nativeId = native.get(id);
      await this.api.remove(nativeId);
      delete state.bindings[nativeId];
      native.delete(id);
      await saveProgress({ type: 'remove', nativeId });
    }
    let remaining = stale.filter(id => native.has(id));
    const scopedDestination = restoring && (snapshot.roots.find(root => !root.virtual && root.root === 'root:other') ||
      snapshot.roots.find(root => !root.virtual));
    while (remaining.length) {
      let removed = false;
      for (const id of remaining) {
        let children = await this.api.getChildren(native.get(id));
        if (scopedDestination && children.length) {
          // Removing one folder preserves the children that were not selected for deletion.
          for (const child of children) await api.move(child.id, { parentId: scopedDestination.id });
          children = await api.getChildren(native.get(id));
        }
        if (children.length) continue;
        const [actual] = await this.api.get(native.get(id));
        await preserveLateEdits(id, actual);
        const nativeId = native.get(id);
        await this.api.remove(nativeId);
        delete state.bindings[nativeId];
        native.delete(id);
        removed = true;
        await saveProgress({ type: 'remove', nativeId });
      }
      remaining = remaining.filter(id => native.has(id));
      if (!removed) break;
    }
    // A scoped recovery applies only the selected records. Normal sync owns shared ordering.
    if (restoring) return this.read(state.bindings, applyId, readOpts);
    for (const [parent, ids] of Object.entries(target.children)) {
      const parents = ROOTS.includes(parent) ? (rootMap.get(parent) || []).map(root => root.id) : [native.get(parent)].filter(Boolean);
      for (const parentId of parents) {
        const children = await this.api.getChildren(parentId);
        // Compare only children that belonged to this physical parent before
        // apply. Our creates and cross-parent moves do not constitute a sort.
        const previous = childrenInFolder(state.observed, parent, parentId);
        const current = children.map(child => state.bindings[child.id]);
        if (!sameRelativeOrder(current, previous)) continue;
        const actualIds = new Set(children.map(child => child.id));
        const desired = ids.map(id => native.get(id)).filter(id => actualIds.has(id));
        await reorderChildren(this.api, state, parentId, children, desired, saveReorders);
      }
    }
    return this.read(state.bindings, applyId, readOpts);
  }

  // Continue the same isolated folder. Its existing children are the durable
  // progress, including creates that completed before the worker stopped.
  async importTreeToFolder(task, saveContainer) {
    const stagingTitle = 'BookMarkSync · ' + task.id;
    let container;
    if (task.containerId) {
      [container] = await this.api.get(task.containerId);
    } else {
      const children = await this.api.getChildren(task.parentId);
      container = children.find(node => node.url === undefined && node.title === stagingTitle) ||
        await this.api.create({ parentId: task.parentId, title: stagingTitle });
      await saveContainer(container.id);
    }
    const finishedTitle = container.title === task.title;
    if ((!finishedTitle && container.title !== stagingTitle) || container.url !== undefined) throw folderImportChanged();

    const addChildren = async (nodes, parentId) => {
      const existing = await this.api.getChildren(parentId);
      if (existing.length > nodes.length || (finishedTitle && existing.length !== nodes.length)) throw folderImportChanged();
      for (const [index, node] of nodes.entries()) {
        let actual = existing[index];
        if (actual) {
          if (actual.title !== node.title || !sameBookmarkUrl(actual.url, node.url)) {
            throw folderImportChanged();
          }
        } else {
          actual = await this.api.create({ parentId, title: node.title,
            ...(node.url === undefined ? {} : { url: node.url }) });
        }
        if (node.children) await addChildren(node.children, actual.id);
      }
    };
    await addChildren(task.children, container.id);
    if (!finishedTitle) await this.api.update(container.id, { title: task.title });
  }
}

export function sameBookmarkUrl(left, right) {
  return left === right || (left !== undefined && right !== undefined &&
    URL.canParse(left) && URL.canParse(right) && new URL(left).href === new URL(right).href);
}

function folderImportChanged() {
  return new Error('未完成的恢复目录已变化。请核对书签，或放弃本次导入。');
}

// Verify the final native tree before the same snapshot can be captured.
export function verifyFolderImport(snapshot, task) {
  const parent = snapshot.tree[0].children.find(node => node.id === task.parentId && !isManaged(node));
  const container = parent?.children?.find(node => node.id === task.containerId);
  const matches = (actual, expected) => {
    if (!actual || isManaged(actual) || actual.title !== expected.title ||
      !sameBookmarkUrl(actual.url, expected.url)) return false;
    if (!expected.children) return !actual.children?.length;
    return actual.children?.length === expected.children.length &&
      expected.children.every((child, index) => matches(actual.children[index], child));
  };
  if (!matches(container, { title: task.title, children: task.children })) throw folderImportChanged();
}

// Use the same normalized folder plan for the preview and resumable import.
export function folderImportPlan(tree) {
  const childrenFor = nodes => nodes.filter(node => !isManaged(node)).map(node => {
    if (node.url === undefined || node.url === null) {
      return { title: node.title || '未命名文件夹', children: childrenFor(node.children || []) };
    }
    return { title: node.title || '', url: node.url };
  });
  return (tree[0]?.children || []).flatMap((root, index) => {
    if (isManaged(root)) return [];
    const children = childrenFor(root.children || []);
    if (!children.length) return [];
    const label = ROOT_NAMES[rootRole(root, index)] || root.title || '目录 ' + (index + 1);
    return [{ title: label, children }];
  });
}

export function backupRootMappings(snapshot) {
  return snapshot.roots.filter(root => root.virtual).map(root => ({ id: root.id, role: root.root }));
}

// Keep the native backup layout while excluding branches the extension cannot restore.
export function writableBackupTree({ tree, roots, scope, scopeFolderId }, { excludedNativeIds = [] } = {}) {
  const excludedSet = new Set(excludedNativeIds || []);
  const stagedTitles = new Map(roots.filter(root => root.staged).map(root => [root.id, root.title]));
  function copyWritable(node, isRoot = false) {
    if (isManaged(node)) return null;
    if (!isRoot && excludedSet.has(node.id)) return null;
    if (!node.children) return node;
    return { ...node, title: stagedTitles.get(node.id) ?? node.title, children: node.children.map(child => copyWritable(child)).filter(Boolean) };
  }
  if (scope === 'folder') {
    const folder = scopeFolderId ? findWritableFolder(tree[0]?.children || [], scopeFolderId) : null;
    if (!folder) throw new Error('没有可写的收藏夹根目录。');
    return [{ ...tree[0], children: [{ ...copyWritable(folder, true), folderType: 'bookmarks-bar' }] }];
  }
  const physicalRoots = new Map(roots.filter(root => !root.virtual).map(root => [root.id, root.root]));
  const children = tree[0].children.filter(node => physicalRoots.has(node.id));
  if (!children.length) throw new Error('没有可写的收藏夹根目录。');
  return [{ ...tree[0], children: children.map(node => ({
    ...copyWritable(node, true),
    // Older browsers may identify a role by position. Preserve it after filtering roots.
    folderType: node.folderType || ROOT_TYPES[physicalRoots.get(node.id)],
  })) }];
}

// Store record identities for visible items whose native bindings still agree.
export function backupRecordIds(state, snapshot) {
  const ids = [];
  const visit = node => {
    const id = Object.hasOwn(state.bindings, node.id) && state.bindings[node.id];
    const current = id && Object.hasOwn(state.observed || {}, id) && state.observed[id];
    if (!node.root && current && current.nativeId === node.id && current.kind === node.kind &&
      current.dateAdded === node.dateAdded) ids.push([node.id, id]);
    node.children.forEach(visit);
  };
  snapshot.roots.forEach(visit);
  return ids;
}

// Match captureLocal's treatment of absent account roots, deleted virtual roots, and local exclusions.
export function backupCoverage(state, snapshot) {
  const visible = new Set(snapshot.roots.map(root => root.id));
  const virtual = new Set(ROOTS.flatMap(role => state.observed?.[role]?.virtualNativeIds || []));
  const unavailableSet = new Set(Object.entries(state.observed || {}).flatMap(([id, node]) =>
    !ROOTS.includes(id) && !visible.has(node.rootNativeId) && !virtual.has(node.rootNativeId) ? [id] : []));
  for (const id of state.config?.excludedRecordIds || []) {
    if (!ROOTS.includes(id) && Object.hasOwn(state.records || {}, id) && !state.records[id].deleted?.value) {
      unavailableSet.add(id);
    }
  }
  const unavailableIds = [...unavailableSet];
  const inventory = knownPhysicalRoots(state);
  const incompleteRoles = ROOTS.filter(role => inventory[role].some(id => !visible.has(id)));
  for (const id of unavailableIds) {
    const parent = state.observed?.[id]?.parent;
    if (ROOTS.includes(parent) && !incompleteRoles.includes(parent)) incompleteRoles.push(parent);
  }
  return { workspace: state.config.workspace?.id || null,
    roots: snapshot.roots.filter(root => !root.virtual).map(root => root.id).sort(),
    unavailableIds: unavailableIds.sort(), incompleteRoles: incompleteRoles.sort() };
}

// Restore known record identities first, then match older backups by content.
export function projectBackupTree({ tree, virtualRoots, sourceActor, coverage, recordIds }, state, snapshot) {
  const knownVirtual = new Map(backupRootMappings(snapshot).map(({ id, role }) => [id, role]));
  const mappings = new Map((virtualRoots || []).map(({ id, role }) => [id, role]));
  const browserRoots = tree[0]?.children || [];
  const represented = new Set(browserRoots.flatMap((root, index) => !isManaged(root) ? [rootRole(root, index)] : []));
  const ambiguous = () => Object.assign(new Error('无法可靠识别快照中的收藏夹根目录，请导入到独立恢复文件夹。'),
    { code: 'backup-root-mapping' });
  const uncertainExclusion = () => Object.assign(new Error('无法可靠识别此备份中的本地排除目录，整树回滚已停止。'),
    { code: 'backup-exclusion-mapping' });
  const scope = backupExclusionScope(state.config, snapshot, coverage?.workspace);
  const backupIdentities = new Map(recordIds);
  if (scope && !coverage?.workspace && sourceActor !== state.actor) throw uncertainExclusion();
  if (scope?.foreign && (!scope.knownRoots || !backupIdentities.size)) throw uncertainExclusion();
  const live = materialize(state);
  if ((coverage?.unavailableIds.length || coverage?.incompleteRoles?.length) &&
    coverage.workspace !== state.config.workspace.id) throw ambiguous();
  const currentCoverage = backupCoverage(state, snapshot);
  const excluded = new Set(state.config.excludedRecordIds || []);
  const unavailable = new Set([...currentCoverage.unavailableIds, ...(coverage?.unavailableIds || []),
    ...excluded]);
  if (!coverage && sourceActor === state.actor) {
    const physical = new Set(browserRoots.map(root => root.id));
    for (const [id, node] of Object.entries(state.observed || {})) {
      if (Object.hasOwn(live.nodes, id) && !physical.has(node.rootNativeId) && !knownVirtual.has(node.rootNativeId)) unavailable.add(id);
    }
  }
  const identities = coverage?.workspace === state.config.workspace.id ? backupIdentities : new Map();
  const detached = new Map((state.config.excludedFolders || []).flatMap(entry => entry.detachedRecords || [])
    .map(binding => [binding[0], binding]));
  const matchesByNativeId = new Map();
  const reserved = new Set();
  const reserve = (raw, isRoot = false) => {
    if (isManaged(raw)) return;
    if (!isRoot && !mappings.has(raw.id)) {
      let id = identities.get(raw.id);
      if (!id && sourceActor === state.actor && (!coverage || coverage.workspace === state.config.workspace.id)) {
        const binding = detached.get(raw.id);
        const local = (Object.hasOwn(state.bindings, raw.id) && state.bindings[raw.id]) || binding?.[1];
        const old = (local && Object.hasOwn(state.observed || {}, local) && state.observed[local]) || binding?.[2];
        if (old && old.nativeId === raw.id && old.dateAdded > 0 && old.dateAdded === raw.dateAdded) id = local;
      }
      const kind = raw.url === undefined || raw.url === null ? 'folder' : 'bookmark';
      if (id && !ROOTS.includes(id) && Object.hasOwn(state.records, id) && state.records[id].kind.value === kind && !reserved.has(id)) {
        reserved.add(id);
        matchesByNativeId.set(raw.id, id);
      }
    }
    for (const child of raw.children || []) reserve(child);
  };
  for (const root of browserRoots) reserve(root, true);
  const candidates = new Map();
  const normalizedUrl = url => url !== null && URL.canParse(url) ? new URL(url).href : url;
  const signature = (parent, kind, title, url) => JSON.stringify([parent, kind, title, url]);
  for (const [id, record] of Object.entries(state.records || {})) {
    if (ROOTS.includes(id) || reserved.has(id)) continue;
    const key = signature(record.parent.value, record.kind.value, record.title.value, normalizedUrl(record.url.value));
    if (!candidates.has(key)) candidates.set(key, []);
    candidates.get(key).push({ id, deleted: Boolean(record.deleted.value) });
  }
  for (const list of candidates.values()) {
    list.sort((a, b) => Number(a.deleted) - Number(b.deleted) ||
      Number(unavailable.has(a.id)) - Number(unavailable.has(b.id)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  const occupied = new Set(ROOTS);
  const nodes = {};
  const children = Object.fromEntries(ROOTS.map(role => [role, []]));
  const visit = (raw, parent) => {
    if (isManaged(raw)) return null;
    const sourceId = backupIdentities.get(raw.id);
    if (scope?.records.has(sourceId)) return null;
    const kind = raw.url === undefined || raw.url === null ? 'folder' : 'bookmark';
    const title = raw.title || '';
    let role = mappings.get(raw.id);
    if (virtualRoots === undefined && kind === 'folder') {
      const known = knownVirtual.get(raw.id);
      if (known && sourceActor === state.actor) role = known;
      else if (known || ROOTS.some(root => !represented.has(root) && ROOT_NAMES[root] === title)) throw ambiguous();
    }
    if (role) {
      represented.add(role);
      for (const child of raw.children || []) {
        const id = visit(child, role);
        if (id) children[role].push(id);
      }
      return null;
    }
    let url = kind === 'bookmark' ? normalizedUrl(raw.url) : null;
    const key = signature(parent, kind, title, url);
    const matched = (candidates.get(key) || []).find(entry => !occupied.has(entry.id));
    const knownId = matchesByNativeId.get(raw.id);
    if (scope?.foreign && !sourceId) throw uncertainExclusion();
    if (scope && !scope.foreign && !knownId && !matched && !identities.has(raw.id)) throw uncertainExclusion();
    const id = (!occupied.has(knownId) && knownId) || matched?.id || crypto.randomUUID();
    if (excluded.has(id)) return null;
    if (scope && !scope.foreign && scope.nativeIds.has(raw.id) &&
      !Object.hasOwn(state.records, identities.get(raw.id) || '')) throw uncertainExclusion();
    const previousUrl = Object.hasOwn(state.records, id) ? state.records[id].url.value : null;
    if (normalizedUrl(previousUrl) === url) url = previousUrl;
    occupied.add(id);
    nodes[id] = { id, kind, title, url, parent, deleted: false };
    children[id] = [];
    if (kind === 'folder') {
      for (const child of raw.children || []) {
        const childId = visit(child, id);
        if (childId) children[id].push(childId);
      }
    }
    return id;
  };
  for (const [index, root] of browserRoots.entries()) {
    const role = rootRole(root, index);
    if (!role || isManaged(root)) continue;
    for (const child of root.children || []) {
      const childId = visit(child, role);
      if (childId) children[role].push(childId);
    }
  }
  // A peer's new records only identify the logical root. Keep any that the
  // snapshot cannot place in a physical root it actually covered.
  for (const role of new Set([...currentCoverage.incompleteRoles, ...(coverage?.incompleteRoles || [])])) {
    const ids = new Set(live.children[role]);
    for (const id of ids) {
      if (!Object.hasOwn(nodes, id)) unavailable.add(id);
      else for (const child of live.children[id]) ids.add(child);
    }
  }
  // An explicit historical entry can restore an absent account item. A local
  // exclusion continues to protect the same logical record against that history.
  const protectedIds = new Set([...unavailable].filter(id => excluded.has(id) || !Object.hasOwn(nodes, id)));
  retainUncoveredBookmarks(nodes, children, live, unavailable);
  if (ROOTS.some(role => !represented.has(role) && live.children[role].some(id => !Object.hasOwn(nodes, id)))) throw ambiguous();
  if (!coverage && sourceActor !== state.actor && Object.keys(live.nodes).some(id => !Object.hasOwn(nodes, id))) throw ambiguous();
  return { nodes, children, repairs: [], unavailable: protectedIds };
}

// A portable backup uses the source workspace's logical identities. A private
// native folder may have no record at all in the currently connected workspace.
function backupExclusionScope(config, snapshot, sourceWorkspace) {
  const roots = config.excludedNativeIds || [];
  if (!roots.length) return null;
  const nativeIds = new Set(roots);
  function visit(nodes, excluded) {
    for (const node of nodes || []) {
      const hidden = excluded || nativeIds.has(node.id);
      if (hidden) nativeIds.add(node.id);
      visit(node.children, hidden);
    }
  }
  visit(snapshot.tree?.[0]?.children, false);

  const foreign = Boolean(sourceWorkspace && sourceWorkspace !== config.workspace.id);
  if (!foreign) return { foreign, nativeIds, records: new Set(config.excludedRecordIds || []) };
  const history = Object.hasOwn(config.workspaceExclusions || {}, sourceWorkspace)
    ? config.workspaceExclusions[sourceWorkspace] : [];
  const bindings = new Map();
  for (const entry of history) {
    const hidden = nativeIds.has(entry.nativeId);
    if (hidden && entry.recordId) bindings.set(entry.nativeId, entry.recordId);
    for (const [nativeId, id] of entry.detachedRecords || []) {
      if (hidden || nativeIds.has(nativeId)) bindings.set(nativeId, id);
    }
  }
  return { foreign, knownRoots: roots.every(id => bindings.has(id)), records: new Set(bindings.values()) };
}

// Keep descendants added since capture, together with any parents they need.
export function retainUncoveredBookmarks(nodes, children, live, unavailable) {
  const keep = new Set([...unavailable].filter(id => Object.hasOwn(live.nodes, id)));
  for (const id of keep) {
    for (const child of live.children[id]) keep.add(child);
  }
  for (const id of keep) {
    const { parent } = nodes[id] || live.nodes[id];
    if (Object.hasOwn(live.nodes, parent) && !Object.hasOwn(nodes, parent)) keep.add(parent);
  }
  const parents = new Set();
  for (const id of keep) {
    nodes[id] ||= live.nodes[id];
    if (!Object.hasOwn(children, id)) children[id] = [];
    parents.add(nodes[id].parent);
  }
  for (const parent of parents) {
    const retained = new Set(children[parent] || []);
    children[parent] = mergeChildOrder(children[parent] || [],
      (live.children[parent] || []).filter(id => retained.has(id) || (keep.has(id) && nodes[id].parent === parent)));
  }
}

// Save the order on both sides of a move before calling the browser. After an
// interruption, either order is a replay checkpoint for this physical folder.
async function reorderChildren(api, state, parentId, children, desired, saveReorders) {
  const ours = new Set(desired);
  const slots = children.flatMap((child, index) => ours.has(child.id) ? [index] : []);
  let order = children.map(child => child.id);
  const visible = new Set(children.filter(child => !isManaged(child) && !ROOTS.includes(state.bindings[child.id]))
    .map(child => child.id));
  for (const [offset, childId] of desired.entries()) {
    const to = slots[offset];
    if (order[to] === childId) continue;
    const from = order.indexOf(childId);
    const next = order.slice();
    next.splice(from, 1);
    next.splice(to, 0, childId);
    const reorders = state.pendingApply.reorders ||= {};
    const after = next.filter(id => visible.has(id));
    const prior = reorders[parentId];
    reorders[parentId] = { before: order.filter(id => visible.has(id)), after };
    await saveReorders(reorders);
    const current = (await api.getChildren(parentId)).map(child => child.id);
    if (!sameOrder(current, order)) {
      // The folder changed during the checkpoint; leave the new edit in place.
      if (prior) reorders[parentId] = prior;
      else delete reorders[parentId];
      return;
    }
    // Chromium interprets the index before removing the child from this parent.
    await api.move(childId, { parentId, index: to > from ? to + 1 : to });
    reorders[parentId] = { after };
    order = next;
  }
}

function isManaged(node) {
  return Boolean(node.unmodifiable || node.folderType === 'managed');
}

export function bookmarkReadOptions(state) {
  const scope = state?.config?.workspace?.scope === 'folder' ? 'folder' : 'full';
  return {
    scope,
    scopeFolderId: scope === 'folder' ? (state.config.scopeFolderId || null) : null,
    excludedNativeIds: state.config?.excludedNativeIds || [],
  };
}

function findWritableFolder(nodes, targetId, depth = 0, excluded) {
  for (const node of nodes || []) {
    if (isManaged(node) || node.url !== undefined || (depth > 0 && excluded?.has(node.id))) continue;
    if (depth > 0 && node.id === targetId) return node;
    const found = findWritableFolder(node.children, targetId, depth + 1, excluded);
    if (found) return found;
  }
  return null;
}

function unavailableNodes(state, target, availableRoots, missing = []) {
  const unavailable = new Set(Object.entries(state.observed || {})
    .filter(([id, node]) => !ROOTS.includes(id) && !availableRoots.has(node.rootNativeId))
    .map(([id]) => id));
  for (const id of state.config?.excludedRecordIds || []) unavailable.add(id);
  for (const id of missing) unavailable.add(id);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const [id, node] of Object.entries(target.nodes)) {
      if (!unavailable.has(id) && unavailable.has(node.parent)) { unavailable.add(id); expanded = true; }
    }
  }
  return unavailable;
}

function rootRole(node, index) {
  const types = { 'bookmarks-bar': 'root:toolbar', other: 'root:other', mobile: 'root:mobile' };
  if (node.folderType) return types[node.folderType] || null;
  if (node.id === '1') return 'root:toolbar';
  if (node.id === '2') return 'root:other';
  if (node.id === '3') return 'root:mobile';
  return ROOTS[index] || null;
}
