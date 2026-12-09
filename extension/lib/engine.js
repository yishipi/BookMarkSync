import { captureLocal } from './capture.js';
import { activeReplicas, archivedReplicaIdentity, isDirectoryInterruption, isDirectoryPermissionError, replicaFileName, replicaIdentity, replicaVersion, slugifyWorkspaceName, validWorkspaceSlug, waitForDirectory } from './storage.js';
import { ROOTS, digest, forkActor, freshState, makeDocument, materialize, mergeDocument, packState, restoreRecord, snapshotRecords, unpackState, validateDocument, values } from './model.js';

const DELETED_PAGE_SIZE = 30;
const ACTOR_ID = /^[a-zA-Z0-9_-]{8,100}$/;
const REPLAY_PREFIX = 'applyProgress:';

export function detectBrowserLabel(userAgent = '', brands = [], brave = false) {
  if (userAgent.includes('Edg/')) return 'Edge';
  if (userAgent.includes('OPR/')) return 'Opera';
  if (brands.includes('Vivaldi') || userAgent.includes('Vivaldi/')) return 'Vivaldi';
  if (brave || brands.includes('Brave') || userAgent.includes('Brave')) return 'Brave';
  if (brands.includes('Microsoft Edge')) return 'Edge';
  if (brands.includes('Opera')) return 'Opera';
  if (brands.includes('Google Chrome')) return 'Chrome';
  return 'Chromium';
}

export async function browserLabel(navigator) {
  let brave = false;
  try { brave = await navigator.brave?.isBrave?.(); }
  catch { /* The browser can withhold its brand. */ }
  return detectBrowserLabel(navigator.userAgent, navigator.userAgentData?.brands?.map(item => item.brand), brave);
}

export function suggestProfileLabel(baseLabel, peers = [], selfActor = '') {
  const base = (baseLabel || 'Chrome').trim().slice(0, 60) || 'Chrome';
  const taken = new Set(peers.filter(peer => peer.actor !== selfActor).map(peer => (peer.label || '').trim().toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 100; i++) {
    const candidate = `${base} (${i})`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return base;
}

export class SyncEngine {
  constructor({ store, bookmarks, exchange, label }) {
    this.store = store;
    this.bookmarks = bookmarks;
    this.exchangeFactory = exchange;
    this.label = label;
    this.editSession = crypto.randomUUID();
  }

  async load() {
    const stored = await this.store.get('state');
    const saved = stored && unpackState(stored);
    if (saved && saved.schema !== 1) throw new Error('本地状态版本较新，请更新扩展。');
    const pending = saved?.pendingApply;
    if (pending?.id) {
      const events = await this.store.getPrefix(`${REPLAY_PREFIX}${pending.id}:`);
      for (const event of events) {
        if (event.sequence <= (pending.through || 0)) continue;
        applyProgress(saved, event);
        pending.through = event.sequence;
      }
      const checkpoint = await this.store.get('reorderCheckpoint');
      if (!pending.reorders && checkpoint?.id === pending.id) pending.reorders = checkpoint.reorders;
    }
    return this.withEditActor(saved || freshState());
  }

  // A Profile copy duplicates persisted state, but cannot copy this worker's
  // edit identity. Concurrent writes therefore have distinct causal stamps.
  withEditActor(state) {
    Object.defineProperty(state, 'editActor', { value: state.actor.slice(0, 63) + '-' + this.editSession, configurable: true });
    return state;
  }

  async save(state, clearReplay = false) {
    const packed = packState(state);
    if (clearReplay) await this.store.setMany([['state', packed]], { clearPrefix: REPLAY_PREFIX });
    else await this.store.set('state', packed);
  }

  async saveApplyProgress(pending, event) {
    // A full error or late-edit checkpoint includes these in-memory updates.
    // Its cursor prevents the same acknowledgements from being replayed again.
    const sequence = pending.through = (pending.through || 0) + 1;
    await this.store.set(`${REPLAY_PREFIX}${pending.id}:${String(sequence).padStart(12, '0')}`, { ...event, sequence });
  }

  async inspectDirectory({ directoryKey } = {}) {
    if (directoryKey !== undefined && (typeof directoryKey !== 'string' || !/^selection:[a-f0-9-]{36}$/.test(directoryKey))) {
      throw new Error('目录选择已失效，请重新选择。');
    }
    const handle = await this.store.get(directoryKey || 'directory');
    if (!handle) throw new Error('请先选择共享目录。');
    const exchange = this.exchangeFactory(handle, null);
    await exchange.checkPermission();
    const state = await this.load();
    if (typeof exchange.inspectDirectory === 'function') {
      const info = await exchange.inspectDirectory();
      return {
        directoryName: handle.name,
        ...info,
        currentWorkspaceId: state.config.workspace?.id || null,
        currentWorkspaceSlug: state.config.workspaceSlug || null,
        connectionRevision: state.config.connectionRevision || null,
        suggestedLabel: suggestProfileLabel(state.config.label || await this.label, info.peers || [], state.actor),
      };
    }
    const workspace = await exchange.workspace({ create: false }).catch(() => null);
    return {
      directoryName: handle.name,
      mode: workspace ? 'single' : 'empty',
      workspace,
      peers: [],
      workspaces: [],
      currentWorkspaceId: state.config.workspace?.id || null,
      currentWorkspaceSlug: state.config.workspaceSlug || null,
      connectionRevision: state.config.connectionRevision || null,
      suggestedLabel: state.config.label || await this.label,
    };
  }

  async configure({ label, intervalSeconds, directoryKey, workspaceSlug, workspaceName, updateWorkspaceName,
    connection, expectedWorkspaceId, expectedConnectionRevision, switchConsent } = {}) {
    if (directoryKey !== undefined && (typeof directoryKey !== 'string' || !/^selection:[a-f0-9-]{36}$/.test(directoryKey))) {
      throw new Error('目录选择已失效，请重新选择。');
    }
    let state = await this.load();
    const connectionRevision = state.config.connectionRevision || null;
    if (expectedConnectionRevision !== undefined && expectedConnectionRevision !== connectionRevision) {
      throw new Error('当前目录连接已变化，请重新打开工作区选择器。');
    }
    const handle = await this.store.get(directoryKey || 'directory');
    if (!handle) throw new Error('请先选择共享目录。');
    let resolvedSlug = workspaceSlug !== undefined
      ? (workspaceSlug || null)
      : (directoryKey ? null : (state.config.workspaceSlug || null));
    if (resolvedSlug !== null && !validWorkspaceSlug(resolvedSlug)) {
      throw new Error('工作区目录标识无效，请重新选择工作区。');
    }
    let exchange = this.exchangeFactory(handle, resolvedSlug);
    if (connection === 'new') {
      const root = this.exchangeFactory(handle);
      await root.checkPermission();
      const info = await root.inspectDirectory();
      if (info.mode === 'broken-single') throw new Error('请先恢复原目录的工作区标识。');
      // Leave the recognizable name and allocate an independently generated
      // suffix even when two creators see the same directory listing.
      if (!workspaceName?.trim()) throw new Error('请输入新建工作区名称。');
      const slug = slugifyWorkspaceName(workspaceName, info.workspaces.map(item => item.slug));
      resolvedSlug = `${slug}-${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
      exchange = this.exchangeFactory(handle, resolvedSlug);
    }
    await exchange.checkPermission();
    let workspace;
    if (connection === 'single') {
      const info = await exchange.inspectDirectory();
      if (info.mode === 'single') workspace = info.workspace;
      else if (info.mode !== 'empty') throw new Error('目录已变化，请重新选择工作区。');
    }
    const editingCurrent = state.config.workspace && !directoryKey && workspaceSlug === undefined;
    const create = !expectedWorkspaceId && connection !== 'join' && !editingCurrent;
    const isNew = connection === 'new' || (connection === 'single' && !workspace);
    if (!isNew) workspace = await exchange.workspace({
      create, name: workspaceName, expectedId: expectedWorkspaceId || workspace?.id || (editingCurrent && state.config.workspace.id),
    });
    const sources = isNew ? [] : (await readWorkspace(exchange, workspace.id)).merged;
    if (state.config.workspace && (isNew || state.config.workspace.id !== workspace.id)) {
      const incoming = this.withEditActor(freshState());
      const snapshot = await this.bookmarks.read();
      for (const source of sources) mergeDocument(incoming, source.decoded);
      const remote = materialize(incoming);
      await captureLocal(incoming, snapshot);
      const target = materialize(incoming);
      const key = await digest([connectionRevision, state.config.workspace.id, workspace?.id || null, workspace?.name || '', connection || null,
        connection === 'new' ? workspaceName : resolvedSlug, snapshot.roots,
        sources.map(source => [source.name, source.archiveKey, source.document])]);
      if (key !== switchConsent) {
        const outbound = Object.entries(target.nodes).filter(([id, node]) =>
          !Object.hasOwn(remote.nodes, id) || ['title', 'url', 'parent'].some(field => node[field] !== remote.nodes[id][field]));
        return { ...summary(state), switchPreview: { key, title: workspace?.name || workspaceName || resolvedSlug || handle.name,
          inbound: await this.bookmarks.plan(incoming, target),
          inboundDetails: await this.bookmarks.describePlan(incoming, target, 8),
          outbound: outbound.length, outboundTitles: outbound.slice(0, 8).map(([, node]) => node.title) } };
      }
    }
    if (isNew) {
      workspace = await exchange.workspace({ create: true, name: workspaceName });
      if (connection === 'single' && state.config.workspace && (await readWorkspace(exchange, workspace.id)).merged.length) {
        return this.configure({ label, intervalSeconds, directoryKey, workspaceSlug, workspaceName, connection,
          expectedWorkspaceId, expectedConnectionRevision, switchConsent });
      }
    }
    else if (updateWorkspaceName) workspace = await exchange.workspace({ name: workspaceName, updateName: true, expectedId: workspace.id });
    let keepEnabled = state.config.workspace?.id === workspace.id &&
      (state.config.workspaceSlug || null) === resolvedSlug && state.config.enabled;
    if (keepEnabled && directoryKey) {
      const oldHandle = await this.store.get('directory');
      keepEnabled = false;
      if (oldHandle && handle.isSameEntry) {
        try { keepEnabled = await waitForDirectory(handle.isSameEntry(oldHandle), '核对原共享目录'); }
        catch (error) {
          // Edge can abort comparison against a stale handle. Keep the newly
          // validated selection in preview until the user resumes sync.
          if (error.name !== 'AbortError' && error.code !== 'directory-timeout') throw error;
        }
      }
    }
    const workspaceChanged = state.config.workspace?.id !== workspace.id || (state.config.workspaceSlug || null) !== resolvedSlug;
    const resetState = state.config.workspace && state.config.workspace.id !== workspace.id;
    if (resetState) state = this.withEditActor(freshState());
    state.config = {
      ...state.config, enabled: keepEnabled, workspace, workspaceSlug: resolvedSlug,
      connectionRevision: directoryKey || workspaceChanged || !connectionRevision ? crypto.randomUUID() : connectionRevision,
      label: (label || await this.label).slice(0, 80),
      intervalSeconds: [30, 60, 120, 300].includes(intervalSeconds) ? intervalSeconds : 30,
      directoryName: handle.name,
    };
    // Commit the selected handle and its matching workspace together. A failed
    // selection must not replace the directory used by an already running sync.
    await this.store.setMany([['directory', handle], ['state', packState(state)]],
      resetState ? { clearPrefix: REPLAY_PREFIX } : undefined);
    return this.run({ preview: !keepEnabled, reason: '连接目录' });
  }

  async archivePeer(actor, versions, deletedPage) {
    if (typeof actor !== 'string' || !ACTOR_ID.test(actor)) throw new Error('设备标识无效，无法归档。');
    const state = await this.load();
    if (!state.config.workspace) throw new Error('尚未连接共享目录。');
    if (actor === state.actor) throw new Error('不能移除当前正在使用的本端设备。');
    const handle = await this.store.get('directory');
    if (!handle) throw Object.assign(new Error('共享目录记录不存在，请重新选择目录。'), { code: 'permission' });
    const exchange = this.exchangeFactory(handle, state.config.workspaceSlug || null);
    await exchange.checkPermission();
    const workspace = await exchange.workspace();
    if (workspace.id !== state.config.workspace.id) throw new Error('共享目录的工作区标识已更改，请重新连接，避免混用书签。');
    if (typeof exchange.archiveReplica !== 'function') throw new Error('当前交换存储不支持归档离线端。');
    if (!Array.isArray(versions) || !versions.length) throw new Error('请刷新设备列表后重新确认归档。');
    await exchange.archiveReplica(actor, versions);
    state.status.peers = (state.status.peers || []).filter(peer => peer.actor !== actor);
    if (state.status.phase === 'preview') state.status.usesArchivedData = true;
    await this.save(state);
    return summary(state, deletedPage);
  }

  async permissionRestored() {
    const state = await this.load();
    return this.run({ preview: !state.config.enabled, reason: '恢复目录授权' });
  }

  async setEnabled(enabled) {
    const state = await this.load();
    state.config.enabled = Boolean(enabled);
    state.status = { ...state.status, phase: enabled ? 'ready' : 'paused', message: enabled ? '自动同步已启用。' : '自动同步已暂停，现有书签保持不变。' };
    await this.save(state);
    return enabled ? this.run({ reason: '开始同步' }) : summary(state);
  }

  // Record edits already present in the browser before issuing the restore.
  async restore(id, conflictKey, deletedPage) {
    const state = await this.load();
    if (state.observed) await captureLocal(state, await this.bookmarks.read(state.bindings));
    restoreRecord(state, id, conflictKey);
    await this.save(state);
    return this.run({ force: true, reason: '恢复书签', deletedPage });
  }

  async run({ preview = false, force = false, reason = '自动同步', deletedPage } = {}) {
    let state = await this.load();
    if (!state.config.workspace || (!state.config.enabled && !preview && !force)) return summary(state, deletedPage);
    let clearReplay = false;
    try {
      const handle = await this.store.get('directory');
      if (!handle) throw Object.assign(new Error('共享目录记录不存在，请重新选择目录。'), { code: 'permission' });
      const exchange = this.exchangeFactory(handle, state.config.workspaceSlug || null);
      // Preserve local edits even while directory access is unavailable.
      const before = await this.bookmarks.read(state.bindings);
      if (state.observed) {
        await captureLocal(state, before);
        await this.save(state);
      }
      await exchange.checkPermission();
      const workspace = await exchange.workspace();
      if (workspace.id !== state.config.workspace.id) throw new Error('共享目录的工作区标识已更改，请重新连接，避免混用书签。');
      if ((workspace.name || '') !== (state.config.workspace.name || '')) {
        state.config.workspace = workspace;
      }
      const { snapshots, active, merged, covered, damagedPredecessors } = await readWorkspace(exchange, workspace.id);
      // Keep the last local capture if the combined versions conflict with
      // each other or their union exceeds the limit for a published document.
      let publication, document;
      try {
        await this.recoverPublication(state, snapshots, active);
        for (const source of merged) mergeDocument(state, source.decoded);
        if (!state.observed) await captureLocal(state, before);
        publication = preparePublication(state, snapshots, covered, damagedPredecessors);
        document = makeDocument(state, { compact: true });
        validateDocument({ ...document, publication }, workspace.id);
      } catch (error) { state = await this.load(); throw error; }
      state.status.peers = await summarizePeers(active, state.actor);
      state.status.usesArchivedData = merged.some(source => source.archiveKey);
      const target = materialize(state);
      const plan = await this.bookmarks.plan(state, target);
      state.status.plan = plan;
      state.status.planDetails = typeof this.bookmarks.describePlan === 'function'
        ? await this.bookmarks.describePlan(state, target)
        : [];
      state.status.ignored = before.ignored;
      state.status.repairs = target.repairs;
      if (preview) {
        state.status.phase = 'preview';
        state.status.message = state.status.lastSync
          ? '合并预览已更新，尚未应用。可点击“恢复自动同步”或“立即同步”。'
          : '目录已连接。首次同步将合并两端现有书签，点击“开始自动同步”应用。';
        await this.save(state);
        return summary(state, deletedPage);
      }
      if (plan.total) {
        await exchange.backup(state.actor, before.tree);
        const pending = { id: crypto.randomUUID(), records: snapshotRecords(state.records) };
        state.pendingApply = pending;
        await this.save(state, true);
        const after = await this.bookmarks.apply(state, target, {
          saveProgress: event => this.saveApplyProgress(pending, event),
          saveLateEdits: () => this.save(state),
          // A reorder writes only its journal instead of the entire bookmark database.
          saveReorders: reorders => this.store.set('reorderCheckpoint', { id: pending.id, reorders }),
        });
        await captureLocal(state, after);
        state.pendingApply = null;
        clearReplay = true;
        document = makeDocument(state, { compact: true });
        validateDocument({ ...document, publication }, workspace.id);
      }
      clearReplay ||= !!state.pendingApply;
      state.pendingApply = null;
      const hash = await digest(document);
      const previous = active.find(source => source.name === state.publishedFile);
      const shouldPublish = hash !== state.publishedHash || !previous ||
        JSON.stringify(previous.document.publication?.archives || []) !== JSON.stringify(covered);
      if (shouldPublish) {
        const name = replicaFileName(state.actor, publication.id);
        const published = { ...document, publication };
        state.pendingPublish = { name, hash, seq: state.vector[state.actor] || 0 };
        await this.save(state, clearReplay);
        clearReplay = false;
        await exchange.write(name, published);
        finishPublication(state);
        await this.save(state);
      }
      // Keep successor evidence in the live directory until every damaged
      // predecessor has been removed, including after a worker interruption.
      let deferred = false;
      for (const old of damagedPredecessors) {
        if (!await tryRemovePublication(exchange, old)) deferred = true;
      }
      if (!deferred) {
        if (shouldPublish) {
          const archived = new Set(snapshots.filter(source => source.archived).map(source => source.name));
          for (const old of publication.replaces) {
            if (!archived.has(old)) await tryRemovePublication(exchange, old);
          }
        }
        await exchange.cleanupArchivedPublications?.(snapshots);
      }
      state.status.phase = state.config.enabled ? 'ready' : 'paused';
      state.status.message = state.config.enabled ? '已同步，后台自动检查中。' : '本次同步完成，自动同步仍暂停。';
      state.status.lastSync = Date.now();
      if (reason.includes('收藏夹管理器')) state.status.lastManagerSync = state.status.lastSync;
      state.status.reason = reason;
      state.status.error = null;
      await this.save(state, clearReplay);
      return summary(state, deletedPage);
    } catch (error) {
      state.status.phase = isDirectoryPermissionError(error) ? 'permission' : 'error';
      state.status.message = state.status.phase === 'permission'
        ? '共享目录的读写授权不可用。请打开设置点击“恢复目录授权”；本地书签已保留。'
        : error.message || String(error);
      state.status.error = { name: error.name, message: state.status.message, at: Date.now() };
      await this.save(state, clearReplay);
      return summary(state, deletedPage);
    }
  }

  async recoverPublication(state, snapshots, sources) {
    if (state.pendingPublish) {
      const written = snapshots.find(source => source.name === state.pendingPublish.name);
      if (written && await publicationHash(written.document) === state.pendingPublish.hash) finishPublication(state);
      else delete state.pendingPublish;
    }
    const legacy = sources.find(source => source.name === replicaFileName(state.actor));
    const own = sources.filter(source => source.document.writer === state.actor && source.document.publication);
    const successor = own.find(source => source.document.publication.replaces.includes(state.publishedFile));
    const foreign = own.some(source => source.name !== state.publishedFile);
    let legacyChanged = false;
    if (!state.publishedFile && legacy && state.publishedHash) {
      const hash = await digest(legacy.document);
      if (hash === state.publishedHash || hash === await digest(makeDocument(state))) {
        state.publishedSeq = legacy.document.vector[state.actor] || 0;
      } else legacyChanged = true;
    }
    if (foreign || legacyChanged) {
      const previousFile = state.publishedFile;
      // During a legacy upgrade, matching the historical publish hash is the
      // only proof of its boundary. Keep legacy stamps if it cannot be matched.
      const publishedSeq = state.publishedSeq ?? state.vector[state.actor] ?? 0;
      const healed = forkActor(state, crypto.randomUUID(), publishedSeq);
      // An overwritten or diverged branch remains a merge source until a
      // published successor replaces it.
      state.publishedFile = successor ? undefined : previousFile;
      state.status.actorHealed = { ...healed, at: Date.now() };
      this.withEditActor(state);
    }
  }

  async summary(deletedPage) { return summary(await this.load(), deletedPage); }
}

async function tryRemovePublication(exchange, name) {
  if (!exchange.removePublication) return false;
  try {
    await exchange.removePublication(name);
    return true;
  } catch (error) {
    if (isDirectoryInterruption(error)) throw error;
    return false;
  }
}

// Replay only native acknowledgements that were written after the baseline.
// Late user edits and reorder checkpoints retain their existing durability.
function applyProgress(state, { type, nativeId, id, parentId, observed }) {
  if (type === 'remove') {
    delete state.bindings[nativeId];
    return;
  }
  state.bindings[nativeId] = id;
  if (type === 'create') {
    state.observed[id] = observed;
    const arrivals = state.pendingApply.createdChildren ||= {};
    (arrivals[parentId] ||= []).push(id);
  }
}

// Only validated live publications can acknowledge archived data. Archives are
// still available to a new participant if all covering devices are retired.
async function readWorkspace(exchange, workspace) {
  const rejected = new Map();
  const snapshots = [];
  for (const source of await exchange.documents({ unreadable: rejected })) {
    try {
      validateSources([source], workspace);
      snapshots.push(source);
    } catch (error) { rejected.set(source.name, error); }
  }
  const live = activeReplicas(snapshots);
  const covered = new Set(live.flatMap(source => source.document.publication?.archives || []));
  const { sources = [], unreadable = new Map() } = await exchange.archivedDocuments?.(covered) || {};
  const validArchives = [];
  for (const source of sources) {
    try {
      validateSources([source], workspace);
      validArchives.push(source);
      for (const key of source.document.publication?.archives || []) covered.add(key);
    } catch (error) { unreadable.set(source.archiveKey, error); }
  }
  const lineage = new Map(snapshots.map(source => [source.name, source]));
  for (const source of validArchives) {
    if (!lineage.has(source.name)) lineage.set(source.name, { ...source, archived: true });
  }
  // A damaged predecessor can only be bypassed after its successor has passed
  // both the archive fingerprint check and the workspace's document validation.
  for (const [key, error] of unreadable) if (!covered.has(key)) throw error;
  const archives = validArchives.filter(source => !covered.has(source.archiveKey));
  const replacements = new Set([...snapshots, ...validArchives]
    .filter(source => !source.archived || covered.has(source.archiveKey))
    .flatMap(source => source.document.publication?.replaces || []));
  const damagedPredecessors = [];
  const unresolved = new Map();
  for (const [name, error] of rejected) {
    // An immutable publication has a unique name. A mutable legacy replica
    // can contain different data now, so its name does not establish coverage.
    if (!replicaIdentity(name)?.publicationId) throw error;
    if (!replacements.has(name)) unresolved.set(name, error);
    damagedPredecessors.push(name);
  }
  if (unresolved.size && exchange.coveredArchiveDocuments) {
    const verified = new Set(validArchives.map(source => source.archiveKey));
    const candidates = new Set([...covered].filter(key => !verified.has(key)));
    for await (const source of exchange.coveredArchiveDocuments(candidates)) {
      try { validateSources([source], workspace); }
      catch { continue; }
      if (!lineage.has(source.name)) lineage.set(source.name, { ...source, archived: true });
      for (const old of source.document.publication?.replaces || []) unresolved.delete(old);
      if (!unresolved.size) break;
    }
  }
  if (unresolved.size) throw unresolved.values().next().value;
  const active = activeReplicas([...lineage.values()]);
  for (const source of validArchives) covered.add(source.archiveKey);
  return { snapshots, active, merged: [...active, ...archives], covered: [...covered].sort(), damagedPredecessors };
}

function validateSources(sources, workspace) {
  for (const source of sources) {
    source.decoded = validateDocument(source.document, workspace);
    const { writer, publication } = source.document;
    if (source.name !== replicaFileName(writer, publication?.id) ||
      (publication !== undefined && (!replicaIdentity(source.name)?.publicationId ||
        !Array.isArray(publication?.replaces) || !publication.replaces.every(name => name !== source.name && replicaIdentity(name)?.publicationId) ||
        (publication.archives !== undefined && (!Array.isArray(publication.archives) || !publication.archives.every(archivedReplicaIdentity)))))) {
      throw new Error('交换文件名称与发布端标识不符，已暂停应用，请检查共享目录。');
    }
  }
}

function publicationHash(document) {
  const { publication, ...payload } = document;
  return digest(payload);
}

function preparePublication(state, snapshots, archives, damagedPredecessors) {
  const names = new Set([...snapshots.map(source => source.name), ...damagedPredecessors]);
  const previous = snapshots.find(source => source.name === state.publishedFile);
  const replaces = previous?.document.publication
    ? [previous.name, ...previous.document.publication.replaces.filter(name => names.has(name))]
    : [];
  return { id: crypto.randomUUID(), replaces, ...(archives.length ? { archives } : {}) };
}

function finishPublication(state) {
  state.publishedFile = state.pendingPublish.name;
  state.publishedHash = state.pendingPublish.hash;
  state.publishedSeq = state.pendingPublish.seq;
  delete state.pendingPublish;
}

async function summarizePeers(sources, self) {
  const peers = new Map();
  for (const source of sources) {
    const { writer: actor, label } = source.document;
    if (actor === self) continue;
    const peer = peers.get(actor) || { actor, label, modified: source.modified, versions: [] };
    if (source.modified > peer.modified) Object.assign(peer, { label, modified: source.modified });
    peer.versions.push(await replicaVersion(source));
    peers.set(actor, peer);
  }
  return [...peers.values()];
}

// Return one page of deleted items, with folders that can restore a whole
// deletion batch before the children they cover.
function summary(state, requestedPage = 0) {
  let bookmarks = 0, folders = 0;
  const deleted = [];
  for (const [id, record] of Object.entries(state.records)) {
    if (ROOTS.includes(id)) continue;
    if (record.deleted.value) {
      const { actor, time, seq } = record.deleted.stamp;
      const parentDeleted = state.records[record.parent.value]?.deleted;
      const covered = parentDeleted?.value && parentDeleted.stamp.actor === actor && parentDeleted.stamp.time === time;
      deleted.push({ id, record, time, seq, covered: Boolean(covered) });
    } else if (record.kind.value === 'folder') folders++;
    else bookmarks++;
  }
  deleted.sort((a, b) => b.time - a.time || Number(a.covered) - Number(b.covered) || b.seq - a.seq);
  const deletedPages = Math.ceil(deleted.length / DELETED_PAGE_SIZE);
  const deletedPage = Number.isSafeInteger(requestedPage) ? Math.max(0, Math.min(requestedPage, deletedPages - 1)) : 0;
  const start = deletedPage * DELETED_PAGE_SIZE;
  return {
    actor: state.actor, config: state.config, status: state.status, bookmarks, folders,
    deleted: deleted.slice(start, start + DELETED_PAGE_SIZE).map(({ id, record, time }) => ({ id, ...values(record), at: time })),
    deletedCount: deleted.length, deletedPage, deletedPages,
    conflicts: state.conflicts.map(conflict => ({ ...conflict, title: state.records[conflict.id]?.title?.value || '未命名' })),
  };
}
