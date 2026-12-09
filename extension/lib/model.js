import { mergeChildOrder, sameOrder } from './sibling-order.js';
import { expandCausality, packCausality, unpackCausality } from './causal-codec.js';
import { causalContext, changeContext, equalContexts, expandContext, isCausalContext, seenSequence } from './causal-context.js';

export const SCHEMA = 1;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const ROOTS = ['root:toolbar', 'root:other', 'root:mobile'];
export const FIELDS = ['kind', 'title', 'url', 'parent', 'children', 'deleted'];
const ID = /^(?:root:(?:toolbar|other|mobile)|[a-zA-Z0-9_-]{8,100})$/;
const validId = value => typeof value === 'string' && ID.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const localContexts = new WeakMap();

export const validBookmarkId = value => validId(value) && !ROOTS.includes(value);

// Use the same URL boundary for exchanged bookmarks and backup snapshots.
export function validBookmarkUrl(value) {
  return typeof value === 'string' && value.length <= 200000 && URL.canParse(value);
}

export function freshState(actor = crypto.randomUUID()) {
  return {
    schema: SCHEMA, actor, clock: { time: 0, tick: 0 }, vector: {}, records: {},
    bindings: {}, observed: null, pendingApply: null, conflicts: [], resolvedConflicts: [], publishedHash: '', publishedSeq: 0,
    config: { enabled: false, intervalSeconds: 30, label: '', workspace: null, workspaceSlug: null },
    status: { phase: 'setup', message: '请选择两端共同使用的本地目录。', lastSync: null },
  };
}

export function stableStringify(value) {
  return JSON.stringify(value, function (_key, item) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
    }
    return item;
  });
}

export async function digest(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(
    typeof value === 'string' ? value : stableStringify(value),
  ));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function compareStamp(a, b) {
  return a.time - b.time || a.tick - b.tick || compareText(a.actor, b.actor) || a.seq - b.seq;
}

// Never use the browser UI locale to order replicated identifiers.
function compareText(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

// Pre-1.1 Profile copies can issue the same stamp for different edits.
function compareRegister(a, b, compared) {
  return compareStamp(a.stamp, b.stamp) ||
    (!sameValue(a.value, b.value) && compareText(stableStringify(a.value), stableStringify(b.value))) ||
    (equalContexts(a.seen, b.seen, compared) ? 0 :
      compareText(stableStringify(expandContext(a.seen)), stableStringify(expandContext(b.seen)))) ||
    compareText(stableStringify(a.orderSeen) || '', stableStringify(b.orderSeen) || '');
}

function sameValue(a, b) {
  return a === b || (Array.isArray(a) && Array.isArray(b) && sameOrder(a, b));
}

// A legacy Profile copy can reuse a version number even if its clock differs.
function versionCollision(a, b) {
  return a.stamp.actor === b.stamp.actor && a.stamp.seq === b.stamp.seq && !sameValue(a.value, b.value);
}

function copyRegister(register) {
  const seen = isCausalContext(register.seen) ? register.seen : causalContext(register.seen);
  const copy = { ...register, seen, stamp: { ...register.stamp }, value: structuredClone(register.value) };
  if (register.versions) copy.versions = register.versions.map(copyRegister);
  return copy;
}

export function snapshotRecords(records) {
  return Object.fromEntries(Object.entries(records).map(([id, record]) => [id,
    Object.fromEntries(Object.entries(record).map(([field, register]) => [field, copyRegister(register)])),
  ]));
}

function nextRegister(state, value, now) {
  const actor = state.editActor || state.actor;
  const time = Math.max(now, state.clock.time);
  const tick = time === state.clock.time ? state.clock.tick + 1 : 0;
  const seq = (Object.hasOwn(state.vector, actor) ? state.vector[actor] : 0) + 1;
  const seen = localContexts.get(state) || causalContext(state.vector);
  state.clock = { time, tick };
  state.vector[actor] = seq;
  localContexts.set(state, changeContext(seen, actor, seq));
  return { value: structuredClone(value), stamp: { time, tick, actor, seq }, seen };
}

// A projected order can replace concurrent versions even when its value matches.
export function changeFields(state, id, values, now = Date.now(), { replaceOrderVersions = false } = {}) {
  if (!Object.hasOwn(state.records, id)) state.records[id] = {};
  const record = state.records[id];
  for (const [field, value] of Object.entries(values)) {
    const previous = record[field];
    if (sameValue(previous?.value, value) && !(replaceOrderVersions && field === 'children' && previous?.versions)) continue;
    const register = nextRegister(state, value, now);
    if (state.editActor && field === 'children' && (ROOTS.includes(id) || record.kind?.value === 'folder')) {
      // Retain the exact legacy orders observed by an edit. Its vector alone
      // cannot distinguish two copies that used the same actor and sequence.
      const bases = previous ? previous.versions || [previous] : [];
      register.orderSeen = [...new Set(bases.flatMap(base => base.orderSeen || [valueFingerprint(base.value)]))].sort();
    }
    record[field] = register;
  }
}

export function values(record) {
  return Object.fromEntries(Object.entries(record).map(([key, register]) => [key, register.value]));
}

function concurrent(a, b) {
  return a.stamp.actor !== b.stamp.actor &&
    (seenSequence(a.seen, b.stamp.actor) || 0) < b.stamp.seq &&
    (seenSequence(b.seen, a.stamp.actor) || 0) < a.stamp.seq;
}

function observesOrder(version, candidate) {
  if ((seenSequence(version.seen, candidate.stamp.actor) || 0) < candidate.stamp.seq) return false;
  if (candidate.orderSeen) return true;
  if (version.orderSeen) return version.orderSeen.includes(valueFingerprint(candidate.value));
  // A pre-upgrade edit has no exact evidence. If it lacks any child from
  // this legacy order, retain the candidate's positions for those children.
  const represented = new Set(version.value);
  return candidate.value.every(id => represented.has(id));
}

// Keep one independent edit per writer until a later folder edit has observed
// it. Recomputing from these original lists makes intermediate replicas safe
// to forward: a previously chosen tie is never mistaken for a user's drag.
function activeOrderVersions(versions, compared) {
  const latest = new Map();
  for (const version of versions) {
    const { actor, seq } = version.stamp;
    const alternatives = latest.get(actor);
    if (!alternatives || alternatives[0].stamp.seq < seq) {
      latest.set(actor, [version]);
    } else if (alternatives[0].stamp.seq === seq) {
      const index = alternatives.findIndex(other => !versionCollision(version, other));
      if (index < 0) alternatives.push(version);
      else if (compareRegister(version, alternatives[index], compared) > 0) alternatives[index] = version;
    }
  }
  return [...latest.values()].flat().filter(candidate => !versions.some(version => observesOrder(version, candidate)))
    .sort((a, b) => compareText(a.stamp.actor, b.stamp.actor) || compareRegister(a, b, compared));
}

function combinedOrder(versions, compared) {
  const winner = versions.reduce((a, b) => compareRegister(a, b, compared) > 0 ? a : b);
  const otherIds = new Set();
  for (const version of versions) {
    if (version === winner) continue;
    for (const id of version.value) otherIds.add(id);
  }
  // Keep the winning drag order for known neighbors. Insert every writer's
  // new runs, including the winner's, in stable writer order at those gaps.
  let value = winner.value.filter(id => otherIds.has(id));
  for (const version of versions) value = mergeChildOrder(value, version.value);
  return { ...winner, value, versions };
}

function mergeFolderOrder(left, right, compared) {
  if (!left.versions && !right.versions && !versionCollision(left, right)) {
    if (left.stamp.actor === right.stamp.actor) return compareRegister(left, right, compared) >= 0 ? left : right;
    if (observesOrder(left, right)) return left;
    if (observesOrder(right, left)) return right;
  }
  const active = activeOrderVersions([...(left.versions || [left]), ...(right.versions || [right])], compared);
  if (!active.length) throw new Error('目录排序的因果版本互相矛盾。');
  if (active.length === 1) return active[0];
  for (const existing of [left, right]) {
    if (existing.versions?.length === active.length &&
      active.every((v, i) => compareRegister(v, existing.versions[i], compared) === 0)) return existing;
  }
  return combinedOrder(active, compared);
}

function conflictPrefix(id, field, stamp) {
  return `${id}:${field}:${stamp.actor}:${stamp.seq}`;
}

function valueFingerprint(value) {
  let hash = 0xcbf29ce484222325n;
  for (const char of stableStringify(value)) hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0))) * 0x100000001b3n);
  return hash.toString(16);
}

// Merge each bookmark field, retaining concurrent placement evidence for folders.
export function mergeDocument(state, document) {
  const compared = new WeakMap();
  state.resolvedConflicts = [...new Set([...(state.resolvedConflicts || []), ...(document.resolvedConflicts || [])])].sort();
  for (const conflict of document.conflicts || []) {
    const existing = state.conflicts.find(item => item.key === conflict.key);
    if (!existing) state.conflicts.push({ ...conflict, loser: copyRegister(conflict.loser), winner: copyRegister(conflict.winner) });
    else if (compareRegister(conflict.winner, existing.winner, compared) > 0) existing.winner = copyRegister(conflict.winner);
  }
  for (const [actor, seq] of Object.entries(document.vector)) {
    if (!Object.hasOwn(state.vector, actor) || seq > state.vector[actor]) {
      state.vector[actor] = seq;
      localContexts.delete(state);
    }
  }
  for (const [id, incoming] of Object.entries(document.records)) {
    if (!Object.hasOwn(state.records, id)) state.records[id] = {};
    const current = state.records[id];
    for (const [field, candidate] of Object.entries(incoming)) {
      const previous = current[field];
      if (!previous) {
        current[field] = copyRegister(candidate);
      } else if (field === 'children' && (ROOTS.includes(id) || incoming.kind?.value === 'folder')) {
        const order = mergeFolderOrder(previous, candidate, compared);
        if (order !== previous) current[field] = copyRegister(order);
      } else {
        const stampOrder = compareStamp(previous.stamp, candidate.stamp);
        const winner = (stampOrder || compareRegister(previous, candidate, compared)) >= 0 ? previous : candidate;
        const loser = winner === previous ? candidate : previous;
        const collision = versionCollision(previous, candidate);
        if ((collision || concurrent(previous, candidate)) && !sameValue(previous.value, candidate.value)
          && ['title', 'url', 'parent', 'deleted'].includes(field)) {
          const key = conflictPrefix(id, field, loser.stamp) + (collision ? `:collision:${valueFingerprint(loser.value)}` : '');
          const existing = state.conflicts.find(conflict => conflict.key === key);
          if (!existing) state.conflicts.push({ key, id, field, loser: copyRegister(loser), winner: copyRegister(winner) });
          else if (compareRegister(winner, existing.winner, compared) > 0) existing.winner = copyRegister(winner);
        }
        if (winner !== previous) current[field] = copyRegister(winner);
      }
      const stamp = candidate.stamp;
      if (stamp.time > state.clock.time || (stamp.time === state.clock.time && stamp.tick > state.clock.tick)) {
        state.clock = { time: stamp.time, tick: stamp.tick };
      }
    }
  }
  state.conflicts = state.conflicts.filter(item => !state.resolvedConflicts.includes(item.key))
    .sort((a, b) => compareStamp(b.loser.stamp, a.loser.stamp) || compareText(a.key, b.key)).slice(0, 200);
}

export function makeDocument(state, { compact = false } = {}) {
  const document = {
    schema: SCHEMA, workspace: state.config.workspace.id, writer: state.actor,
    label: state.config.label, vector: state.vector, records: state.records, conflicts: state.conflicts,
    resolvedConflicts: state.resolvedConflicts || [],
  };
  return compact ? packState(document) : expandCausality(document);
}

export function packState(value) {
  return packCausality(value, compareRegister);
}

export function unpackState(value) {
  return unpackCausality(value);
}

export function validateDocument(document, workspace) {
  if (!document || document.schema !== SCHEMA || document.workspace !== workspace ||
    !validId(document.writer) || ROOTS.includes(document.writer) || typeof document.label !== 'string' || document.label.length > 80 ||
    !plainObject(document.vector) || !plainObject(document.records)) {
    throw new Error('交换文件格式或工作区不匹配，已保留本地书签。');
  }
  if (Object.keys(document.records).length > 100000) throw new Error('交换文件的书签数量超过限制。');
  for (const [actor, seq] of Object.entries(document.vector)) {
    if (!validId(actor) || ROOTS.includes(actor) || !Number.isSafeInteger(seq) || seq < 0) {
      throw new Error('交换文件版本信息无效。');
    }
  }
  if (new TextEncoder().encode(JSON.stringify(document)).byteLength > MAX_FILE_BYTES) {
    throw new Error('合并后的交换数据超过 20 MiB，已暂停应用，请减少同步数据或导出备份后整理。');
  }
  const compact = Object.hasOwn(document, 'causal');
  document = unpackCausality(document);
  const compared = new WeakMap();
  for (const [id, record] of Object.entries(document.records)) {
    validateRecord(id, record, document.vector, compact, compared);
  }
  if (document.conflicts !== undefined) {
    if (!Array.isArray(document.conflicts) || document.conflicts.length > 200) throw new Error('恢复记录格式无效。');
    for (const conflict of document.conflicts) {
      if (!validId(conflict?.id) || typeof conflict.key !== 'string' || conflict.key.length > 400 ||
        !['title', 'url', 'parent', 'deleted'].includes(conflict.field) || !conflict.loser || !conflict.winner) {
        throw new Error('恢复记录内容无效。');
      }
      for (const register of [conflict.loser, conflict.winner]) {
        validateRecord(conflict.id, { ...document.records[conflict.id], [conflict.field]: register }, document.vector, compact, compared);
      }
    }
  }
  if (document.resolvedConflicts !== undefined && (!Array.isArray(document.resolvedConflicts) ||
    document.resolvedConflicts.length > 10000 || document.resolvedConflicts.some(key => typeof key !== 'string' || key.length > 400))) {
    throw new Error('恢复确认记录无效。');
  }
  return document;
}

function validateRecord(id, record, vector, compact, compared) {
  if (!validId(id) || !plainObject(record)) throw new Error('交换文件包含无效书签。');
  const isRoot = ROOTS.includes(id);
  if (!isRoot && FIELDS.some(field => !Object.hasOwn(record, field))) throw new Error('交换文件书签字段不完整。');
  for (const [field, register] of Object.entries(record)) {
    if (!FIELDS.includes(field)) throw new Error('交换文件字段格式无效。');
    validateVersion(register, vector, compact);
    const value = register.value;
    if ((field === 'kind' && !['bookmark', 'folder'].includes(value)) ||
      (field === 'title' && (typeof value !== 'string' || value.length > 100000)) ||
      (field === 'url' && value !== null && !validBookmarkUrl(value)) ||
      (field === 'parent' && !validId(value)) || (field === 'deleted' && typeof value !== 'boolean') ||
      (field === 'children' && !validOrder(value))) {
      throw new Error('交换文件书签内容无效。');
    }
    if (register.versions !== undefined) {
      if (field !== 'children' || (!isRoot && record.kind?.value !== 'folder')) throw new Error('只有目录可以携带排序版本。');
      validateOrderVersions(register, vector, compact, compared);
    }
    if (register.orderSeen !== undefined) {
      if (field !== 'children' || (!isRoot && record.kind?.value !== 'folder')) throw new Error('只有目录可以携带排序来源。');
      validateOrderEvidence(register);
    }
    if (isRoot && field !== 'children') throw new Error('不能修改浏览器特殊根文件夹。');
  }
  if (!isRoot && ((record.kind.value === 'folder') !== (record.url.value === null))) {
    throw new Error('交换文件书签类型与网址不匹配。');
  }
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function validateVersion(register, vector, compact) {
  if (!plainObject(register) || !plainObject(register.stamp) || !plainObject(register.seen) ||
    isCausalContext(register.seen) !== compact) {
    throw new Error('交换文件字段格式无效。');
  }
  const { time, tick, seq, actor } = register.stamp;
  if (!Number.isSafeInteger(time) || time < 0 || time > Date.now() + 86400000 ||
    !Number.isSafeInteger(tick) || tick < 0 || !Number.isSafeInteger(seq) || seq < 1 ||
    !validId(actor) || !Object.hasOwn(vector, actor) || vector[actor] < seq || (seenSequence(register.seen, actor) || 0) >= seq) {
    throw new Error('交换文件包含无效时间或版本。');
  }
  if (compact) return; // The decoder already verified each change against the vector.
  for (const [writer, through] of Object.entries(register.seen)) {
    if (!Object.hasOwn(vector, writer) || !Number.isSafeInteger(through) || through < 0 || through > vector[writer]) {
      throw new Error('交换文件因果版本无效。');
    }
  }
}

function validOrder(ids) {
  return Array.isArray(ids) && ids.every(validId) && new Set(ids).size === ids.length;
}

function validateOrderEvidence({ orderSeen }) {
  if (orderSeen !== undefined && (!Array.isArray(orderSeen) || orderSeen.some((key, i) =>
    typeof key !== 'string' || !/^[a-f0-9]{1,16}$/.test(key) || (i > 0 && orderSeen[i - 1] >= key)))) {
    throw new Error('目录排序来源无效。');
  }
}

// Schema-1 readers consume value directly. New readers also verify that this
// projection agrees with the original concurrent edits used for future merges.
function validateOrderVersions(register, vector, compact, compared) {
  const versions = register.versions;
  if (!Array.isArray(versions) || versions.length < 2) {
    throw new Error('目录排序版本数量无效。');
  }
  for (const version of versions) {
    validateVersion(version, vector, compact);
    if (version.versions !== undefined || !validOrder(version.value)) throw new Error('目录排序版本内容无效。');
    validateOrderEvidence(version);
  }
  const active = activeOrderVersions(versions, compared);
  if (active.length !== versions.length || !active.every((version, i) => version === versions[i])) {
    throw new Error('目录排序版本重复、已过期或次序无效。');
  }
  const result = combinedOrder(active, compared);
  if (compareStamp(result.stamp, register.stamp) !== 0 || !equalContexts(result.seen, register.seen, compared) ||
    !sameValue(result.orderSeen, register.orderSeen) || !sameOrder(result.value, register.value)) {
    throw new Error('目录排序结果与记录的版本不符。');
  }
}

export function materialize(state) {
  const nodes = {};
  for (const [id, record] of Object.entries(state.records)) {
    if (ROOTS.includes(id)) continue;
    const node = values(record);
    if (!node.deleted) nodes[id] = { ...node, id };
  }
  const repairs = [];
  for (const node of Object.values(nodes)) {
    if (!ROOTS.includes(node.parent) && (!Object.hasOwn(nodes, node.parent) || nodes[node.parent].kind !== 'folder')) {
      repairs.push({ id: node.id, reason: '原文件夹已删除或不可用，已放入其他收藏夹。' });
      node.parent = 'root:other';
    }
  }
  // Concurrent moves can create a cycle even though each browser rejected local cycles.
  const done = new Set();
  for (const start of Object.keys(nodes).sort()) {
    const path = [];
    const positions = new Map();
    let id = start;
    while (Object.hasOwn(nodes, id) && !done.has(id)) {
      if (positions.has(id)) {
        const broken = path.slice(positions.get(id)).sort().at(-1);
        nodes[broken].parent = 'root:other';
        repairs.push({ id: broken, reason: '两端移动形成文件夹循环，已放入其他收藏夹。' });
        break;
      }
      positions.set(id, path.length);
      path.push(id);
      id = nodes[id].parent;
    }
    path.forEach(item => done.add(item));
  }
  const children = Object.fromEntries([...ROOTS, ...Object.keys(nodes)].map(id => [id, []]));
  for (const node of Object.values(nodes)) children[node.parent].push(node.id);
  for (const [parent, ids] of Object.entries(children)) {
    const order = state.records[parent]?.children?.value || [];
    const ranks = new Map(order.map((id, index) => [id, index]));
    ids.sort((a, b) => (ranks.get(a) ?? Infinity) - (ranks.get(b) ?? Infinity) || compareText(a, b));
  }
  return { nodes, children, repairs };
}

// Stage the requested values. Conflict acknowledgement follows native application.
export function restoreRecord(state, id, conflictKey) {
  if (!validId(id) || ROOTS.includes(id) || !Object.hasOwn(state.records, id)) throw new Error('没有可恢复的书签。');
  const record = state.records[id];
  const restored = [id];
  if (conflictKey) {
    const conflict = state.conflicts.find(item => item.key === conflictKey && item.id === id);
    if (!conflict) throw new Error('恢复记录不存在。');
    changeFields(state, id, { deleted: false, [conflict.field]: conflict.loser.value });
    return restored;
  }
  const deletion = record.deleted;
  changeFields(state, id, { deleted: false });
  if (record.kind.value !== 'folder') return restored;
  const descendants = new Set([id]);
  let added = true;
  while (added) {
    added = false;
    for (const [childId, child] of Object.entries(state.records)) {
      if (ROOTS.includes(childId) || descendants.has(childId) || !descendants.has(child.parent.value)) continue;
      descendants.add(childId);
      added = true;
    }
  }
  for (const childId of descendants) {
    if (childId === id) continue;
    const child = state.records[childId];
    if (child.deleted.value && child.deleted.stamp.actor === deletion.stamp.actor &&
      child.deleted.stamp.time === deletion.stamp.time) {
      changeFields(state, childId, { deleted: false });
      restored.push(childId);
    }
  }
  return restored;
}

export function dismissConflict(state, conflictKey) {
  if (typeof conflictKey !== 'string' || !conflictKey || conflictKey.length > 400) {
    throw new Error('恢复记录标识无效。');
  }
  const exists = (state.conflicts || []).some(item => item.key === conflictKey);
  if (!exists) throw new Error('恢复记录不存在。');
  state.resolvedConflicts = [...new Set([...(state.resolvedConflicts || []), conflictKey])].sort();
  state.conflicts = state.conflicts.filter(item => item.key !== conflictKey);
}

// Re-assign unpublished local edits to a fresh actor when a cloned browser
// profile is detected writing under the same replica identity.
export function forkActor(state, newActor = crypto.randomUUID(), publishedSeq = state.publishedSeq || 0) {
  const oldActor = state.actor;
  const registers = new Set();
  const projections = [];
  // Include the replay checkpoint and recovery records in the same remapping.
  // Their causal views must remain valid after the old vector entry shrinks.
  for (const records of [state.records, state.pendingApply?.records || {}]) {
    for (const record of Object.values(records)) {
      for (const [field, register] of Object.entries(record)) {
        if (register.versions) {
          projections.push({ record, field, versions: register.versions });
          register.versions.forEach(version => registers.add(version));
        } else registers.add(register);
      }
    }
  }
  const conflicts = (state.conflicts || []).map(conflict => ({ conflict,
    prefix: conflictPrefix(conflict.id, conflict.field, conflict.loser.stamp),
  }));
  for (const { conflict } of conflicts) {
    registers.add(conflict.loser);
    registers.add(conflict.winner);
  }
  const oldSequences = [...new Set([...registers]
    .filter(({ stamp }) => stamp.actor === oldActor && stamp.seq > publishedSeq)
    .map(({ stamp }) => stamp.seq))].sort((a, b) => a - b);
  const mapped = new Map(oldSequences.map((seq, index) => [seq, index + 1]));
  const remapped = new WeakMap();
  for (const register of registers) {
    const { stamp, seen } = register;
    if (stamp.actor === oldActor && mapped.has(stamp.seq)) {
      register.stamp = { ...stamp, actor: newActor, seq: mapped.get(stamp.seq) };
    }
    const seenOld = seenSequence(seen, oldActor) || 0;
    if (seenOld <= publishedSeq) continue;
    if (!remapped.has(seen)) {
      let low = 0, high = oldSequences.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (oldSequences[mid] <= seenOld) low = mid + 1;
        else high = mid;
      }
      let context = isCausalContext(seen) ? seen : causalContext(seen);
      context = changeContext(context, oldActor, publishedSeq || undefined);
      if (low) context = changeContext(context, newActor, low);
      remapped.set(seen, context);
    }
    register.seen = remapped.get(seen);
  }
  for (const { record, field, versions } of projections) {
    const active = activeOrderVersions(versions);
    if (!active.length) throw new Error('目录排序的因果版本互相矛盾。');
    record[field] = active.length === 1 ? active[0] : combinedOrder(active);
  }
  for (const { conflict, prefix } of conflicts) {
    if (conflict.key.startsWith(prefix)) {
      conflict.key = conflictPrefix(conflict.id, conflict.field, conflict.loser.stamp) + conflict.key.slice(prefix.length);
    }
  }
  if (Object.hasOwn(state.vector, oldActor)) state.vector[oldActor] = publishedSeq;
  if (oldSequences.length) state.vector[newActor] = oldSequences.length;
  localContexts.delete(state);
  state.actor = newActor;
  state.publishedHash = '';
  state.publishedSeq = 0;
  return { from: oldActor, to: newActor };
}
