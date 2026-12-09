import { ROOTS, changeFields, digest, materialize, values } from './model.js';
import { childrenInFolder, mergeChildOrder, sameOrder, sameRelativeOrder } from './sibling-order.js';

function signature(parent, kind, title, url) {
  return JSON.stringify([parent, kind, title, url]);
}

// Upgrade older state from the last observed roots, keeping virtual roots out.
export function knownPhysicalRoots(state) {
  return state.nativeRoots ?? Object.fromEntries(ROOTS.map(role => {
    const root = state.observed?.[role];
    return [role, (root?.nativeIds || []).filter(id => !root.virtualNativeIds?.includes(id))];
  }));
}

// Preserve valid browser identities and record changes outside the current replay.
export async function captureLocal(state, snapshot, now = Date.now()) {
  refreshExcludedFolders(state, snapshot);
  const previous = state.observed;
  const pending = state.pendingApply;
  const bindings = {};
  const occupied = new Set([...ROOTS, ...(state.config.excludedRecordIds || [])]);
  const local = {};
  const initial = previous === null;
  const empty = Object.keys(state.records).length === 0;
  const initialOrder = initial && !empty ? materialize(state).children : null;
  const candidates = new Map();
  for (const [id, record] of Object.entries(state.records)) {
    if (ROOTS.includes(id)) continue;
    const node = values(record);
    const key = signature(node.parent, node.kind, node.title, node.url);
    if (!candidates.has(key)) candidates.set(key, []);
    candidates.get(key).push(id);
  }
  for (const ids of candidates.values()) ids.sort();
  const occurrences = new Map();

  // A new duplicate may appear before its still-bound original in the tree.
  // Reserve all valid native bindings before matching any item by content.
  const reserved = new Map();
  const remaining = [...snapshot.roots];
  while (remaining.length) {
    const raw = remaining.pop();
    for (const child of raw.children) remaining.push(child);
    if (raw.root) continue;
    const id = state.bindings[raw.id];
    if (!id || occupied.has(id)) continue;
    const old = previous && Object.hasOwn(previous, id) ? previous[id] : undefined;
    const recycledId = old?.nativeId === raw.id && old.dateAdded > 0 && raw.dateAdded > 0 &&
      old.dateAdded !== raw.dateAdded && (old.title !== raw.title || old.url !== raw.url);
    if (!Object.hasOwn(state.records, id) || state.records[id].kind.value !== raw.kind || recycledId) continue;
    reserved.set(raw.id, id);
    occupied.add(id);
  }

  async function visit(raw, parent, rootNativeId) {
    let id = raw.root || reserved.get(raw.id);
    if (!id) {
      const key = signature(parent, raw.kind, raw.title, raw.url);
      const candidate = (candidates.get(key) || []).find(item => {
        if (occupied.has(item)) return false;
        const record = state.records[item];
        return !record.deleted.value || (raw.dateAdded > 0 && raw.dateAdded <= record.deleted.stamp.time);
      });
      if (candidate) id = candidate;
      if (!id && initial && empty) {
        const occurrence = occurrences.get(key) || 0;
        occurrences.set(key, occurrence + 1);
        id = await digest([key, occurrence]);
      }
      id ||= crypto.randomUUID();
      occupied.add(id);
    }
    bindings[raw.id] = id;
    const children = [];
    for (const child of raw.children) children.push(await visit(child, id, rootNativeId));
    if (ROOTS.includes(id)) {
      const root = local[id] ||= { nativeIds: [], virtualNativeIds: [], kind: 'folder', children: [] };
      root.nativeIds.push(raw.id);
      if (raw.virtual) root.virtualNativeIds.push(raw.id);
      root.children.push(...children);
      return id;
    }
    local[id] = {
      nativeId: raw.id, rootNativeId, dateAdded: raw.dateAdded, kind: raw.kind, title: raw.title, url: raw.url,
      parent, children,
    };
    return id;
  }

  for (const root of snapshot.roots) await visit(root, root.root, root.id);
  // A disappearing cloud/account root is not evidence that its children were deleted.
  const availableRoots = new Set(snapshot.roots.map(root => root.id));
  const previousVirtualRoots = new Set(ROOTS.flatMap(id => previous?.[id]?.virtualNativeIds || []));
  const held = new Set();
  if (previous) {
    for (const [id, node] of Object.entries(previous)) {
      if (!ROOTS.includes(id) && !Object.hasOwn(local, id) && !availableRoots.has(node.rootNativeId) && !previousVirtualRoots.has(node.rootNativeId)) {
        local[id] = node;
        bindings[node.nativeId] = id;
        held.add(id);
      }
    }
  }
  // Retain unavailable account roots' ordering as well as their nodes. Fill
  // the available slots with the actual visible order, preserving local edits.
  for (const role of ROOTS) {
    const heldChildren = new Set([...held].filter(id => local[id].parent === role));
    if (!heldChildren.size) continue;
    const root = local[role] ||= { nativeIds: [], virtualNativeIds: [], kind: 'folder', children: [] };
    const visible = root.children;
    const present = new Set(visible);
    let index = 0;
    root.children = (previous[role]?.children || []).flatMap(id =>
      heldChildren.has(id) ? [id] : present.has(id) ? [visible[index++]] : []);
    root.children.push(...visible.slice(index));
  }
  const expected = pending ? materialize({ records: pending.records }) : null;
  function captureChildren(id, node, old) {
    const savedOrder = state.records[id]?.children?.value;
    if (!savedOrder) return node.children;
    // Keep the shared order for existing entries and place new local entries
    // using their observed neighbors (also when the shared folder was empty).
    if (initialOrder) {
      let order = initialOrder[id] || savedOrder;
      for (const nativeId of node.nativeIds || [node.nativeId]) {
        order = mergeChildOrder(order, childrenInFolder(local, id, nativeId));
      }
      return order;
    }
    if (!old) return undefined;
    return captureFolderOrder(state, id, local, previous, expected?.children[id] || [], pending);
  }

  for (const [id, node] of Object.entries(local)) {
    const old = previous && Object.hasOwn(previous, id) ? previous[id] : undefined;
    if (ROOTS.includes(id)) {
      const children = captureChildren(id, node, old);
      if (children) {
        if (!old) {
          for (const nativeId of node.nativeIds) {
            const order = childrenInFolder(local, id, nativeId);
            if (order.some(child => !Object.hasOwn(state.records, child))) {
              rememberRootOrder(state, id, node, nativeId, order);
            }
          }
        }
        changeFields(state, id, { children }, now);
      }
      continue;
    }
    const record = Object.hasOwn(state.records, id) ? state.records[id] : undefined;
    if (!record) {
      changeFields(state, id, {
        kind: node.kind, title: node.title, url: node.url, parent: node.parent,
        children: node.children, deleted: false,
      }, now);
      continue;
    }
    const updates = {};
    // Rebound IDs already describe existing records. Only observed changes
    // outside the applied target are new title, URL or parent edits.
    if (old) {
      for (const field of ['title', 'url', 'parent']) {
        if (old[field] !== node[field] && expected?.nodes[id]?.[field] !== node[field]) updates[field] = node[field];
      }
    }
    if (node.kind === 'folder') {
      const children = captureChildren(id, node, old);
      if (children) updates.children = children;
    }
    changeFields(state, id, updates, now);
  }
  if (previous) {
    for (const [id, old] of Object.entries(previous)) {
      if (ROOTS.includes(id) || Object.hasOwn(local, id) || !Object.hasOwn(state.records, id)) continue;
      // Deletions executed by an interrupted apply are not a new local operation.
      if (!expected || Object.hasOwn(expected.nodes, id)) changeFields(state, id, { deleted: true }, now);
    }
  }
  state.bindings = bindings;
  for (const [nativeId, draft] of Object.entries(state.rootOrderDrafts || {})) {
    if (!availableRoots.has(nativeId)) draft.held = true;
  }
  // Keep absent physical roots in the inventory even if they were empty.
  const knownRoots = knownPhysicalRoots(state);
  state.nativeRoots = Object.fromEntries(ROOTS.map(role => [
    role, [...knownRoots[role].filter(id => !availableRoots.has(id)),
      ...(local[role]?.nativeIds || []).filter(id => !local[role].virtualNativeIds.includes(id))],
  ]));
  state.observed = local;
  return local;
}

// Track private native items from the same snapshot used to capture public edits.
export function refreshExcludedFolders(state, snapshot, { deferIdentities = false } = {}) {
  const requested = snapshot.excludedNativeIds;
  const previous = new Map((state.config.excludedFolders || []).map(entry => [entry.nativeId, entry]));
  if (!requested || (!requested.length && !previous.size)) return;

  const native = new Map();
  const index = (nodes, rootNativeId) => {
    for (const node of writableChildren(nodes)) {
      native.set(node.id, { node, rootNativeId });
      index(node.children, rootNativeId);
    }
  };
  const physicalRoots = new Set(snapshot.roots.filter(root => !root.virtual).map(root => root.id));
  for (const root of writableChildren(snapshot.tree?.[0]?.children)) {
    if (snapshot.scope === 'folder' || physicalRoots.has(root.id)) index(root.children, root.id);
  }
  const selected = requested.filter(nativeId => {
    const folder = native.get(nativeId)?.node;
    return folder ? folder.url === undefined && !ROOTS.includes(state.bindings[nativeId]) : previous.has(nativeId);
  });
  if (deferIdentities) {
    // During first-join preview the workspace records haven't been merged into
    // local state. Keep the cached identities for the first real capture.
    for (const nativeId of selected) {
      if (!previous.has(nativeId)) {
        previous.set(nativeId, { nativeId, title: native.get(nativeId).node.title || '未命名文件夹' });
      }
    }
    state.config.excludedNativeIds = selected;
    state.config.excludedFolders = [...previous.values()];
    return;
  }

  const prior = new Map();
  const legacy = new Set([...previous.values()].filter(entry =>
    entry.recordId && (entry.legacy || !entry.detachedRecords)).map(entry => entry.nativeId));
  for (const entry of previous.values()) {
    for (const binding of entry.detachedRecords || []) prior.set(binding[0], binding);
  }
  if (legacy.size) {
    const logicalChildren = new Map();
    for (const [id, record] of Object.entries(state.records)) {
      if (ROOTS.includes(id) || record.deleted.value) continue;
      const parent = record.parent.value;
      if (!logicalChildren.has(parent)) logicalChildren.set(parent, []);
      logicalChildren.get(parent).push(id);
    }
    for (const nativeId of legacy) {
      const { recordId } = previous.get(nativeId);
      if (!prior.has(nativeId)) prior.set(nativeId, [nativeId, recordId]);
      matchLegacyExclusions(native.get(nativeId)?.node, recordId, state.records, logicalChildren, prior);
    }
    const requestedIds = new Set(selected);
    for (const nativeId of selected) {
      if (prior.has(nativeId) || Object.hasOwn(state.bindings, nativeId)) continue;
      const item = native.get(nativeId)?.node;
      if (!item || item.url !== undefined) continue;
      for (let parentId = item.parentId; parentId; parentId = native.get(parentId)?.node.parentId) {
        if (legacy.has(parentId) && !requestedIds.has(parentId)) {
          throw Object.assign(new Error('旧排除目录中的子目录无法唯一匹配，已保留原排除范围。'),
            { code: 'exclude-identity-unknown' });
        }
      }
    }
  }

  const hiddenNativeIds = new Set();
  const detachedIds = new Set();
  const next = [];
  function exclude(node, detached) {
    hiddenNativeIds.add(node.id);
    const bound = Object.hasOwn(state.bindings, node.id) ? state.bindings[node.id] : undefined;
    const id = bound || prior.get(node.id)?.[1];
    const saved = id && Object.hasOwn(state.observed || {}, id) ? state.observed[id] : prior.get(node.id)?.[2];
    if (compatibleBinding(state.records, node, id, saved)) {
      const binding = [node.id, id, saved];
      detached.set(node.id, binding);
      prior.set(node.id, binding);
      detachedIds.add(id);
      delete state.bindings[node.id];
    }
    for (const child of writableChildren(node.children)) exclude(child, detached);
  }
  for (const nativeId of selected) {
    const old = previous.get(nativeId);
    const folder = native.get(nativeId)?.node;
    const detached = new Map();
    for (const pair of old?.detachedRecords || (old?.recordId ? [[nativeId, old.recordId]] : [])) {
      if (!native.has(pair[0])) {
        detached.set(pair[0], pair);
        detachedIds.add(pair[1]);
      }
    }
    if (folder) exclude(folder, detached);
    next.push({ nativeId, recordId: detached.get(nativeId)?.[1] || null,
      title: folder ? (folder.title || '未命名文件夹') : old.title, detachedRecords: [...detached.values()],
      ...(legacy.has(nativeId) && { legacy: true }) });
  }

  // Return visible items to their previous identities. The saved baseline
  // distinguishes local edits made while private from newer remote values.
  const scopeRoot = snapshot.scopeFolderId;
  for (const [nativeId, id, saved] of prior.values()) {
    const item = native.get(nativeId);
    if (!item || hiddenNativeIds.has(nativeId) || detachedIds.has(id) ||
      !compatibleBinding(state.records, item.node, id, saved)) continue;
    if (scopeRoot && !insideFolder(native, item.node, scopeRoot)) continue;
    state.bindings[nativeId] = id;
    if (state.observed && !Object.hasOwn(state.observed, id)) {
      state.observed[id] = saved || { ...values(state.records[id]), nativeId, rootNativeId: item.rootNativeId,
        dateAdded: item.node.dateAdded || 0 };
    }
  }
  if (state.observed && detachedIds.size) {
    for (const id of detachedIds) delete state.observed[id];
    for (const node of Object.values(state.observed)) {
      if (node.children.length) node.children = node.children.filter(id => !detachedIds.has(id));
    }
  }
  state.config.excludedFolders = next;
  state.config.excludedNativeIds = next.map(entry => entry.nativeId);
  state.config.excludedRecordIds = [...detachedIds];
}

function insideFolder(native, node, rootId) {
  for (let parent = node.parentId; parent; parent = native.get(parent)?.node.parentId) {
    if (parent === rootId) return true;
  }
  return false;
}

function writableChildren(nodes) {
  return (nodes || []).filter(node => !node.unmodifiable && node.folderType !== 'managed');
}

function compatibleBinding(records, node, id, saved) {
  return id && !ROOTS.includes(id) && Object.hasOwn(records, id) &&
    records[id].kind.value === (node.url === undefined ? 'folder' : 'bookmark') &&
    (!saved?.dateAdded || !node.dateAdded || saved.dateAdded === node.dateAdded);
}

// Older configurations recorded only the excluded folder ID. Recover exact,
// unique child matches under the same known parent without guessing duplicates.
function matchLegacyExclusions(folder, parentId, records, logicalChildren, prior) {
  const logical = new Map();
  for (const id of logicalChildren.get(parentId) || []) {
    const { title, url } = values(records[id]);
    const key = JSON.stringify([title, url]);
    logical.set(key, logical.has(key) ? null : id);
  }
  const local = new Map();
  for (const node of writableChildren(folder?.children)) {
    const key = JSON.stringify([node.title, node.url ?? null]);
    local.set(key, local.has(key) ? null : node);
  }
  for (const [key, node] of local) {
    const id = logical.get(key);
    if (!node || !id || prior.has(node.id)) continue;
    prior.set(node.id, [node.id, id]);
    if (node.url === undefined) matchLegacyExclusions(node, id, records, logicalChildren, prior);
  }
}

// Update only the slots a changed physical folder can observe. The order in
// which the browser happens to enumerate its local/account roots is irrelevant.
function captureFolderOrder(state, id, local, previous, desired, pending) {
  const node = local[id];
  const savedOrder = state.records[id].children.value;
  let order;
  for (const nativeId of node.nativeIds || [node.nativeId]) {
    const children = childrenInFolder(local, id, nativeId);
    const prior = childrenInFolder(previous, id, nativeId);
    if (sameOrder(children, prior)) continue;
    // An ordinary folder exposes its entire local order in one list.
    if (!pending && !node.nativeIds) return children;
    order ??= pending ? mergeChildOrder(savedOrder, desired) : savedOrder;
    const replayed = pending && matchesApplyOrder(children, prior, desired, local, nativeId, pending);
    if (node.nativeIds && !replayed) rememberRootOrder(state, id, node, nativeId, children);
    order = mergeChildOrder(order, children, !replayed);
  }
  if (!order || pending) return order;
  const present = new Set(node.children);
  const departed = new Set(previous[id].children.filter(child => !present.has(child)));
  return order.filter(child => !departed.has(child));
}

// Retain the native edit if its physical root disappears before publication.
function rememberRootOrder(state, role, root, nativeId, children) {
  if (root.virtualNativeIds.includes(nativeId)) return;
  const drafts = state.rootOrderDrafts ||= Object.create(null);
  drafts[nativeId] = { role, children, held: !!drafts[nativeId]?.held };
}

// Recognize the target, either side of the last native move, or appends that
// precede the first reorder. A distinguishable user sort wins over replay.
function matchesApplyOrder(children, prior, desired, local, nativeId, pending) {
  if (sameRelativeOrder(children, desired)) return true;
  const checkpoint = pending.reorders?.[nativeId];
  if (checkpoint) {
    const nativeOrder = children.map(child => local[child].nativeId);
    return sameRelativeOrder(nativeOrder, checkpoint.after) ||
      (checkpoint.before && sameRelativeOrder(nativeOrder, checkpoint.before));
  }
  const priorIds = new Set(prior);
  const desiredIds = new Set(desired);
  const appended = children.filter(child => desiredIds.has(child) && !priorIds.has(child));
  const created = pending.createdChildren?.[nativeId];
  return sameRelativeOrder(children, prior.concat(appended)) &&
    (!created || sameRelativeOrder(appended, created));
}
