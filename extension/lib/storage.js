import { digest, MAX_FILE_BYTES, ROOTS, validBookmarkId, validBookmarkUrl } from './model.js';

const DB_NAME = 'bookmark-sync-local-v1';

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('kv');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transaction(mode, action) {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', mode);
      let request;
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('本地保存被中断。'));
      try { request = action(tx.objectStore('kv')); }
      catch (error) { tx.abort(); reject(error); }
    });
  } finally { db.close(); }
}

export const database = {
  get: key => transaction('readonly', store => store.get(key)),
  getPrefix: prefix => transaction('readonly', store => store.getAll(prefixRange(prefix))),
  set: (key, value) => transaction('readwrite', store => store.put(value, key)),
  remove: key => transaction('readwrite', store => store.delete(key)),
  setMany: (entries, { clearPrefix } = {}) => transaction('readwrite', store => {
    if (clearPrefix) store.delete(prefixRange(clearPrefix));
    let request;
    for (const [key, value] of entries) request = store.put(value, key);
    return request;
  }),
};

function prefixRange(prefix) {
  return IDBKeyRange.bound(prefix, `${prefix}\uffff`);
}

// Only abandon reads and permission checks. A late write must never race a retry.
export async function waitForDirectory(operation, action, milliseconds = 10000) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(
        new Error(`浏览器在${action}时一直没有响应。请重新选择原共享目录后重试。`),
        { code: 'directory-timeout' },
      )), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

export function isDirectoryPermissionError(error) {
  return error?.code === 'permission' || ['NotAllowedError', 'SecurityError'].includes(error?.name);
}

// A directory failure is not evidence that an individual replica is damaged.
export function isDirectoryInterruption(error) {
  return isDirectoryPermissionError(error) || error?.code === 'directory-timeout';
}

const WORKSPACE_SLUG = /^[a-zA-Z0-9_-]{1,64}$/;
const ACTOR_ID = /^[a-zA-Z0-9_-]{8,100}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const REPLICA_NAME = /^replica-([a-zA-Z0-9_-]{8,100})(?:\.([a-f0-9-]{36}))?\.json$/;
const WORKSPACE_MARKER = 'BookMarkSync.workspace.json';
const FOLDER_WORKSPACE_SCHEMA = 2;
const HUB_MARKER = 'BookMarkSync.hub.json';
const WORKSPACES_DIR = 'workspaces';
const UNCOMMITTED = Symbol('uncommitted file');
const INIT_CLAIM = /^BookMarkSync\.init\.([a-f0-9-]{36})\.json$/;
const BACKUP_NAME = /^backup-([a-zA-Z0-9_-]{8,100})-(\d+)(?:\.[a-f0-9-]{36})?\.json$/;

// Validate the writable tree before either restore mode can use it.
export function validateBackupPayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema !== 1 ||
    !Array.isArray(value.tree) || value.tree.length !== 1 || value.tree[0]?.url != null ||
    !Array.isArray(value.tree[0]?.children) || !value.tree[0].children.length) {
    throw new Error('备份文件格式无效，无法解析书签树。');
  }
  let bookmarks = 0;
  let folders = 0;
  let total = 0;
  const virtualRoots = value.virtualRoots;
  const coverage = value.coverage;
  const recordIds = value.recordIds;
  const nativeOccurrences = new Map();
  const mapped = new Map();
  if (Object.hasOwn(value, 'virtualRoots')) {
    if (!Array.isArray(virtualRoots)) throw new Error('备份中的收藏夹根目录映射无效。');
    for (const root of virtualRoots) {
      if (typeof root?.id !== 'string' || !root.id || !ROOTS.includes(root.role) || mapped.has(root.id)) {
        throw new Error('备份中的收藏夹根目录映射无效。');
      }
      mapped.set(root.id, false);
    }
  }
  const visit = (nodes, depth) => {
    if (depth > 128) throw new Error('备份文件文件夹层级过深，无法恢复。');
    for (const node of nodes) {
      if (!node || typeof node !== 'object' || Array.isArray(node)) throw new Error('备份文件包含无效书签节点。');
      if (node.unmodifiable || node.folderType === 'managed') continue;
      if (++total > 100000) throw new Error('备份文件的书签数量超过限制。');
      const folder = node.url === undefined || node.url === null;
      if (mapped.has(node.id)) {
        if (!depth || !folder || mapped.get(node.id)) throw new Error('备份中的收藏夹根目录映射无效。');
        mapped.set(node.id, true);
      }
      if (recordIds !== undefined && typeof node.id === 'string') {
        const writableItem = depth > 0 && !mapped.has(node.id);
        nativeOccurrences.set(node.id, !nativeOccurrences.has(node.id) && writableItem);
      }
      if (folder) {
        if (depth > 0) folders++;
        if (!Array.isArray(node.children)) throw new Error('备份文件文件夹子节点格式无效。');
        visit(node.children, depth + 1);
      } else {
        if (!depth) throw new Error('备份的顶层收藏夹格式无效。');
        if (Object.hasOwn(node, 'children')) throw new Error('备份文件的书签不能携带子节点。');
        if (!validBookmarkUrl(node.url)) {
          throw new Error('备份文件包含浏览器无法解析的书签网址。');
        }
        bookmarks++;
      }
      if (node.title !== undefined && (typeof node.title !== 'string' || node.title.length > 100000)) {
        throw new Error('备份文件包含无效书签标题。');
      }
    }
  };
  visit(value.tree[0].children, 0);
  if ([...mapped.values()].includes(false)) throw new Error('备份中的收藏夹根目录映射无效。');
  if (Object.hasOwn(value, 'coverage')) {
    const physicalRoots = new Set(value.tree[0].children.filter(node => !node.unmodifiable && node.folderType !== 'managed')
      .map(node => node.id));
    if (!coverage || (coverage.workspace !== null && (typeof coverage.workspace !== 'string' || !UUID.test(coverage.workspace))) ||
        !Array.isArray(coverage.roots) || coverage.roots.some(id => typeof id !== 'string' || !physicalRoots.has(id)) ||
        !Array.isArray(coverage.unavailableIds) || coverage.unavailableIds.length > 100000 ||
        coverage.unavailableIds.some(id => typeof id !== 'string' || !ACTOR_ID.test(id) || FORBIDDEN_KEYS.has(id)) ||
        (coverage.incompleteRoles !== undefined && (!Array.isArray(coverage.incompleteRoles) ||
          coverage.incompleteRoles.length > ROOTS.length || coverage.incompleteRoles.some(role => !ROOTS.includes(role))))) {
      throw new Error('备份中的收藏夹覆盖范围无效。');
    }
  }
  if (recordIds !== undefined) {
    if (!coverage?.workspace || !Array.isArray(recordIds) || recordIds.length > 100000) {
      throw new Error('备份中的书签标识映射无效。');
    }
    const nativeIds = new Set(), logicalIds = new Set();
    for (const pair of recordIds) {
      if (!Array.isArray(pair) || pair.length !== 2) throw new Error('备份中的书签标识映射无效。');
      const [nativeId, id] = pair;
      if (typeof nativeId !== 'string' || !nativeId || nativeOccurrences.get(nativeId) === false ||
        nativeIds.has(nativeId) || !validBookmarkId(id) || logicalIds.has(id)) {
        throw new Error('备份中的书签标识映射无效。');
      }
      nativeIds.add(nativeId);
      logicalIds.add(id);
    }
  }
  return {
    schema: 1,
    createdAt: Number.isSafeInteger(value.createdAt) && value.createdAt > 0 ? value.createdAt : 0,
    tree: value.tree,
    ...(virtualRoots === undefined ? {} : { virtualRoots }),
    ...(coverage === undefined ? {} : { coverage: { workspace: coverage.workspace, roots: coverage.roots,
      unavailableIds: coverage.unavailableIds, incompleteRoles: coverage.incompleteRoles || [] } }),
    ...(recordIds === undefined ? {} : { recordIds }),
    bookmarks,
    folders,
  };
}

export function replicaFileName(actor, publicationId) {
  return `replica-${actor}${publicationId ? '.' + publicationId : ''}.json`;
}

export function replicaIdentity(name) {
  if (typeof name !== 'string') return null;
  const match = REPLICA_NAME.exec(name);
  if (!match || (match[2] && !UUID.test(match[2]))) return null;
  return { actor: match[1], publicationId: match[2] };
}

export function archivedReplicaIdentity(name) {
  if (typeof name !== 'string') return null;
  const match = /^(replica-.+)\.([a-f0-9]{64})\.json$/.exec(name);
  if (!match) return null;
  const replicaName = `${match[1]}.json`;
  return replicaIdentity(replicaName) ? { name: replicaName, hash: match[2] } : null;
}

export function validWorkspaceSlug(value) {
  return typeof value === 'string' && WORKSPACE_SLUG.test(value) && !FORBIDDEN_KEYS.has(value);
}

export function slugifyWorkspaceName(name, existing = []) {
  const taken = new Set(existing.map(item => String(item).toLowerCase()));
  const ascii = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  const base = ascii && validWorkspaceSlug(ascii) ? ascii : 'ws';
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `ws-${crypto.randomUUID().slice(0, 8)}`;
}

export class DirectoryExchange {
  constructor(handle, workspaceSlug = null) {
    if (workspaceSlug !== null && workspaceSlug !== undefined && !validWorkspaceSlug(workspaceSlug)) {
      throw new Error('工作区目录标识无效，请重新选择工作区。');
    }
    this.rootHandle = handle;
    this.workspaceSlug = workspaceSlug || null;
  }

  async targetHandle({ create = false } = {}) {
    if (!this.workspaceSlug) return this.rootHandle;
    const workspaces = await waitForDirectory(
      this.rootHandle.getDirectoryHandle(WORKSPACES_DIR, { create }),
      '打开多工作区目录',
    );
    return waitForDirectory(workspaces.getDirectoryHandle(this.workspaceSlug, { create }), '打开工作区目录');
  }

  async checkPermission() {
    const granted = await waitForDirectory(this.rootHandle.queryPermission({ mode: 'readwrite' }), '检查目录权限');
    if (granted !== 'granted') {
      const error = new Error('需要恢复共享目录的读写授权，请打开扩展设置点击“恢复授权”。');
      error.code = 'permission';
      throw error;
    }
  }

  async inspectDirectory() {
    const directoryIssues = [];
    const inspectMarker = async (file, validate, allowEmpty = false) => {
      try {
        const raw = allowEmpty
          ? await readInitializationFile(this.rootHandle, file, true)
          : await readFromHandle(this.rootHandle, file, true);
        return raw === undefined ? null : validate(raw);
      } catch (error) {
        if (isDirectoryInterruption(error)) throw error;
        directoryIssues.push({ file, message: error.message });
        return null;
      }
    };
    const [workspace, hub] = await Promise.all([
      inspectMarker(WORKSPACE_MARKER, validateWorkspace, true),
      inspectMarker(HUB_MARKER, validateHub),
    ]);
    const workspaces = [];
    const unavailableWorkspaces = [];
    try {
      const workspacesDir = await waitForDirectory(this.rootHandle.getDirectoryHandle(WORKSPACES_DIR), '读取多工作区目录');
      const entries = workspacesDir.entries();
      for (;;) {
        const next = await waitForDirectory(entries.next(), '列出多工作区目录');
        if (next.done) break;
        const [slug, child] = next.value;
        if (child.kind !== 'directory' || !validWorkspaceSlug(slug)) continue;
        try {
          const raw = await readFromHandle(child, WORKSPACE_MARKER, true);
          if (raw === undefined) {
            if (await hasReplicaData(child)) throw new Error('工作区标识文件丢失。');
            continue;
          }
          const workspace = validateWorkspace(raw);
          workspaces.push({ slug, workspace, peers: await listPeerSummaries(child) });
        } catch (error) {
          if (isDirectoryInterruption(error)) throw error;
          unavailableWorkspaces.push({ slug, message: error.message });
        }
      }
    } catch (error) {
      if (isDirectoryInterruption(error)) throw error;
      if (error.name !== 'NotFoundError') directoryIssues.push({ file: WORKSPACES_DIR,
        message: error.name === 'TypeMismatchError' ? '同名文件占用了多工作区目录。' : error.message });
    }
    workspaces.sort((a, b) => (a.workspace.name || a.slug).localeCompare(b.workspace.name || b.slug, 'zh-CN'));
    if (!workspace && !directoryIssues.some(issue => issue.file === WORKSPACE_MARKER)) {
      try {
        if (await hasReplicaData(this.rootHandle)) {
          directoryIssues.push({ file: WORKSPACE_MARKER, message: '根工作区已有副本，但工作区标识为空或丢失。' });
        }
      } catch (error) {
        if (isDirectoryInterruption(error)) throw error;
        directoryIssues.push({ file: WORKSPACE_MARKER, message: error.message });
      }
    }
    const brokenSingle = directoryIssues.some(issue => issue.file === WORKSPACE_MARKER);
    let peers = [];
    if (workspace) {
      try { peers = await listPeerSummaries(this.rootHandle); }
      catch (error) {
        if (isDirectoryInterruption(error)) throw error;
        directoryIssues.push({ file: '根工作区副本', message: error.message });
      }
    }
    return {
      mode: hub || workspaces.length || unavailableWorkspaces.length || directoryIssues.some(issue => [HUB_MARKER, WORKSPACES_DIR].includes(issue.file))
        ? 'hub' : workspace ? 'single' : brokenSingle ? 'broken-single' : 'empty',
      workspace,
      peers,
      workspaces,
      unavailableWorkspaces,
      directoryIssues,
    };
  }

  async workspace({ create = false, name, scope, updateName = false, expectedId } = {}) {
    if (scope !== undefined && !['full', 'folder'].includes(scope)) {
      throw new Error('工作区同步范围无效，请选择全部书签或指定文件夹。');
    }
    const marker = WORKSPACE_MARKER;
    const cleanName = sanitizeWorkspaceName(name);
    const canInitialize = create && !expectedId && !this.workspaceSlug;
    const existing = canInitialize
      ? await readInitializationFile(this.rootHandle, marker, true)
      : await this.read(marker, true);
    if (existing !== undefined) {
      const validated = validateWorkspace(existing);
      if (expectedId && validated.id !== expectedId) throw new Error('工作区已变化，请重新选择。');
      const upgrade = validated.scope === 'folder' && validated.schema === 1;
      const rename = updateName && cleanName !== undefined && cleanName !== (validated.name || '');
      if (upgrade || rename) {
        const updated = { ...validated };
        // Upgrade preview-build markers before using their replicas so older clients reject them.
        if (upgrade) updated.schema = FOLDER_WORKSPACE_SCHEMA;
        if (rename) {
          if (cleanName) updated.name = cleanName;
          else delete updated.name;
        }
        await this.write(marker, updated);
        const committed = validateWorkspace(await this.read(marker));
        if (committed.id !== validated.id || committed.scope !== validated.scope || committed.schema !== updated.schema) {
          throw new Error('工作区标识已变化，请重新选择。');
        }
        return committed;
      }
      return validated;
    }
    if (!create || expectedId) throw new Error('共享目录的工作区标识文件丢失，请恢复该文件，或重新选择目录并检查合并预览。');
    const created = {
      schema: scope === 'folder' ? FOLDER_WORKSPACE_SCHEMA : 1, type: 'BookMarkSync', id: crypto.randomUUID(),
      ...(cleanName ? { name: cleanName } : {}),
      ...(scope === 'folder' ? { scope: 'folder' } : {}),
      createdAt: Date.now(),
    };
    if (canInitialize) {
      const workspace = await initializeSingle(this.rootHandle, created);
      if (workspace.scope === 'folder' && workspace.schema === 1) {
        return this.workspace({ expectedId: workspace.id });
      }
      return workspace;
    }
    let hasData = false;
    try { hasData = await hasReplicaData(await this.targetHandle()); }
    catch (error) {
      if (!(this.workspaceSlug && error.name === 'NotFoundError')) throw error;
    }
    if (hasData) throw new Error('目录中有同步数据，但工作区标识文件丢失。请先恢复 BookMarkSync.workspace.json，避免混用数据。');
    if (this.workspaceSlug) {
      const existingHub = await readHubForCreation(this.rootHandle);
      if (existingHub === undefined) {
        await writeToHandle(this.rootHandle, HUB_MARKER, { schema: 1, type: 'BookMarkSyncHub', createdAt: Date.now() });
      } else {
        validateHub(existingHub);
      }
    }
    await this.write(marker, created);
    return validateWorkspace(await this.read(marker));
  }

  async read(name, optional = false) {
    let dir;
    try { dir = await this.targetHandle(); }
    catch (error) {
      if (optional && error.name === 'NotFoundError') return undefined;
      throw error;
    }
    return readFromHandle(dir, name, optional);
  }

  async documents({ unreadable } = {}) {
    return readReplicas(await this.targetHandle(), { unreadable });
  }

  // Archived content remains a merge source until a live successor covers it.
  async archivedDocuments(covered) {
    const entries = await archiveEntries(await this.targetHandle());
    const sources = [];
    const unreadable = new Map();
    for (const [key, handle] of entries) {
      if (covered.has(key)) continue;
      try {
        const source = await readArchivedReplica(handle, key);
        if (source) sources.push(source);
      } catch (error) {
        if (isDirectoryInterruption(error)) throw error;
        unreadable.set(key, error);
      }
    }
    return { sources: sources.sort((a, b) => a.archiveKey.localeCompare(b.archiveKey)), unreadable };
  }

  // Covered archives need to be opened only when a damaged publication is
  // missing its successor's evidence. The caller can stop after finding it.
  async *coveredArchiveDocuments(keys) {
    if (!keys.size) return;
    const entries = await archiveEntries(await this.targetHandle());
    for (const key of keys) {
      const identity = archivedReplicaIdentity(key);
      const handle = entries.get(key);
      if (!handle || !replicaIdentity(identity?.name)?.publicationId) continue;
      let source;
      try { source = await readArchivedReplica(handle, key); }
      catch (error) {
        if (isDirectoryInterruption(error)) throw error;
        continue;
      }
      if (source) yield source;
    }
  }

  async write(name, value) {
    const dir = await this.targetHandle({ create: true });
    return writeToHandle(dir, name, value);
  }

  // Archive only the versions displayed to the user. The legacy filename is
  // mutable, so its digest is excluded without removing the source file.
  async archiveReplica(actor, versions, workspace) {
    if (typeof actor !== 'string' || !ACTOR_ID.test(actor) || FORBIDDEN_KEYS.has(actor)) {
      throw new Error('设备标识无效，无法归档。');
    }
    const dir = await this.targetHandle();
    const sources = workspace?.snapshots ?? await readReplicas(dir);
    const candidates = (workspace?.active ?? activeReplicas(sources)).filter(item => item.document.writer === actor);
    const actual = await Promise.all(candidates.map(replicaVersion));
    if (!versions.length || JSON.stringify(actual) !== JSON.stringify(versions)) {
      throw new Error('该设备的副本已变化，请刷新状态后重新确认。');
    }
    const backupsDir = await waitForDirectory(dir.getDirectoryHandle('backups', { create: true }), '打开备份目录');
    const archivedDir = await waitForDirectory(backupsDir.getDirectoryHandle('archived-replicas', { create: true }), '打开归档目录');
    for (const [index, item] of candidates.entries()) {
      await writeToHandle(archivedDir, archiveName(item.name, actual[index].hash), item.document);
      await this.removeArchivedPredecessors(item, sources);
    }
  }

  async cleanupArchivedPublications(sources) {
    for (const source of sources) {
      if (!source.archived || !source.document.publication) continue;
      try {
        if (await readArchivedReplica(source.archiveHandle, source.archiveKey)) {
          await this.removeArchivedPredecessors(source, sources);
        }
      } catch (error) {
        if (isDirectoryInterruption(error)) throw error;
        // Keep the live copy as evidence and try cleanup again later.
      }
    }
  }

  async removeArchivedPredecessors({ name, document }, sources) {
    if (!document.publication) return;
    const byName = new Map(sources.map(source => [source.name, source]));
    const removed = new Set();
    const remove = async entry => {
      if (removed.has(entry)) return;
      removed.add(entry);
      for (const old of byName.get(entry)?.document.publication?.replaces || []) {
        // An unreadable predecessor has no parsed snapshot but may still exist.
        if (replicaIdentity(old)?.publicationId) await remove(old);
      }
      await this.removePublication(entry);
    };
    await remove(name);
  }

  async removePublication(name) {
    if (!replicaIdentity(name)?.publicationId) return;
    const dir = await this.targetHandle();
    try { await waitForDirectory(dir.removeEntry(name), '清理已替代副本'); }
    catch (error) { if (error.name !== 'NotFoundError') throw error; }
  }

  // Commit a restorable snapshot before attempting optional retention cleanup.
  async backup(actor, tree, { virtualRoots = [], coverage, recordIds, validationCache } = {}) {
    const payload = { schema: 1, createdAt: Date.now(), tree, virtualRoots,
      ...(coverage === undefined ? {} : { coverage }), ...(recordIds === undefined ? {} : { recordIds }) };
    validateBackupPayload(payload);
    const dir = await this.targetHandle({ create: true });
    const directory = await waitForDirectory(dir.getDirectoryHandle('backups', { create: true }), '打开备份目录');
    const name = `backup-${actor}-${payload.createdAt}.${crypto.randomUUID()}.json`;
    const verified = validationCache ?? (this.backupChecks ||= new Map());
    await writeToHandle(directory, name, payload);
    try { await pruneBackups(directory, actor, verified); }
    catch (error) { if (isDirectoryPermissionError(error)) throw error; }
  }

  async listBackups() {
    let directory;
    try {
      const dir = await this.targetHandle();
      directory = await waitForDirectory(dir.getDirectoryHandle('backups'), '打开备份目录');
    } catch (error) {
      if (isDirectoryInterruption(error)) throw error;
      if (error.name === 'NotFoundError') return [];
      throw error;
    }
    const candidates = [];
    const entries = directory.entries();
    for (;;) {
      const next = await waitForDirectory(entries.next(), '列出备份目录');
      if (next.done) break;
      const [name, handle] = next.value;
      const match = BACKUP_NAME.exec(name);
      if (handle.kind !== 'file' || !match) continue;
      candidates.push({ name, actor: match[1], timestamp: Number(match[2]) || 0, handle });
    }
    candidates.sort((a, b) => b.timestamp - a.timestamp || b.name.localeCompare(a.name));
    const backups = [];
    const damaged = [];
    for (const item of candidates) {
      if (backups.length === 50) break;
      try {
        const { file, payload: summary } = await readBackupSnapshot(item.handle, item.name);
        backups.push({
          name: item.name,
          actor: item.actor,
          createdAt: summary.createdAt || item.timestamp || file.lastModified,
          size: file.size,
          bookmarks: summary.bookmarks,
          folders: summary.folders,
        });
      } catch (error) {
        if (isDirectoryInterruption(error)) throw error;
        if (damaged.length === 50) continue;
        damaged.push({
          name: item.name,
          actor: item.actor,
          createdAt: item.timestamp,
          size: 0,
          bookmarks: 0,
          folders: 0,
          corrupted: true,
          error: error.message,
        });
      }
    }
    // A run of failed writes must not hide the remaining usable recovery points.
    backups.push(...damaged.slice(0, 50 - backups.length));
    backups.sort((a, b) => b.createdAt - a.createdAt || b.name.localeCompare(a.name));
    return backups;
  }

  async readBackup(name) {
    const match = typeof name === 'string' && BACKUP_NAME.exec(name);
    if (!match) throw new Error('备份文件名无效。');
    const dir = await this.targetHandle();
    const directory = await waitForDirectory(dir.getDirectoryHandle('backups'), '打开备份目录');
    const raw = await readFromHandle(directory, name, false);
    return { ...validateBackupPayload(raw), sourceActor: match[1] };
  }
}

// Only readable, valid snapshots can displace an older backup.
async function pruneBackups(directory, actor, verified) {
  const ours = [];
  const entries = directory.entries();
  for (;;) {
    const next = await waitForDirectory(entries.next(), '列出备份目录');
    if (next.done) break;
    const [name, handle] = next.value;
    const match = BACKUP_NAME.exec(name);
    if (handle.kind === 'file' && match?.[1] === actor) ours.push({ name, handle, timestamp: Number(match[2]) });
  }
  if (ours.length <= 10) return;
  ours.sort((a, b) => b.timestamp - a.timestamp || b.name.localeCompare(a.name));
  const retained = new Map();
  let healthy = 0;
  for (const { name, handle } of ours) {
    if (healthy < 10) {
      try {
        const file = await waitForDirectory(handle.getFile(), '读取备份信息');
        // Metadata can survive a file replacement. Only a matching content hash
        // can reuse payload validation when an older recovery point is at stake.
        const content = await readJsonText(file, name);
        const hash = await digest(content);
        if (verified.get(name) !== hash) validateBackupPayload(parseJsonFile(content, name));
        retained.set(name, hash);
        healthy++;
      } catch (error) { if (isDirectoryInterruption(error)) throw error; }
      continue;
    }
    try { await waitForDirectory(directory.removeEntry(name), '清理旧备份'); }
    catch (error) { if (isDirectoryInterruption(error)) throw error; }
  }
  verified.clear();
  for (const [name, version] of retained) verified.set(name, version);
}

async function readBackupSnapshot(handle, name) {
  const file = await waitForDirectory(handle.getFile(), '读取备份信息');
  const payload = await validateBackupFile(file, name);
  return { file, payload };
}

async function validateBackupFile(file, name) {
  return validateBackupPayload(await readJsonFile(file, name));
}

// A browser's writable-stream lock is not shared with other browser processes.
// Publish a Lamport bakery ticket in a file owned by each initializer, then let
// only the lowest ticket create the shared marker. A committed marker lets all
// contenders proceed even if its creator closes before removing its ticket.
async function initializeSingle(dir, created) {
  const readMarker = () => readInitializationFile(dir, WORKSPACE_MARKER, true);
  const own = `BookMarkSync.init.${created.id}.json`;
  const existing = await readMarker();
  if (existing !== undefined) return validateWorkspace(existing);
  if (await hasReplicaData(dir)) {
    const committed = await readMarker();
    if (committed !== undefined) return validateWorkspace(committed);
    throw new Error('目录中有同步数据，但工作区标识文件丢失。请先恢复 BookMarkSync.workspace.json，避免混用数据。');
  }
  try {
    await writeToHandle(dir, own, { ticket: 0 });
    const claims = await initializationClaims(dir);
    const ticket = Math.max(0, ...claims.map(claim => claim.ticket)) + 1;
    if (!Number.isSafeInteger(ticket)) throw new Error('单一目录初始化记录无效。');
    await writeToHandle(dir, own, { ticket });
    const deadline = Date.now() + 10000;
    for (;;) {
      const committed = await readMarker();
      if (committed !== undefined) return validateWorkspace(committed);
      const blocker = (await initializationClaims(dir)).find(claim => claim.name !== own &&
        (claim.ticket === 0 || claim.ticket < ticket || (claim.ticket === ticket && claim.name < own)));
      if (!blocker) break;
      if (Date.now() >= deadline) {
        throw new Error(`另一个浏览器仍在初始化单一目录。若确认所有初始化均已退出，可移除 ${blocker.name} 后重试。`);
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const committed = await readMarker();
    if (committed !== undefined) return validateWorkspace(committed);
    if (await hasReplicaData(dir)) {
      throw new Error('目录中有同步数据，但工作区标识文件丢失。请先恢复 BookMarkSync.workspace.json，避免混用数据。');
    }
    await writeToHandle(dir, WORKSPACE_MARKER, created);
    return validateWorkspace(await readMarker());
  } finally {
    await waitForDirectory(dir.removeEntry(own), '清理初始化记录').catch(() => {});
  }
}

async function initializationClaims(dir) {
  const claims = [];
  const entries = dir.entries();
  for (;;) {
    const next = await waitForDirectory(entries.next(), '列出单一目录初始化记录');
    if (next.done) return claims;
    const [name, handle] = next.value;
    if (handle.kind !== 'file' || !INIT_CLAIM.test(name)) continue;
    const claim = await readInitializationFile(dir, name, true);
    if (claim === undefined) continue; // Stream has not committed an intent yet.
    if (!Number.isSafeInteger(claim?.ticket) || claim.ticket < 0) throw new Error(`单一目录初始化记录无效：${name}`);
    claims.push({ name, ticket: claim.ticket });
  }
}

// A concurrent ticket commit can invalidate the File returned by getFile().
async function readInitializationFile(dir, name, allowEmpty) {
  for (let attempt = 0; ; attempt++) {
    try { return await readFromHandle(dir, name, true, allowEmpty); }
    catch (error) {
      if (error.name === 'NotFoundError') return undefined;
      if (attempt >= 3 || !['InvalidStateError', 'NotReadableError'].includes(error.name)) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
}

async function readFromHandle(dir, name, optional = false, allowEmpty = false) {
  let fileHandle;
  try { fileHandle = await waitForDirectory(dir.getFileHandle(name), '打开共享文件'); }
  catch (error) {
    if (optional && error.name === 'NotFoundError') return undefined;
    throw error;
  }
  const file = await waitForDirectory(fileHandle.getFile(), '读取文件信息');
  if (allowEmpty === UNCOMMITTED && !file.size) return UNCOMMITTED;
  if (allowEmpty && !file.size) return undefined;
  return readJsonFile(file, name);
}

// Chromium exposes the empty entry before another browser closes its stream.
async function readHubForCreation(dir) {
  const deadline = Date.now() + 1000;
  for (;;) {
    const marker = await readInitializationFile(dir, HUB_MARKER, UNCOMMITTED);
    if (marker !== UNCOMMITTED) return marker;
    if (Date.now() >= deadline) throw new Error('多工作区标识尚未写入完整。请待另一端完成，或检查 BookMarkSync.hub.json。');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

async function writeToHandle(dir, name, value) {
  const content = JSON.stringify(value);
  if (new TextEncoder().encode(content).byteLength > MAX_FILE_BYTES) throw new Error(`文件超过 20 MiB，未写入：${name}`);
  const handle = await dir.getFileHandle(name, { create: true });
  const stream = await handle.createWritable();
  try {
    await stream.write(content);
    await stream.close();
  } catch (error) {
    await stream.abort().catch(() => {});
    throw error;
  }
}

async function hasReplicaData(dir) {
  const entries = dir.entries();
  for (;;) {
    const next = await waitForDirectory(entries.next(), '列出共享目录');
    if (next.done) break;
    const [name, handle] = next.value;
    if (handle.kind === 'file' && replicaIdentity(name)) return true;
  }
  for (const handle of (await archiveEntries(dir)).values()) {
    const file = await waitForDirectory(handle.getFile(), '读取归档信息');
    if (file.size > 0) return true;
  }
  return false;
}

export async function replicaVersion(source) {
  return { name: source.name, hash: await digest(source.document) };
}

function archiveName(name, hash) {
  return `${name.slice(0, -5)}.${hash}.json`;
}

async function archiveEntries(dir) {
  try {
    const backups = await waitForDirectory(dir.getDirectoryHandle('backups'), '打开备份目录');
    const archived = await waitForDirectory(backups.getDirectoryHandle('archived-replicas'), '打开归档目录');
    const files = new Map();
    const entries = archived.entries();
    for (;;) {
      const next = await waitForDirectory(entries.next(), '列出归档目录');
      if (next.done) return files;
      const [name, handle] = next.value;
      if (handle.kind === 'file' && archivedReplicaIdentity(name)) {
        files.set(name, handle);
      }
    }
  } catch (error) {
    if (error.name === 'NotFoundError') return new Map();
    throw error;
  }
}

async function readReplicas(dir, { ignoreDamaged = false, unreadable } = {}) {
  const archived = await archiveEntries(dir);
  const archivedReplicas = new Set([...archived.keys()].map(key => archivedReplicaIdentity(key).name));
  const documents = [];
  const entries = dir.entries();
  for (;;) {
    const next = await waitForDirectory(entries.next(), '列出共享目录');
    if (next.done) break;
    const [name, handle] = next.value;
    const identity = replicaIdentity(name);
    if (handle.kind !== 'file' || !identity) continue;
    try {
      const file = await waitForDirectory(handle.getFile(), '读取副本信息');
      // The browser creates an empty entry before atomically closing a new publication.
      if (identity.publicationId && file.size === 0) continue;
      const document = await readJsonFile(file, name);
      const archiveKey = archivedReplicas.has(name) ? archiveName(name, await digest(document)) : undefined;
      const archive = archiveKey && archived.get(archiveKey);
      let isArchived = false;
      if (archive) {
        try { isArchived = Boolean(await readArchivedReplica(archive, archiveKey)); }
        catch (error) { if (isDirectoryInterruption(error)) throw error; }
      }
      documents.push({ name, document, modified: file.lastModified, archived: isArchived,
        ...(archive ? { archiveCandidateKey: archiveKey } : {}),
        ...(isArchived ? { archiveKey, archiveHandle: archive } : {}) });
    } catch (error) {
      if (isDirectoryInterruption(error)) throw error;
      if (identity.publicationId && error.name === 'NotFoundError') continue;
      if (unreadable) unreadable.set(name, error);
      else if (!ignoreDamaged) throw error;
    }
  }
  return documents.sort((a, b) => a.name.localeCompare(b.name));
}

async function readArchivedReplica(handle, key) {
  const file = await waitForDirectory(handle.getFile(), '读取归档信息');
  if (file.size === 0) return null;
  const { name, hash } = archivedReplicaIdentity(key);
  const document = await readJsonFile(file, key);
  if (await digest(document) !== hash) throw new Error(`归档副本内容与记录不一致：${key}。`);
  return { name, document, modified: file.lastModified, archiveKey: key };
}

// Successors contain the full merged document and retire only named predecessors.
export function activeReplicas(sources) {
  const incoming = new Map(sources.map(source => [source.name, 0]));
  const edges = new Map();
  const retired = new Set();
  for (const source of sources) {
    const replaces = source.document?.publication?.replaces;
    const present = new Set();
    if (Array.isArray(replaces)) {
      for (const name of replaces) {
        if (!incoming.has(name) || present.has(name)) continue;
        present.add(name);
        retired.add(name);
        incoming.set(name, incoming.get(name) + 1);
      }
    }
    edges.set(source.name, present);
  }
  const queue = [...incoming.keys()].filter(name => incoming.get(name) === 0);
  for (let i = 0; i < queue.length; i++) {
    for (const old of edges.get(queue[i])) {
      incoming.set(old, incoming.get(old) - 1);
      if (incoming.get(old) === 0) queue.push(old);
    }
  }
  if (queue.length !== incoming.size) throw new Error('交换副本的替代关系形成循环，已暂停应用。');
  return sources.filter(source => !source.archived && !retired.has(source.name));
}

async function listPeerSummaries(dir) {
  const peers = [];
  const documents = await readReplicas(dir, { ignoreDamaged: true });
  for (const source of activeReplicas(documents.filter(item => typeof item.document?.writer === 'string'))) {
    const doc = source.document;
    peers.push({ label: typeof doc.label === 'string' ? doc.label : '', actor: doc.writer, modified: source.modified });
  }
  peers.sort((a, b) => b.modified - a.modified);
  return peers;
}

async function readJsonText(file, name) {
  if (file.size > MAX_FILE_BYTES) throw new Error(`交换文件超过 20 MiB：${name}`);
  return waitForDirectory(file.text(), '读取共享文件');
}

function parseJsonFile(content, name) {
  try { return JSON.parse(content); }
  catch { throw new Error(`文件无法完整读取：${name}。已保留本地书签，将在下次重试。`); }
}

async function readJsonFile(file, name) {
  return parseJsonFile(await readJsonText(file, name), name);
}

function sanitizeWorkspaceName(name) {
  if (name === undefined || name === null) return undefined;
  return String(name).trim().slice(0, 60);
}

function validateHub(value) {
  if (value?.schema !== 1 || value.type !== 'BookMarkSyncHub') {
    throw new Error('所选目录的多工作区标识无效，请选择正确的共享目录。');
  }
  return value;
}

function validateWorkspace(value) {
  if ((value?.schema !== 1 && !(value?.schema === FOLDER_WORKSPACE_SCHEMA && value.scope === 'folder')) ||
    value.type !== 'BookMarkSync' ||
    !/^[a-f0-9-]{36}$/.test(value.id)) throw new Error('所选目录的工作区标识无效，请选择正确的共享目录。');
  if (value.name !== undefined && (typeof value.name !== 'string' || value.name.length > 60)) {
    throw new Error('所选目录的工作区名称无效，请检查 BookMarkSync.workspace.json。');
  }
  if (value.scope !== undefined && !['full', 'folder'].includes(value.scope)) {
    throw new Error('所选目录的工作区同步范围无效，请检查 BookMarkSync.workspace.json。');
  }
  return value;
}
