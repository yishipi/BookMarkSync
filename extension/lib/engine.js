import { captureLocal, refreshExcludedFolders } from './capture.js';
import { backupCoverage, backupRecordIds, backupRootMappings, bookmarkReadOptions, folderImportPlan, projectBackupTree, retainUncoveredBookmarks, sameBookmarkUrl, verifyFolderImport, writableBackupTree } from './bookmarks.js';
import { mergeChildOrder, sameOrder, sameRelativeOrder } from './sibling-order.js';
import { activeReplicas, archivedReplicaIdentity, isDirectoryInterruption, isDirectoryPermissionError, replicaFileName, replicaIdentity, replicaVersion, slugifyWorkspaceName, validWorkspaceSlug, validateBackupPayload, waitForDirectory } from './storage.js';
import { ROOTS, changeFields, digest, dismissConflict as dismissConflictModel, forkActor, freshState, makeDocument, materialize, mergeDocument, packState, restoreRecord, snapshotRecords, unpackState, validateDocument, values } from './model.js';

const DELETED_PAGE_SIZE = 30;
const ACTOR_ID = /^[a-zA-Z0-9_-]{8,100}$/;
const REPLAY_PREFIX = 'applyProgress:';
const ROOT_NAMES = { 'root:toolbar': '收藏栏', 'root:other': '其他收藏夹', 'root:mobile': '移动设备书签' };
const DEFAULT_SAFEGUARD = { enabled: true, ratio: 0.5, minCount: 20 };

export function normalizeSafeguard(input) {
  if (!input || typeof input !== 'object') return { ...DEFAULT_SAFEGUARD };
  const ratio = Number(input.ratio);
  const enabled = input.enabled !== false && ratio > 0;
  const validRatio = [0.3, 0.5, 0.8].includes(ratio) ? ratio : DEFAULT_SAFEGUARD.ratio;
  const minCount = Number.isSafeInteger(input.minCount) && input.minCount >= 1 ? input.minCount : DEFAULT_SAFEGUARD.minCount;
  return { enabled, ratio: validRatio, minCount };
}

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
    this.backupChecks = new Map();
  }

  async load() {
    const stored = await this.store.get('state');
    const saved = stored && unpackState(stored);
    if (saved && saved.schema !== 1) throw new Error('本地状态版本较新，请更新扩展。');
    // Earlier 1.2.0 builds stored the pending batch only in the visible alert.
    const alert = saved?.status.safeguard;
    if (!saved?.pendingSafeguard && alert?.batches?.length) {
      const { fingerprint, token, at, batches } = alert;
      saved.pendingSafeguard = { fingerprint, token, at,
        batches: batches.map(({ direction, fingerprint }) => ({ direction, fingerprint })) };
    }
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

  // Check consent and the merge target before committing a selected connection.
  async configure({ label, intervalSeconds, directoryKey, workspaceSlug, workspaceName, workspaceScope,
    scopeFolderId, createScopeFolder, updateWorkspaceName, connection, expectedWorkspaceId,
    expectedConnectionRevision, switchConsent, safeguard, expectedSafeguardRatio } = {}) {
    await this.ensureNoFolderImport();
    if (directoryKey !== undefined && (typeof directoryKey !== 'string' || !/^selection:[a-f0-9-]{36}$/.test(directoryKey))) {
      throw new Error('目录选择已失效，请重新选择。');
    }
    if (workspaceScope !== undefined && !['full', 'folder'].includes(workspaceScope)) {
      throw new Error('工作区同步范围无效，请选择全部书签或指定文件夹。');
    }
    let state = await this.load();
    const previousGuard = normalizeSafeguard(state.config.safeguard);
    const currentRatio = previousGuard.enabled ? previousGuard.ratio : 0;
    if (safeguard !== undefined && expectedSafeguardRatio !== undefined && currentRatio !== expectedSafeguardRatio) {
      throw Object.assign(new Error('熔断阈值已在另一设置页修改，请刷新后再保存。'), { code: 'safeguard-settings-changed' });
    }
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
      create, name: workspaceName, scope: workspaceScope,
      expectedId: expectedWorkspaceId || workspace?.id || (editingCurrent && state.config.workspace.id),
    });
    const targetScope = (isNew ? workspaceScope : workspace?.scope) === 'folder' ? 'folder' : 'full';
    const excludedNativeIds = state.config.excludedNativeIds || [];
    if (!isNew) verifySingleScope(connection, workspaceScope, targetScope);
    const resolvedScopeFolderId = targetScope === 'folder'
      ? (createScopeFolder && !scopeFolderId ? null
        : (scopeFolderId !== undefined ? (scopeFolderId || null) : (editingCurrent ? (state.config.scopeFolderId || null) : null)))
      : null;
    if (targetScope === 'folder' && !resolvedScopeFolderId && !createScopeFolder) {
      throw Object.assign(new Error('该工作区仅同步指定文件夹，请先选择或新建一个本地同步文件夹。'), { code: 'scope-folder-required' });
    }
    if (targetScope === 'folder' && resolvedScopeFolderId) {
      // Verify the selected folder exists and is writable before any workspace switch.
      await this.bookmarks.read({}, undefined, { scope: 'folder', scopeFolderId: resolvedScopeFolderId, excludedNativeIds });
    }
    const newScopeSnapshot = targetScope === 'folder' && !resolvedScopeFolderId && createScopeFolder
      ? emptyScopeSnapshot(workspace?.name || workspaceName, excludedNativeIds) : null;
    let workspaceRead = isNew ? null : await readWorkspace(exchange, workspace.id);
    const sources = workspaceRead?.merged || [];
    const targetScopeChanged = (state.config.workspace?.scope || 'full') !== targetScope ||
      (targetScope === 'folder' && (createScopeFolder || state.config.scopeFolderId !== resolvedScopeFolderId));
    let switchSnapshot;
    if (state.config.workspace && (isNew || state.config.workspace.id !== workspace.id || targetScopeChanged)) {
      const incoming = this.withEditActor(freshState());
      Object.assign(incoming.config, exclusionsForWorkspace(state.config, workspace?.id));
      switchSnapshot = targetScope === 'folder'
        ? (resolvedScopeFolderId
          ? await this.bookmarks.read({}, undefined, { scope: 'folder', scopeFolderId: resolvedScopeFolderId, excludedNativeIds })
          : newScopeSnapshot)
        : await this.bookmarks.read(state.bindings, state.pendingApply?.id, { stagedBindingsOnly: true, excludedNativeIds });
      for (const source of sources) mergeDocument(incoming, source.decoded);
      const remote = materialize(incoming);
      await captureLocal(incoming, switchSnapshot);
      const target = materialize(incoming);
      const key = await digest([connectionRevision, state.config.workspace.id, workspace?.id || null, workspace?.name || '', connection || null,
        targetScope, resolvedScopeFolderId || (createScopeFolder ? 'create' : null), excludedNativeIds,
        connection === 'new' ? workspaceName : resolvedSlug, switchSnapshot.roots,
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
      workspace = await exchange.workspace({ create: true, name: workspaceName, scope: targetScope });
      verifySingleScope(connection, targetScope, workspace.scope === 'folder' ? 'folder' : 'full');
      workspaceRead = await readWorkspace(exchange, workspace.id);
      if (connection === 'single' && state.config.workspace && workspaceRead.merged.length) {
        return this.configure({ label, intervalSeconds, directoryKey, workspaceSlug, workspaceName, workspaceScope: targetScope,
          scopeFolderId: resolvedScopeFolderId, createScopeFolder, connection, expectedWorkspaceId, expectedConnectionRevision,
          switchConsent, safeguard, expectedSafeguardRatio });
      }
    }
    const finalScope = workspace.scope === 'folder' ? 'folder' : 'full';
    const scopeChanged = (state.config.workspace?.scope || 'full') !== finalScope ||
      (finalScope === 'folder' && state.config.scopeFolderId !== resolvedScopeFolderId);
    let keepEnabled = state.config.workspace?.id === workspace.id &&
      (state.config.workspaceSlug || null) === resolvedSlug && !scopeChanged && state.config.enabled;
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
    const workspaceChanged = state.config.workspace?.id !== workspace.id || (state.config.workspaceSlug || null) !== resolvedSlug || scopeChanged;
    const switchedWorkspace = state.config.workspace && (state.config.workspace.id !== workspace.id || scopeChanged);
    const resetState = switchedWorkspace || (!state.config.workspace && state.observed);
    if (resetState) {
      const exclusions = exclusionsForWorkspace(state.config, workspace.id);
      // Standalone imports may have captured the tree before it had workspace identities.
      state = this.withEditActor(freshState(switchedWorkspace ? undefined : state.actor));
      Object.assign(state.config, exclusions);
      // Keep the native staging folders recognizable after clearing the old apply journal.
      if (finalScope === 'full') {
        for (const root of switchSnapshot?.roots || []) {
          if (root.staged) state.bindings[root.id] = root.root;
        }
      }
    }
    const nextGuard = safeguard === undefined ? previousGuard : normalizeSafeguard(safeguard);
    if (nextGuard.enabled !== previousGuard.enabled || nextGuard.ratio !== previousGuard.ratio ||
        nextGuard.minCount !== previousGuard.minCount) {
      delete state.pendingSafeguard;
      state.status.safeguard = null;
    }
    state.config = {
      ...state.config, enabled: keepEnabled, workspace, workspaceSlug: resolvedSlug,
      scopeFolderId: finalScope === 'folder' ? resolvedScopeFolderId : null,
      connectionRevision: directoryKey || workspaceChanged || !connectionRevision ? crypto.randomUUID() : connectionRevision,
      label: (label || await this.label).slice(0, 80),
      intervalSeconds: [30, 60, 120, 300].includes(intervalSeconds) ? intervalSeconds : 30,
      safeguard: nextGuard,
      directoryName: handle.name,
    };
    if (workspaceChanged || directoryKey) {
      const candidate = this.withEditActor(structuredClone(state));
      const before = newScopeSnapshot || (switchedWorkspace ? switchSnapshot
        : await this.bookmarks.read(candidate.bindings, candidate.pendingApply?.id, bookmarkReadOptions(candidate)));
      if (candidate.observed) await captureLocal(candidate, before);
      await this.mergeWorkspace(candidate, before, workspaceRead);
      const remote = candidate.config.excludedRecordIds?.length ? workspaceTree(workspaceRead.merged) : null;
      validatePublication(candidate, preparePublication(candidate, workspaceRead.snapshots, workspaceRead.covered,
        workspaceRead.damagedPredecessors), remote);
    }
    if (!isNew && updateWorkspaceName) {
      state.config.workspace = await exchange.workspace({ name: workspaceName, updateName: true, expectedId: workspace.id });
    }
    // Commit the selected handle and its matching workspace together. A failed
    // selection must not replace the directory used by an already running sync.
    const created = newScopeSnapshot && finalScope === 'folder'
      ? await this.bookmarks.createScopeFolder(workspace.name || workspaceName) : null;
    if (created) state.config.scopeFolderId = created.id;
    try {
      await this.store.setMany([['directory', handle], ['state', packState(state)]],
        resetState ? { clearPrefix: REPLAY_PREFIX } : undefined);
    } catch (error) {
      if (created) await this.bookmarks.removeEmptyScopeFolder(created.id).catch(() => {});
      throw error;
    }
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
    await exchange.archiveReplica(actor, versions, await readWorkspace(exchange, workspace.id));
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
    state.status = {
      ...state.status,
      phase: enabled ? 'ready' : 'paused',
      safeguard: null,
      message: enabled ? '自动同步已启用。' : '自动同步已暂停，现有书签保持不变。',
    };
    await this.save(state);
    return enabled ? this.run({ reason: '开始同步' }) : summary(state);
  }

  // Apply a selected conflict version locally before publishing its resolution.
  async restore(id, conflictKey, deletedPage) {
    await this.ensureNoFolderImport();
    const state = await this.load();
    const scoped = !state.config.enabled || Boolean(conflictKey);
    const before = (scoped || state.observed)
      ? await this.bookmarks.read(state.bindings, state.pendingApply?.id, bookmarkReadOptions(state)) : null;
    if (before) await captureLocal(state, before);
    const restored = restoreRecord(state, id, conflictKey);
    if (scoped) {
      if (state.config.workspace) validatePublication(state, undefined);
      if (state.config.enabled) await this.backupBeforeApply(state, await this.openWorkspace(state), before);
      // load and capture folded in earlier acknowledgements. Carry forward every
      // approved item when replacing the checkpoint for the expanded recovery.
      const restoreIds = [...new Set([...(state.pendingApply?.restoreIds || []), ...restored])];
      const conflictKeys = new Set(state.pendingApply?.conflictKeys || []);
      if (conflictKey) conflictKeys.add(conflictKey);
      await this.checkpointApply(state, { restoreIds, conflictKeys: [...conflictKeys] });
      const result = await this.finishLocalRestore(state, deletedPage);
      if (!state.config.enabled || state.pendingApply || result.status.phase === 'error') return result;
    } else {
      await this.save(state);
    }
    return this.run({ force: true, reason: '恢复书签', deletedPage });
  }

  // Continue an approved local recovery without opening the shared directory.
  async finishLocalRestore(state, deletedPage, { resume = false } = {}) {
    try {
      if (resume) {
        // A browser create can finish before its acknowledgement reaches the worker.
        await captureLocal(state, await this.bookmarks.read(state.bindings, state.pendingApply.id, bookmarkReadOptions(state)));
        await this.save(state);
      }
      await this.applyBookmarks(state, materialize(state));
      if (state.status.error?.code === 'local-restore') {
        state.status.error = null;
        state.status.phase = state.config.enabled ? 'ready' : 'paused';
        state.status.message = state.config.enabled ? '自动同步已启用。' : '自动同步已暂停。';
      }
      await this.save(state, true);
      return summary(state, deletedPage);
    } catch (error) {
      return this.saveSyncError(state, error, deletedPage, !state.pendingApply, 'local-restore');
    }
  }

  // Record the dismissal for the next sync without applying unrelated changes.
  async dismissConflict(conflictKey, recoveryOptions) {
    await this.ensureNoFolderImport();
    const state = await this.load();
    dismissConflictModel(state, conflictKey);
    await this.save(state);
    return summary(state, recoveryOptions);
  }

  async listBackups() {
    const state = await this.load();
    if (!state.config.workspace) return [];
    const handle = await this.store.get('directory');
    if (!handle) throw Object.assign(new Error('共享目录记录不存在，请重新选择目录。'), { code: 'permission' });
    const exchange = this.exchangeFactory(handle, state.config.workspaceSlug || null);
    await exchange.checkPermission();
    const workspace = await exchange.workspace();
    if (workspace.id !== state.config.workspace.id) throw new Error('共享目录的工作区标识已更改，请重新连接，避免混用书签。');
    if (typeof exchange.listBackups !== 'function') return [];
    const backups = await exchange.listBackups();
    const selfLabel = state.config.label || await this.label;
    return backups.map(item => ({
      ...item,
      label: item.actor === state.actor
        ? `${selfLabel}（本端）`
        : (state.status.peers || []).find(peer => peer.actor === item.actor)?.label || `设备 #${item.actor.slice(0, 6)}`,
    }));
  }

  async readBackupSource({ name, backup } = {}) {
    if (backup !== undefined && backup !== null) return validateBackupPayload(backup);
    if (!name) throw new Error('请指定要恢复的备份快照或上传备份文件。');
    const state = await this.load();
    if (!state.config.workspace) throw new Error('尚未连接共享目录。');
    const handle = await this.store.get('directory');
    if (!handle) throw Object.assign(new Error('共享目录记录不存在，请重新选择目录。'), { code: 'permission' });
    const exchange = this.exchangeFactory(handle, state.config.workspaceSlug || null);
    await exchange.checkPermission();
    const workspace = await exchange.workspace();
    if (workspace.id !== state.config.workspace.id) throw new Error('共享目录的工作区标识已更改，请重新连接，避免混用书签。');
    if (typeof exchange.readBackup !== 'function') throw new Error('当前交换存储不支持读取历史备份。');
    return exchange.readBackup(name);
  }

  // Export the visible tree with up-to-date local identities for an attached Profile.
  async exportBackup() {
    await this.ensureNoFolderImport();
    const state = await this.load();
    const readOpts = bookmarkReadOptions(state);
    const snapshot = await this.bookmarks.read(state.bindings, state.pendingApply?.id, readOpts);
    // Leave first attachment to the merge-before-capture path in run().
    if (state.config.workspace && state.observed) {
      await captureLocal(state, snapshot);
      await this.save(state);
    }
    const scopedOrExcluded = readOpts.scope === 'folder' || readOpts.excludedNativeIds.length > 0;
    const tree = scopedOrExcluded ? writableBackupTree(snapshot, readOpts) : snapshot.tree;
    return { schema: 1, createdAt: Date.now(), tree, ...snapshotMetadata(state, snapshot) };
  }

  async listLocalFolders() {
    const state = await this.load();
    return this.bookmarks.listFolders(state);
  }

  // Detach newly excluded subtrees locally without broadcasting deletions to peers.
  async setExcludedFolders(nativeIds = []) {
    await this.ensureNoFolderImport();
    const state = await this.load();
    if (state.pendingApply) throw new Error('当前有未完成的书签应用任务，请等待同步完成后再修改排除目录。');
    if ((state.config.workspace?.scope || 'full') === 'folder') {
      throw new Error('当前工作区处于“仅同步指定文件夹”模式，无需配置本地排除目录。');
    }
    if (!Array.isArray(nativeIds) || nativeIds.some(id => typeof id !== 'string' || !id)) {
      throw new Error('排除目录列表无效。');
    }
    const unique = [...new Set(nativeIds)];
    const snapshot = await this.bookmarks.read(state.bindings, undefined, { excludedNativeIds: unique });
    if (state.observed) await captureLocal(state, snapshot);
    else refreshExcludedFolders(state, snapshot, { deferIdentities: true });
    await this.save(state);
    return summary(state);
  }

  async previewOverwrite({ direction } = {}) {
    const { state, key, target, remote } = await this.prepareOverwrite({ direction });
    const plan = await this.bookmarks.plan(state, target);
    const details = typeof this.bookmarks.describePlan === 'function'
      ? await this.bookmarks.describePlan(state, target, 60)
      : [];
    return {
      key, direction, plan, details,
      workspacePlan: describeWorkspaceRestore(remote, target),
    };
  }

  async prepareOverwrite({ direction }) {
    if (!['push', 'pull'].includes(direction)) throw new Error('不支持的单向覆盖方向。');
    await this.ensureNoFolderImport();
    const state = await this.load();
    if (!state.config.workspace) {
      throw Object.assign(new Error('执行单向覆盖前请先连接共享目录。'), { code: 'backup-workspace-required' });
    }
    const readOpts = bookmarkReadOptions(state);
    const before = await this.bookmarks.read(state.bindings, state.pendingApply?.id, readOpts);
    const exchange = await this.openWorkspace(state);
    const workspace = await readWorkspace(exchange, state.config.workspace.id);
    if (direction === 'pull' && !workspace.merged.length) {
      throw Object.assign(new Error('共享工作区暂无已发布书签，无法以工作区覆盖本端。'), { code: 'overwrite-empty-workspace' });
    }
    const key = await digest(['overwrite', direction, state.config.workspace.id, state.config.connectionRevision,
      state.config.scopeFolderId || null, state.config.excludedNativeIds || [], before.roots,
      packState({ vector: state.vector, records: state.records, pendingApply: state.pendingApply,
        conflicts: state.conflicts, resolvedConflicts: state.resolvedConflicts, observed: state.observed,
        bindings: state.bindings, nativeRoots: state.nativeRoots }),
      workspace.merged.map(source => [source.name, source.archiveKey, source.document])]);
    if (state.observed) await captureLocal(state, before);
    await this.mergeWorkspace(state, before, workspace);
    const remote = workspaceTree(workspace.merged);
    const projected = direction === 'push'
      ? projectLocalOverwrite(state, before, remote)
      : { ...remote, unavailable: new Set(backupCoverage(state, before).unavailableIds) };
    stageBackupRestore(state, projected, remote);
    const protectedIds = projected.unavailable;
    const target = materialize(sharedReplicaState(state, remote, protectedIds));
    return { direction, state, key, before, exchange, workspace, remote, protectedIds, target };
  }

  async executeOverwrite({ direction, consentKey, recoveryOptions } = {}) {
    const { state, before, exchange, workspace, key, remote, protectedIds, target } = await this.prepareOverwrite({ direction });
    if (!consentKey || consentKey !== key) {
      throw Object.assign(new Error('书签状态或工作区已变化，请重新预览后再确认覆盖。'), { code: 'overwrite-changed' });
    }
    const publication = preparePublication(state, workspace.snapshots, workspace.covered, workspace.damagedPredecessors);
    const guard = normalizeSafeguard(state.config.safeguard);
    let document = validatePublication(state, publication, remote, protectedIds);
    const approved = guard.enabled ? await outgoingBatch(state, target, remote, guard) : null;
    await this.backupBeforeApply(state, exchange, before);
    state.status.peers = await summarizePeers(workspace.active, state.actor);
    state.status.usesArchivedData = workspace.merged.some(source => source.archiveKey);
    state.status.safeguard = null;
    delete state.pendingSafeguard;
    const plan = await this.bookmarks.plan(state, target);
    const needsApply = plan.total > 0 || before.roots.some(root => root.staged);
    if (needsApply) await this.checkpointApply(state);
    else state.pendingApply = null;
    try {
      if (needsApply) {
        await this.applyBookmarks(state, target);
        document = validatePublication(state, publication, remote, protectedIds);
        const outgoing = guard.enabled ? await outgoingBatch(state, materialize(document), remote, guard) : null;
        if (outgoing && outgoing.fingerprint !== approved?.fingerprint) {
          await this.saveSafeguard(state, [outgoing], null, true);
          return summary(state, recoveryOptions);
        }
      }
      await this.publishWorkspace(state, exchange, workspace, publication, document, true);
      const reason = direction === 'push' ? '以本端覆盖工作区' : '以工作区覆盖本端';
      return await this.finishSync(state, reason, recoveryOptions, true);
    } catch (error) {
      return this.saveSyncError(state, error, recoveryOptions, !state.pendingApply);
    }
  }

  async previewBackupRestore({ name, backup, mode = 'replace' } = {}) {
    const { payload, state, key, target, remote, children } = await this.prepareBackupRestore({ name, backup, mode });
    let plan, details;
    if (mode === 'replace') {
      plan = await this.bookmarks.plan(state, target);
      details = typeof this.bookmarks.describePlan === 'function'
        ? await this.bookmarks.describePlan(state, target, 60)
        : [];
    } else {
      const preview = describeFolderImport(children);
      const total = preview.creates;
      plan = { creates: total, updates: 0, moves: 0, removes: 0, reorders: 0, total };
      details = preview.details;
    }
    return {
      key, mode, name: name || null, createdAt: payload.createdAt,
      bookmarks: payload.bookmarks, folders: payload.folders, plan, details,
      workspacePlan: remote ? describeWorkspaceRestore(remote, target) : null,
    };
  }

  // Preview and execution use the same captured local tree and verified replica set.
  async prepareBackupRestore({ name, backup, mode }) {
    if (!['replace', 'folder'].includes(mode)) throw new Error('不支持的恢复模式。');
    await this.ensureNoFolderImport();
    const state = await this.load();
    if (mode === 'replace' && !state.config.workspace) {
      throw Object.assign(new Error('整树回滚前需要连接可写的共享目录，用于保存当前书签。'),
        { code: 'backup-workspace-required' });
    }
    const payload = await this.readBackupSource({ name, backup });
    const before = mode === 'replace'
      ? await this.bookmarks.read(state.bindings, state.pendingApply?.id, bookmarkReadOptions(state))
      : await this.bookmarks.read(state.bindings, state.pendingApply?.id);
    const exchange = mode === 'replace' ? await this.openWorkspace(state) : null;
    const workspace = exchange ? await readWorkspace(exchange, state.config.workspace.id) : null;
    const key = await digest(['backup-restore', mode, state.config.workspace?.id, state.config.connectionRevision,
      name || 'upload', payload.createdAt, before.roots, payload.tree, payload.virtualRoots, payload.coverage, payload.recordIds,
      mode === 'replace' ? packState({ vector: state.vector, records: state.records, pendingApply: state.pendingApply,
        conflicts: state.conflicts, resolvedConflicts: state.resolvedConflicts, observed: state.observed,
        bindings: state.bindings, nativeRoots: state.nativeRoots }) : null,
      workspace?.merged.map(source => [source.name, source.archiveKey, source.document])]);
    if (mode === 'folder') return { payload, state, key, before, children: folderImportPlan(payload.tree) };

    if (state.observed) await captureLocal(state, before);
    await this.mergeWorkspace(state, before, workspace);
    const remote = workspaceTree(workspace.merged);
    const projected = projectBackupTree(payload, state, before);
    stageBackupRestore(state, projected, remote);
    const protectedIds = projected.unavailable;
    const target = materialize(sharedReplicaState(state, remote, protectedIds));
    return { payload, state, key, before, exchange, workspace, remote, protectedIds, target };
  }

  // Validate the approved rollback before saving its apply checkpoint.
  async restoreBackup({ name, backup, mode = 'replace', consentKey, recoveryOptions } = {}) {
    const { payload, state, before, exchange, workspace, key, remote, protectedIds, target, children } =
      await this.prepareBackupRestore({ name, backup, mode });
    if (!consentKey || consentKey !== key) {
      throw Object.assign(new Error('书签状态或工作区已变化，请重新预览后再确认恢复。'), { code: 'backup-changed' });
    }
    if (mode === 'folder') {
      const parent = before.roots.find(root => !root.virtual && root.root === 'root:other') ||
        before.roots.find(root => !root.virtual);
      if (!parent) throw new Error('没有可写的收藏夹根目录。');
      const stamp = new Date(payload.createdAt || Date.now()).toLocaleString('zh-CN', { hour12: false }).replaceAll('/', '-');
      const task = { id: crypto.randomUUID(), parentId: parent.id, title: `BookMarkSync 恢复 ${stamp}`, children,
        startedWithErrorAt: state.status.error?.at ?? null };
      await this.store.set('folderImport', task);
      return this.completeFolderImport(state, task, recoveryOptions);
    }

    const publication = preparePublication(state, workspace.snapshots, workspace.covered, workspace.damagedPredecessors);
    const guard = normalizeSafeguard(state.config.safeguard);
    validatePublication(state, publication, remote, protectedIds);
    const approved = guard.enabled ? await outgoingBatch(state, target, remote, guard) : null;
    await this.backupBeforeApply(state, exchange, before);
    state.status.safeguard = null;
    delete state.pendingSafeguard;
    await this.checkpointApply(state);
    try {
      await this.applyBookmarks(state, target);
      const document = validatePublication(state, publication, remote, protectedIds);
      const outgoing = guard.enabled ? await outgoingBatch(state, materialize(document), remote, guard) : null;
      if (outgoing && outgoing.fingerprint !== approved?.fingerprint) {
        await this.saveSafeguard(state, [outgoing], null, true);
        return summary(state, recoveryOptions);
      }
      await this.publishWorkspace(state, exchange, workspace, publication, document, true);
      return await this.finishSync(state, '回滚历史快照', recoveryOptions, true);
    } catch (error) {
      return this.saveSyncError(state, error, recoveryOptions, !state.pendingApply);
    }
  }

  async ensureNoFolderImport() {
    if (await this.store.get('folderImport')) {
      throw Object.assign(new Error('有未完成的文件夹导入，请先继续原任务。'), { code: 'backup-import-pending' });
    }
  }

  async resumeFolderImport(recoveryOptions) {
    const task = await this.store.get('folderImport');
    const state = await this.load();
    return task ? this.completeFolderImport(state, task, recoveryOptions) : summary(state, recoveryOptions);
  }

  // Abandon the requested task and keep edits already made in the browser.
  async discardFolderImport(taskId, recoveryOptions) {
    const task = await this.store.get('folderImport');
    if (!task || task.id !== taskId) {
      throw Object.assign(new Error('待处理的导入任务已变化，请重新查看。'), { code: 'backup-import-changed' });
    }
    return this.finishFolderImport(await this.load(), task, recoveryOptions);
  }

  // Keep the staged subtree out of normal sync until the native import completes.
  async completeFolderImport(state, task, recoveryOptions) {
    await this.bookmarks.importTreeToFolder(task, async containerId => {
      task.containerId = containerId;
      await this.store.set('folderImport', task);
    });
    const snapshot = await this.bookmarks.read(state.bindings, state.pendingApply?.id);
    verifyFolderImport(snapshot, task);
    return this.finishFolderImport(state, task, recoveryOptions, snapshot);
  }

  async finishFolderImport(state, task, recoveryOptions, snapshot) {
    if (state.observed || !state.config.workspace) {
      const readOpts = bookmarkReadOptions(state);
      const useRaw = readOpts.scope === 'full' && !readOpts.excludedNativeIds.length;
      const captured = (useRaw && snapshot)
        ? snapshot
        : await this.bookmarks.read(state.bindings, state.pendingApply?.id, readOpts);
      await captureLocal(state, captured);
      if (state.status.phase === 'preview') state.status.previewCounts = countObserved(state.observed);
    }
    if (state.status.error && (state.status.error.code === 'folder-import' ||
        (state.status.phase === 'error' && state.status.error.at !== task.startedWithErrorAt))) {
      state.status.error = null;
      if (state.status.phase === 'error') {
        state.status.phase = state.config.enabled ? 'ready' : 'paused';
        state.status.message = state.config.enabled ? '自动同步已启用。' : '自动同步已暂停。';
      }
    }
    await this.store.setMany([['state', packState(state)], ['folderImport', null]]);
    return { ...summary(state, recoveryOptions), folderImportPending: false };
  }

  // Open the selected workspace and verify its identity before using its files.
  async openWorkspace(state) {
    const handle = await this.store.get('directory');
    if (!handle) throw Object.assign(new Error('共享目录记录不存在，请重新选择目录。'), { code: 'permission' });
    const exchange = this.exchangeFactory(handle, state.config.workspaceSlug || null);
    await exchange.checkPermission();
    const workspace = await exchange.workspace();
    if (workspace.id !== state.config.workspace.id) throw new Error('共享目录的工作区标识已更改，请重新连接，避免混用书签。');
    state.config.workspace = workspace;
    return exchange;
  }

  // Reuse backup validation only for the current directory connection and worker.
  async backupBeforeApply(state, exchange, snapshot) {
    const { connectionRevision, workspace } = state.config;
    const connection = connectionRevision || workspace.id;
    if (this.backupConnection !== connection) {
      this.backupConnection = connection;
      this.backupChecks.clear();
    }
    await exchange.backup(state.actor, writableBackupTree(snapshot, bookmarkReadOptions(state)), {
      ...snapshotMetadata(state, snapshot), validationCache: this.backupChecks,
    });
  }

  // Compute against a temporary merge. Persist it only when the batch is approved.
  async run({ preview = false, force = false, reason = '自动同步', deletedPage, allowLargeChange } = {}) {
    const committed = await this.load();
    if (committed.pendingApply?.restoreIds && !preview) {
      const result = await this.finishLocalRestore(committed, deletedPage, { resume: true });
      if (committed.pendingApply || (!committed.config.enabled && !force)) return result;
    }
    if (!committed.config.workspace || (!committed.config.enabled && !preview && !force)) return summary(committed, deletedPage);
    let state = committed;
    let clearReplay = false;
    try {
      const importing = await this.store.get('folderImport');
      if (importing) {
        if (preview) return { ...summary(committed, deletedPage), folderImportPending: true, folderImportId: importing.id };
        try { return await this.completeFolderImport(committed, importing, deletedPage); }
        catch (error) {
          const result = await this.saveSyncError(committed, error, deletedPage, false, 'folder-import');
          return { ...result, folderImportPending: true, folderImportId: importing.id };
        }
      }
      const before = await this.bookmarks.read(committed.bindings, committed.pendingApply?.id, bookmarkReadOptions(committed));
      if (committed.observed) {
        await captureLocal(committed, before);
        await this.save(committed);
      }
      const exchange = await this.openWorkspace(committed);
      const workspace = await readWorkspace(exchange, committed.config.workspace.id);
      const { snapshots, active, merged, covered, damagedPredecessors } = workspace;
      const candidate = this.withEditActor(structuredClone(committed));
      await this.mergeWorkspace(candidate, before, workspace);
      const publication = preparePublication(candidate, snapshots, covered, damagedPredecessors);
      let remote;
      const shared = () => remote ||= workspaceTree(merged);
      const publicDocument = (local, snapshot) => {
        releaseRootOrderDrafts(local);
        // Held observations are local recovery state while their native roots are absent.
        const { unavailableIds } = backupCoverage(local, snapshot);
        const protectedIds = unavailableIds.length || local.config.excludedRecordIds?.length;
        return validatePublication(local, publication, protectedIds ? shared() : null, unavailableIds);
      };
      let document;
      try { document = publicDocument(candidate, before); }
      catch (error) {
        // On a failed first merge, save only the actual local library.
        if (!committed.observed) await captureLocal(committed, before);
        throw error;
      }
      const target = materialize(document);
      const plan = await this.bookmarks.plan(candidate, target);
      const planDetails = await this.bookmarks.describePlan?.(candidate, target) || [];
      Object.assign(committed.status, {
        peers: await summarizePeers(active, candidate.actor),
        usesArchivedData: merged.some(source => source.archiveKey),
        plan, planDetails, ignored: before.ignored, repairs: target.repairs,
      });
      if (preview) {
        Object.assign(committed.status, {
          phase: 'preview', safeguard: null,
          previewCounts: countObserved(candidate.observed),
          message: committed.status.lastSync
            ? '合并预览已更新，尚未应用。可点击“恢复自动同步”或“立即同步”。'
            : '目录已连接。首次同步将合并两端现有书签，点击“开始自动同步”应用。',
        });
        await this.save(committed);
        return summary(committed, deletedPage);
      }
      const guard = normalizeSafeguard(committed.config.safeguard);
      const checkOutgoing = (state, target) => {
        if (!guard.enabled || !merged.length) return null;
        const pending = state.pendingSafeguard?.batches.some(batch => batch.direction === 'outgoing');
        if (!pending && Object.values(state.records).filter(record => record.deleted?.value).length < guard.minCount) return null;
        return outgoingBatch(state, target, shared(), guard);
      };
      const incoming = guard.enabled ? await incomingBatch(this.bookmarks, candidate, target, guard) : null;
      const outgoing = await checkOutgoing(candidate, target);
      const batches = [incoming, outgoing].filter(Boolean);
      if (batches.length) {
        const alert = await buildSafeguard(committed, batches);
        if (typeof allowLargeChange !== 'string' || allowLargeChange !== alert.token) {
          if (!committed.observed) committed.status.previewCounts = countObserved(candidate.observed);
          await this.saveSafeguard(committed, batches, alert);
          return summary(committed, deletedPage);
        }
      }
      const { actorHealed } = candidate.status;
      candidate.status = { ...committed.status, safeguard: null };
      delete candidate.pendingSafeguard;
      if (actorHealed) candidate.status.actorHealed = actorHealed;
      delete candidate.status.previewCounts;
      if (plan.total || before.roots.some(root => root.staged)) {
        await this.backupBeforeApply(candidate, exchange, before);
        await this.checkpointApply(candidate);
        state = candidate;
        const after = await this.applyBookmarks(state, target);
        clearReplay = true;
        document = publicDocument(state, after);
        const finalOutgoing = await checkOutgoing(state, materialize(document));
        if (finalOutgoing && finalOutgoing.fingerprint !== outgoing?.fingerprint) {
          await this.saveSafeguard(state, [finalOutgoing], null, true);
          return summary(state, deletedPage);
        }
      } else {
        state = candidate;
        clearReplay = Boolean(state.pendingApply);
        state.pendingApply = null;
      }
      await this.publishWorkspace(state, exchange, workspace, publication, document, clearReplay);
      return await this.finishSync(state, reason, deletedPage, clearReplay);
    } catch (error) {
      return this.saveSyncError(state, error, deletedPage, clearReplay);
    }
  }

  // Persist the alert against the latest committed records and native bindings.
  async saveSafeguard(state, batches, alert, clearReplay = false) {
    const safeguard = alert || await buildSafeguard(state, batches);
    const primary = batches[0];
    state.pendingSafeguard = { fingerprint: safeguard.fingerprint, token: safeguard.token, at: safeguard.at,
      batches: batches.map(({ direction, ids }) => ({ direction, ids })) };
    state.status.phase = 'safeguard';
    state.status.safeguard = safeguard;
    state.status.planDetails = batches.flatMap(batch => batch.details);
    state.status.message = batches.length > 1
      ? '安全熔断同时拦截了拉取和发布的删除，请确认两份清单。'
      : primary.direction === 'incoming'
        ? '安全熔断已拦截对端删除，请检查清单后再决定是否应用。'
        : '安全熔断已停止发布本端删除，请检查清单后再决定是否发布。';
    state.status.error = null;
    await this.save(state, clearReplay);
  }

  // Persist a replay checkpoint before the first native bookmark mutation.
  async checkpointApply(state, details = {}) {
    state.pendingApply = { id: crypto.randomUUID(), records: snapshotRecords(state.records), ...details };
    await this.save(state, true);
  }

  async applyBookmarks(state, target) {
    const pending = state.pendingApply;
    const after = await this.bookmarks.apply(state, target, {
      saveProgress: event => this.saveApplyProgress(pending, event),
      saveLateEdits: () => this.save(state),
      saveReorders: reorders => this.store.set('reorderCheckpoint', { id: pending.id, reorders }),
    });
    await captureLocal(state, after);
    // Persist the reconciliation together with the observed native outcome.
    for (const key of pending.conflictKeys || []) {
      const conflict = state.conflicts.find(item => item.key === key);
      if (conflict && appliedConflictVersion(state.observed, conflict)) dismissConflictModel(state, key);
    }
    state.pendingApply = null;
    return after;
  }

  // Publish the verified document before removing any predecessor evidence.
  async publishWorkspace(state, exchange, workspace, publication, document, clearReplay) {
    const { active, covered, snapshots, damagedPredecessors } = workspace;
    const hash = await digest(document);
    const previous = active.find(source => source.name === state.publishedFile);
    const shouldPublish = hash !== state.publishedHash || !previous ||
      JSON.stringify(previous.document.publication?.archives || []) !== JSON.stringify(covered);
    if (shouldPublish) {
      const name = replicaFileName(state.actor, publication.id);
      state.pendingPublish = { name, hash, seq: state.vector[state.actor] || 0 };
      await this.save(state, clearReplay);
      await exchange.write(name, { ...document, publication });
      finishPublication(state);
    }
    clearPublishedRootOrders(state);
    if (shouldPublish) await this.save(state);
    let deferred = false;
    for (const old of damagedPredecessors) {
      if (!await tryRemovePublication(exchange, old)) deferred = true;
    }
    if (deferred) return;
    if (shouldPublish) {
      const archived = new Set(snapshots.filter(source => source.archived).map(source => source.name));
      for (const old of publication.replaces) {
        if (!archived.has(old)) await tryRemovePublication(exchange, old);
      }
    }
    await exchange.cleanupArchivedPublications?.(snapshots);
  }

  async finishSync(state, reason, deletedPage, clearReplay) {
    state.status.phase = state.config.enabled ? 'ready' : 'paused';
    state.status.safeguard = null;
    delete state.status.previewCounts;
    state.status.message = state.config.enabled ? '已同步，后台自动检查中。' : '本次同步完成，自动同步仍暂停。';
    state.status.lastSync = Date.now();
    if (reason.includes('收藏夹管理器')) state.status.lastManagerSync = state.status.lastSync;
    state.status.reason = reason;
    state.status.error = null;
    await this.save(state, clearReplay);
    return summary(state, deletedPage);
  }

  async saveSyncError(state, error, deletedPage, clearReplay, code) {
    state.status.phase = isDirectoryPermissionError(error) ? 'permission' : 'error';
    state.status.safeguard = null;
    state.status.message = state.status.phase === 'permission'
      ? '共享目录的读写授权不可用。请打开设置点击“恢复目录授权”；本地书签已保留。'
      : error.message || String(error);
    state.status.error = { name: error.name, message: state.status.message, at: Date.now(), ...(code ? { code } : {}) };
    await this.save(state, clearReplay);
    return summary(state, deletedPage);
  }

  // First attachment matches native bookmarks against already merged records.
  async mergeWorkspace(state, before, { snapshots, active, merged }) {
    await this.recoverPublication(state, snapshots, active);
    for (const source of merged) mergeDocument(state, source.decoded);
    if (!state.observed) await captureLocal(state, before);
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

  async summary(deletedPage) {
    const state = await this.load();
    const task = await this.store.get('folderImport');
    return { ...summary(state, deletedPage), folderImportPending: Boolean(task), folderImportId: task?.id };
  }
}

// Native privacy choices belong to the Profile. Logical identities are local
// observations of one workspace and may only be reused when returning to it.
function exclusionsForWorkspace(config, workspaceId) {
  if (!config.excludedFolders?.length && !config.workspaceExclusions) return {};
  const current = config.excludedFolders || [];
  const workspaceExclusions = { ...config.workspaceExclusions };
  if (config.workspace?.id && current.length) workspaceExclusions[config.workspace.id] = current;
  const cached = new Map((workspaceExclusions[workspaceId] || []).map(entry => [entry.nativeId, entry]));
  const excludedNativeIds = config.excludedNativeIds || [];
  for (const { nativeId, title } of current) {
    if (!cached.has(nativeId)) cached.set(nativeId, { nativeId, title });
  }
  delete workspaceExclusions[workspaceId];
  return { workspaceExclusions, excludedNativeIds, excludedFolders: [...cached.values()] };
}

function verifySingleScope(connection, requested, actual) {
  if (connection === 'single' && requested && requested !== actual) {
    throw Object.assign(new Error('另一端已使用不同的同步范围创建工作区，请重新打开目录选择器。'),
      { code: 'workspace-scope-changed' });
  }
}

// An empty, not yet created native folder is enough for connection preflight.
function emptyScopeSnapshot(name, excludedNativeIds) {
  return { roots: [{ id: 'new-scope', root: 'root:toolbar', kind: 'folder', title: name || 'BookMarkSync 共享',
    url: null, dateAdded: 0, syncing: false, children: [] }], ignored: 0, scope: 'folder', excludedNativeIds };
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

function appliedConflictVersion(observed, { id, field, loser }) {
  const node = Object.hasOwn(observed, id) ? observed[id] : undefined;
  if (field === 'deleted') return (!node) === loser.value;
  if (field === 'url' && node) return sameBookmarkUrl(node.url, loser.value);
  return node?.[field] === loser.value;
}

// The publish guard compares the candidate against the replica set read this round.
function workspaceTree(sources) {
  const state = freshState();
  for (const source of sources) mergeDocument(state, source.decoded);
  return { ...materialize(state), records: state.records, conflicts: state.conflicts, resolvedConflicts: state.resolvedConflicts };
}

function countObserved(observed) {
  let bookmarks = 0, folders = 0;
  for (const [id, node] of Object.entries(observed || {})) {
    if (ROOTS.includes(id)) continue;
    if (node.kind === 'folder') folders++;
    else bookmarks++;
  }
  return { bookmarks, folders };
}

async function deletionBatch(state, direction, ids, baseline, guard, describe) {
  if (!ids.length) return null;
  const previous = state.pendingSafeguard?.batches.find(batch => batch.direction === direction);
  const overLimit = ids.length >= guard.minCount && baseline >= guard.minCount && ids.length / baseline >= guard.ratio;
  // Retain protection while any member of an unconfirmed batch is still being deleted.
  const pending = !overLimit && previous?.ids ? new Set(previous.ids) : null;
  if (!overLimit && (!previous || (pending && !ids.some(id => pending.has(id))))) return null;
  const selection = ids.slice().sort();
  const fingerprint = await digest([direction, selection.map(id => [id, state.records[id].deleted.stamp])]);
  if (!overLimit && !pending && previous.fingerprint !== fingerprint) return null;
  return { direction, ids: selection, fingerprint, removes: selection.length, baseline, ratio: selection.length / baseline,
    details: selection.slice(0, 60).map(id => ({ op: 'remove', direction, ...describe(id) })) };
}

function incomingBatch(bookmarks, state, target, guard) {
  const { baseline, ids } = bookmarks.removalScope(state, target);
  return deletionBatch(state, 'incoming', ids, baseline, guard, id => {
    const node = state.observed[id];
    return { kind: node.kind, title: node.title || '未命名', parentTitle: resolveFolderPath(state.records, node.parent) };
  });
}

function outgoingBatch(state, target, remote, guard) {
  const ids = Object.keys(remote.nodes);
  return deletionBatch(state, 'outgoing', ids.filter(id => !Object.hasOwn(target.nodes, id)), ids.length, guard, id => {
    const node = remote.nodes[id];
    return { kind: node.kind, title: node.title || '未命名', parentTitle: resolveFolderPath(remote.records, node.parent) };
  });
}

// The persisted pending alert is the only source of a valid confirmation.
async function buildSafeguard(state, batches) {
  const fingerprint = await digest(['safeguard', state.config.workspace.id, state.config.connectionRevision,
    batches.map(batch => batch.fingerprint)]);
  const previous = state.pendingSafeguard;
  const token = previous?.fingerprint === fingerprint ? previous.token : crypto.randomUUID();
  const counts = batches.map(({ direction, removes, baseline, ratio, fingerprint }) => ({ direction, removes, baseline, ratio, fingerprint }));
  return { ...counts[0], direction: counts.length > 1 ? 'both' : counts[0].direction,
    batches: counts, fingerprint, token, at: previous?.token === token ? previous.at : Date.now() };
}

// Keep local private edits in the Profile. The wire view uses the verified
// workspace versions, including tombstones and prior conflict resolutions.
function sharedReplicaState(state, remote, unavailable = []) {
  const protectedIds = protectedRecordIds(state, unavailable);
  if (!remote || !protectedIds.size) return state;
  const records = { ...state.records };
  for (const id of protectedIds) {
    if (Object.hasOwn(remote.records, id)) records[id] = remote.records[id];
    else delete records[id];
  }
  const conflicts = [...state.conflicts.filter(item => !protectedIds.has(item.id)),
    ...remote.conflicts.filter(item => protectedIds.has(item.id))].slice(0, 200);
  const isProtectedKey = key => protectedIds.has(key.split(':', 1)[0]);
  const resolvedConflicts = [...new Set([...(state.resolvedConflicts || []).filter(key => !isProtectedKey(key)),
    ...remote.resolvedConflicts.filter(isProtectedKey)])].sort();
  return { ...state, records, conflicts, resolvedConflicts };
}

function protectedRecordIds(state, unavailable) {
  return new Set([...unavailable, ...(state.config.excludedRecordIds || [])]);
}

// A returning root resumes its own pending order against the merged siblings.
function releaseRootOrderDrafts(state) {
  for (const [nativeId, { role, children, held }] of Object.entries(state.rootOrderDrafts || {})) {
    if (!held || !state.observed[role]?.nativeIds.includes(nativeId)) continue;
    const visible = children.filter(id => state.observed[id]?.rootNativeId === nativeId &&
      state.records[id]?.parent.value === role && !state.records[id].deleted.value);
    const order = mergeChildOrder(state.records[role].children.value, visible, true);
    changeFields(state, role, { children: order });
  }
}

function clearPublishedRootOrders(state) {
  if (!state.rootOrderDrafts) return;
  for (const [nativeId, { role }] of Object.entries(state.rootOrderDrafts)) {
    if (state.observed[role]?.nativeIds.includes(nativeId)) delete state.rootOrderDrafts[nativeId];
  }
}

// Order is stored on the parent. Start from the shared slots for protected
// children and apply only the order of children outside that boundary.
function projectProtectedOrders(state, remote, protectedIds) {
  if (!protectedIds.size) return;
  for (const [id, record] of Object.entries(state.records)) {
    if (protectedIds.has(id) || !record.children) continue;
    const current = record.children.value;
    const shared = remote.records[id]?.children;
    const baseline = shared?.value || [];
    if (!current.some(child => protectedIds.has(child)) && !baseline.some(child => protectedIds.has(child))) continue;

    const visible = current.filter(child => !protectedIds.has(child));
    const visibleIds = new Set(visible);
    const order = mergeChildOrder(baseline.filter(child => visibleIds.has(child) ||
      (protectedIds.has(child) && Object.hasOwn(remote.records, child))), visible, true);
    if (shared && sameOrder(order, baseline)) record.children = shared;
    else changeFields(state, id, { children: order }, Date.now(), { replaceOrderVersions: true });
  }
}

function validatePublication(state, publication, remote, unavailable = []) {
  if (remote) projectProtectedOrders(state, remote, protectedRecordIds(state, unavailable));
  const document = makeDocument(sharedReplicaState(state, remote, unavailable), { compact: true });
  validateDocument({ ...document, publication }, state.config.workspace.id);
  return document;
}

// Advance causal versions only for changes required by this backup snapshot.
function stageBackupRestore(state, projected, remote) {
  const now = Date.now();
  const unavailable = projected.unavailable;
  let { nodes, children } = projected;
  for (const id of unavailable) {
    for (const child of children[id] || []) unavailable.add(child);
    for (const child of remote.children[id] || []) unavailable.add(child);
  }
  if (unavailable.size) {
    // Reinsert these items at their shared positions, including descendants
    // absent from the input. The copy also keeps the raw workspace tree immutable.
    nodes = Object.fromEntries(Object.entries(nodes).filter(([id]) => !unavailable.has(id)));
    children = Object.fromEntries(Object.entries(children).filter(([id]) => !unavailable.has(id))
      .map(([id, order]) => [id, order.filter(child => !unavailable.has(child))]));
    retainUncoveredBookmarks(nodes, children, remote, unavailable);
  }
  for (const [id, node] of Object.entries(nodes)) {
    if (unavailable.has(id)) continue;
    const fields = { title: node.title, url: node.url, parent: node.parent, deleted: false };
    if (!Object.hasOwn(state.records, id)) {
      fields.kind = node.kind;
      fields.children = children[id] || [];
    } else if (node.kind === 'folder') fields.children = children[id];
    changeFields(state, id, fields, now);
  }
  for (const [id, record] of Object.entries(state.records)) {
    if (!ROOTS.includes(id) && !unavailable.has(id) && !Object.hasOwn(nodes, id) && !record.deleted.value) {
      changeFields(state, id, { deleted: true }, now);
    }
  }
  for (const role of ROOTS) changeFields(state, role, { children: children[role] || [] }, now);
}

function projectLocalOverwrite(state, snapshot, remote) {
  const nodes = {};
  const children = Object.fromEntries(ROOTS.map(role => [role, []]));
  for (const [id, node] of Object.entries(state.observed || {})) {
    if (ROOTS.includes(id)) {
      children[id] = [...(node.children || [])];
      continue;
    }
    nodes[id] = { id, kind: node.kind, title: node.title, url: node.url, parent: node.parent, deleted: false };
    children[id] = [...(node.children || [])];
  }
  const currentCoverage = backupCoverage(state, snapshot);
  const unavailable = new Set(currentCoverage.unavailableIds);
  for (const role of currentCoverage.incompleteRoles) {
    const ids = new Set(remote.children[role]);
    for (const id of ids) {
      if (!Object.hasOwn(nodes, id)) unavailable.add(id);
      else for (const child of remote.children[id]) ids.add(child);
    }
  }
  return { nodes, children, unavailable };
}

function describeWorkspaceRestore(remote, target) {
  const plan = { creates: 0, updates: 0, moves: 0, removes: 0, reorders: 0 };
  const removed = [];
  const details = [];
  const push = entry => { if (details.length < 60) details.push(entry); };
  const parentTitle = (records, parent) => resolveFolderPath(records, parent);
  for (const [id, node] of Object.entries(target.nodes)) {
    if (!Object.hasOwn(remote.nodes, id)) {
      plan.creates++;
      push({ op: 'create', direction: 'outgoing', kind: node.kind, title: node.title || '未命名',
        parentTitle: Object.hasOwn(ROOT_NAMES, node.parent) ? ROOT_NAMES[node.parent]
          : (Object.hasOwn(target.nodes, node.parent) ? target.nodes[node.parent].title : '其他收藏夹') });
      continue;
    }
    const previous = remote.nodes[id];
    if (node.title !== previous.title || node.url !== previous.url) {
      plan.updates++;
      push({ op: 'update', direction: 'outgoing', kind: node.kind, title: node.title || '未命名',
        parentTitle: parentTitle(remote.records, node.parent) });
    }
    if (node.parent !== previous.parent) {
      plan.moves++;
      push({ op: 'move', direction: 'outgoing', kind: node.kind, title: node.title || '未命名',
        parentTitle: Object.hasOwn(ROOT_NAMES, node.parent) ? ROOT_NAMES[node.parent]
          : (Object.hasOwn(target.nodes, node.parent) ? target.nodes[node.parent].title : '其他收藏夹') });
    }
  }
  for (const [id, node] of Object.entries(remote.nodes)) {
    if (Object.hasOwn(target.nodes, id)) continue;
    plan.removes++;
    const entry = { op: 'remove', kind: node.kind, title: node.title || '未命名',
      parentTitle: parentTitle(remote.records, node.parent) };
    if (removed.length < 60) removed.push(entry);
    push({ ...entry, direction: 'outgoing' });
  }
  for (const [id, ids] of Object.entries(target.children)) {
    if (Object.hasOwn(remote.children, id) && !sameRelativeOrder(remote.children[id], ids)) {
      plan.reorders++;
      push({ op: 'reorder', direction: 'outgoing', kind: 'folder',
        title: Object.hasOwn(ROOT_NAMES, id) ? ROOT_NAMES[id] : (target.nodes[id]?.title || '未命名'), parentTitle: '' });
    }
  }
  return { ...plan, total: Object.values(plan).reduce((sum, amount) => sum + amount, 0), removed, details };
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
  const covered = new Set(activeReplicas(snapshots).flatMap(source => source.document.publication?.archives || []));
  const { sources = [], unreadable = new Map() } = await exchange.archivedDocuments?.(covered) || {};
  const validArchives = [];
  for (const source of sources) {
    try {
      validateSources([source], workspace);
      validArchives.push(source);
      for (const key of source.document.publication?.archives || []) covered.add(key);
    } catch (error) { unreadable.set(source.archiveKey, error); }
  }
  const archiveKeys = new Set(validArchives.map(source => source.archiveKey));
  const originalKeys = new Set();
  let archiveDisappeared = false;
  for (const source of snapshots) {
    if (source.archived && !archiveKeys.has(source.archiveKey) &&
      (unreadable.has(source.archiveKey) || !covered.has(source.archiveKey))) {
      // An archive can change after the original was read. Keep its live copy.
      source.archived = false;
      delete source.archiveKey;
      delete source.archiveHandle;
      archiveDisappeared = true;
    }
    if (source.archiveCandidateKey && !source.archived) originalKeys.add(source.archiveCandidateKey);
  }
  if (archiveDisappeared) {
    for (const source of activeReplicas(snapshots)) {
      for (const key of source.document.publication?.archives || []) covered.add(key);
    }
  }
  const lineage = new Map(snapshots.map(source => [source.name, source]));
  for (const source of validArchives) {
    if (!lineage.has(source.name)) lineage.set(source.name, { ...source, archived: true });
  }
  // A damaged predecessor can only be bypassed after its successor has passed
  // both the archive fingerprint check and the workspace's document validation.
  for (const [key, error] of unreadable) if (!covered.has(key) && !originalKeys.has(key)) throw error;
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

function resolveFolderPath(records, id) {
  if (Object.hasOwn(ROOT_NAMES, id)) return ROOT_NAMES[id];
  const parts = [];
  const seen = new Set();
  let cursor = id;
  while (cursor && !seen.has(cursor) && parts.length < 32) {
    seen.add(cursor);
    if (Object.hasOwn(ROOT_NAMES, cursor)) {
      parts.push(ROOT_NAMES[cursor]);
      break;
    }
    const record = records && Object.hasOwn(records, cursor) ? records[cursor] : null;
    if (!record) break;
    parts.push(record.title?.value || '未命名文件夹');
    cursor = record.parent?.value;
  }
  return parts.length ? parts.reverse().join(' / ') : (id || '未知位置');
}

function formatConflictValue(records, field, value) {
  if (field === 'parent') return resolveFolderPath(records, value);
  if (field === 'deleted') return value ? '已删除' : '保留';
  return String(value ?? '');
}

function resolveActorLabel(state, actor) {
  if (!actor) return '未知端';
  if (actor === state.actor || actor.startsWith(`${state.actor.slice(0, 63)}-`)) {
    return `${state.config.label || '本端'}（本端）`;
  }
  const peer = (state.status.peers || []).find(item => item.actor === actor || actor.startsWith(`${item.actor.slice(0, 63)}-`));
  return peer?.label || `设备 #${actor.slice(0, 6)}`;
}

function snapshotMetadata(state, snapshot) {
  const recordIds = state.config.workspace ? backupRecordIds(state, snapshot) : [];
  return { virtualRoots: backupRootMappings(snapshot), coverage: backupCoverage(state, snapshot),
    ...(recordIds.length ? { recordIds } : {}) };
}

function describeFolderImport(children, limit = 60) {
  const details = [];
  let creates = 1; // The outer recovery folder is created before its groups.
  const visit = (nodes, parentTitle) => {
    for (const node of nodes) {
      creates++;
      const kind = node.children ? 'folder' : 'bookmark';
      if (details.length < limit) details.push({ op: 'create', kind, title: node.title || '未命名', parentTitle });
      if (node.children) visit(node.children, node.title);
    }
  };
  visit(children, 'BookMarkSync 恢复');
  return { creates, details };
}

// Return one page of deleted items, with folders that can restore a whole
// deletion batch before the children they cover.
function summary(state, options = 0) {
  const opts = typeof options === 'object' && options !== null ? options : { deletedPage: options };
  const requestedPage = opts.deletedPage ?? 0;
  const query = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';
  const filter = ['all', 'conflicts', 'folders', 'bookmarks'].includes(opts.filter) ? opts.filter : 'all';
  let bookmarks = 0, folders = 0;
  const allDeleted = [];
  for (const [id, record] of Object.entries(state.records)) {
    if (ROOTS.includes(id)) continue;
    if (record.deleted.value) {
      const { actor, time, seq } = record.deleted.stamp;
      const parentDeleted = Object.hasOwn(state.records, record.parent.value) ? state.records[record.parent.value].deleted : undefined;
      const covered = parentDeleted?.value && parentDeleted.stamp.actor === actor && parentDeleted.stamp.time === time;
      allDeleted.push({ id, record, time, seq, covered: Boolean(covered) });
    } else if (record.kind.value === 'folder') folders++;
    else bookmarks++;
  }
  allDeleted.sort((a, b) => b.time - a.time || Number(a.covered) - Number(b.covered) || b.seq - a.seq);
  const allConflicts = state.conflicts.map(conflict => ({
    ...conflict,
    title: Object.hasOwn(state.records, conflict.id) ? (state.records[conflict.id].title?.value || '未命名') : '未命名',
    loserDisplay: formatConflictValue(state.records, conflict.field, conflict.loser.value),
    winnerDisplay: formatConflictValue(state.records, conflict.field, conflict.winner.value),
    loserLabel: resolveActorLabel(state, conflict.loser.stamp.actor),
    winnerLabel: resolveActorLabel(state, conflict.winner.stamp.actor),
  }));
  const matchesQuery = text => !query || text.toLowerCase().includes(query);
  const conflicts = (filter === 'all' || filter === 'conflicts')
    ? allConflicts.filter(item => matchesQuery(`${item.title} ${item.loserDisplay} ${item.winnerDisplay} ${item.loserLabel} ${item.winnerLabel}`))
    : [];
  const deleted = filter === 'conflicts' ? [] : allDeleted.filter(({ record }) => {
    if (filter === 'folders' && record.kind.value !== 'folder') return false;
    if (filter === 'bookmarks' && record.kind.value !== 'bookmark') return false;
    const title = record.title?.value || '';
    const url = record.url?.value || '';
    return matchesQuery(`${title} ${url} ${query ? resolveFolderPath(state.records, record.parent.value) : ''}`);
  });
  const deletedPages = Math.ceil(deleted.length / DELETED_PAGE_SIZE);
  const deletedPage = Number.isSafeInteger(requestedPage) ? Math.max(0, Math.min(requestedPage, deletedPages - 1)) : 0;
  const start = deletedPage * DELETED_PAGE_SIZE;
  const counts = ['preview', 'safeguard'].includes(state.status.phase) ? state.status.previewCounts : null;
  const config = { ...state.config, safeguard: normalizeSafeguard(state.config.safeguard) };
  delete config.workspaceExclusions;
  if (config.excludedFolders) {
    config.excludedFolders = config.excludedFolders.map(({ nativeId, recordId, title }) => ({ nativeId, recordId, title }));
  }
  return {
    actor: state.actor,
    config,
    status: state.status, bookmarks: counts?.bookmarks ?? bookmarks, folders: counts?.folders ?? folders,
    deleted: deleted.slice(start, start + DELETED_PAGE_SIZE).map(({ id, record, time }) => ({ id, ...values(record), at: time })),
    deletedCount: deleted.length, totalDeletedCount: allDeleted.length, deletedPage, deletedPages,
    conflicts, totalConflictCount: allConflicts.length, query: opts.query || '', filter,
  };
}
