import { browserLabel, suggestProfileLabel } from './lib/engine.js';
import { applyI18n, formatGuardBatch, syncStatusMessage, t, uiLanguage } from './lib/i18n.js';
import { database } from './lib/storage.js';

const element = id => document.getElementById(id);
const messageText = (key, ...values) => t(key, '', values.length ? values.map(String) : undefined);
const defaultLabel = await browserLabel(navigator);
let view;
let busy = false;
let initialized = false;
let pendingPicker = null;
let pendingBackup = null;
let pendingOverwrite = null;
let localFoldersCache = null;
let scopeFolderRequest;
let workspaceNameBaseline = '';
let safeguardBaseline = 0.5;
let searchDebounce;
let recoveryRequest = 0;
let recoveryPage = 0;

applyI18n();

async function command(type, fields = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...fields });
  if (!response?.ok) throw Object.assign(new Error(response?.error || t('statusUnavailable', '扩展后台暂时无法连接，请稍后重试。')),
    { code: response?.code });
  return response.result;
}

function formatTime(value) {
  return value ? new Date(value).toLocaleString(uiLanguage(), { hour12: false }) : t('notSynced', '尚未同步');
}

function recoveryQuery(page = recoveryPage) {
  return {
    deletedPage: page,
    query: element('recovery-query')?.value?.trim() || '',
    filter: element('recovery-filter')?.value || 'all',
  };
}

function sameRecoveryQuery(a, b) {
  return a.deletedPage === b.deletedPage && a.query === b.query && a.filter === b.filter;
}

// Read-only refreshes can overlap. Render only the current request and filters.
async function refreshRecovery(page = recoveryPage) {
  recoveryPage = page;
  const request = ++recoveryRequest;
  if (busy) return;
  const recovery = recoveryQuery();
  const isCurrent = () => !busy && request === recoveryRequest && sameRecoveryQuery(recovery, recoveryQuery());
  try {
    const next = await command('status', { recovery });
    if (!isCurrent()) return;
    recoveryPage = next.deletedPage;
    render(next);
  } catch (error) {
    if (isCurrent() && !initialized) showError(error);
  }
}

function row(title, description, action, actionLabel = t('restoreItem')) {
  const outer = document.createElement('div');
  outer.className = 'row';
  const content = document.createElement('div');
  const heading = document.createElement('strong');
  heading.textContent = title;
  const detail = document.createElement('small');
  detail.textContent = description;
  content.append(heading, detail);
  outer.append(content);
  if (Array.isArray(action) && action.length) {
    const group = document.createElement('div');
    group.className = 'row-actions';
    for (const item of action) {
      const button = document.createElement('button');
      button.textContent = item.label;
      if (item.className) button.className = item.className;
      button.onclick = () => runAction(item.onClick);
      group.append(button);
    }
    outer.append(group);
  } else if (action) {
    const button = document.createElement('button');
    button.textContent = actionLabel;
    button.onclick = () => runAction(action);
    outer.append(button);
  }
  return outer;
}

async function closePicker() {
  if (pendingPicker?.directoryKey) {
    const key = pendingPicker.directoryKey;
    pendingPicker = null;
    await database.remove(key).catch(() => {});
  } else {
    pendingPicker = null;
  }
  element('workspace-picker').hidden = true;
  element('picker-list').replaceChildren();
  element('new-workspace-name').value = '';
  element('new-workspace-scope').value = 'full';
  element('picker-scope-row').hidden = true;
}

function populateScopeSelect(select, folders, { includeCreate = false, selectedId = null } = {}) {
  select.replaceChildren();
  if (includeCreate) {
    const auto = document.createElement('option');
    auto.value = '__create__';
    auto.textContent = t('scopeFolderAutoCreate', '自动在收藏栏新建共享文件夹');
    select.append(auto);
  }
  for (const folder of folders) {
    const option = document.createElement('option');
    option.value = folder.id;
    option.textContent = folder.path;
    select.append(option);
  }
  if (selectedId && [...select.options].some(opt => opt.value === selectedId)) {
    select.value = selectedId;
  }
}

async function loadLocalFolders() {
  localFoldersCache = await command('listLocalFolders');
  return localFoldersCache;
}

// Bind directory labels and pending actions to the active connection.
function resetConnectionControls() {
  pendingOverwrite = null;
  element('overwrite-preview').hidden = true;
  element('excluded-folders-list').replaceChildren();
  element('save-excluded-folders').hidden = true;
  element('scope-folder-select').replaceChildren();
  element('apply-scope-folder').hidden = true;
  scopeFolderRequest = undefined;
  localFoldersCache = null;
}

function renderScopeFolder(id) {
  const current = element('scope-folder-current');
  if (!id) {
    current.textContent = t('scopeFolderUnbound');
    return;
  }
  if (localFoldersCache) {
    const bound = localFoldersCache.find(folder => folder.id === id);
    current.textContent = bound ? messageText('scopeFolderCurrent', bound.path) : t('scopeFolderPathUnavailable');
    return;
  }
  current.textContent = t('loadingStatus');
  if (scopeFolderRequest) return;
  const request = command('listLocalFolders');
  scopeFolderRequest = request;
  void request.then(folders => {
    if (scopeFolderRequest !== request || localFoldersCache) return;
    localFoldersCache = folders;
    renderScopeFolder(id);
  }, () => {
    if (scopeFolderRequest !== request || localFoldersCache) return;
    localFoldersCache = [];
    renderScopeFolder(id);
  });
}

function pickerScopeOptions() {
  const value = element('picker-scope-folder').value;
  return !value || value === '__create__' ? { createScopeFolder: true } : { scopeFolderId: value };
}

async function openPicker(info, directoryKey) {
  pendingPicker = { info, directoryKey };
  element('workspace-picker').hidden = false;
  element('picker-title').textContent = messageText('pickerFolder', info.directoryName);
  element('picker-hint').textContent = t(info.mode === 'empty' ? 'pickerEmpty' : 'pickerExisting');
  element('connect-single').hidden = info.mode !== 'empty';
  element('new-workspace-scope').value = 'full';
  const hasScopedWorkspace = (info.workspaces || []).some(item => item.workspace.scope === 'folder') || info.workspace?.scope === 'folder';
  const folders = await loadLocalFolders();
  populateScopeSelect(element('picker-scope-folder'), folders, { includeCreate: true, selectedId: view?.config?.scopeFolderId || null });
  element('picker-scope-row').hidden = !hasScopedWorkspace;
  element('picker-list').replaceChildren();
  for (const issue of info.directoryIssues || []) {
    element('picker-list').append(row(messageText('pickerUnavailable', issue.file), issue.message));
  }
  for (const item of info.workspaces || []) {
    const isCurrent = item.workspace.id === view?.config?.workspace?.id && item.slug === view?.config?.workspaceSlug;
    const scoped = item.workspace.scope === 'folder';
    const peerText = item.peers?.length
      ? messageText('pickerDevices', item.peers.map(p => `${p.label || t('untitled')} (#${p.actor.slice(0, 6)})`).join(', '))
      : t('pickerNoDevices');
    const detail = scoped ? `${t('scopeFolderTag', '仅同步指定文件夹')} · ${peerText}` : peerText;
    const name = `${item.workspace.name || item.slug} · ${item.workspace.id.slice(0, 8)}`;
    const title = isCurrent ? messageText('pickerCurrent', name) : name;
    element('picker-list').append(row(title, detail, async () => {
      const scopeChoice = scoped ? pickerScopeOptions() : {};
      await connectWorkspace({ workspaceSlug: item.slug, expectedWorkspaceId: item.workspace.id, connection: 'join', ...scopeChoice }, item.peers);
    }, t(isCurrent ? 'pickerReconnect' : 'pickerJoin')));
  }
  for (const item of info.unavailableWorkspaces || []) {
    element('picker-list').append(row(messageText('pickerUnavailable', item.slug), item.message));
  }
  if (!info.workspaces?.length && !info.unavailableWorkspaces?.length && !info.directoryIssues?.length && info.mode === 'hub') {
    element('picker-list').append(row(t('pickerNoWorkspaces'), t('pickerFirstWorkspace')));
  }
  if (info.workspace) {
    const scoped = info.workspace.scope === 'folder';
    const desc = scoped ? `${t('scopeFolderTag', '仅同步指定文件夹')} · ${t('singleWorkspace')}` : t('singleWorkspace');
    element('picker-list').append(row(info.workspace.name || t('pickerRoot'), desc, async () => {
      const scopeChoice = scoped ? pickerScopeOptions() : {};
      await connectWorkspace({ workspaceSlug: null, expectedWorkspaceId: info.workspace.id, connection: 'join', ...scopeChoice }, info.peers);
    }, t('pickerConnectRoot')));
  }
}

async function confirmConnection(selection) {
  let result = await command('configure', { settings: selection });
  while (result.switchPreview) {
    const p = result.switchPreview;
    const receive = p.inboundDetails.map(item => item.title).join(', ');
    const send = p.outboundTitles.join(', ');
    const message = [
      messageText('switchPreviewTitle', p.title),
      messageText('switchPreviewReceive', p.inbound.total) + (receive ? ' ' + messageText('switchPreviewExamples', receive) : ''),
      messageText('switchPreviewSend', p.outbound) + (send ? ' ' + messageText('switchPreviewExamples', send) : ''),
      t('switchPreviewIsolation'),
      t('switchPreviewConfirm'),
    ];
    if (!window.confirm(message.join('\n'))) return null;
    result = await command('configure', { settings: { ...selection, switchConsent: p.key } });
  }
  return result;
}

// Keep the original connection until the user confirms a cross-workspace merge.
async function connectWorkspace(selection, peers = []) {
  const picker = pendingPicker;
  const directoryKey = picker?.directoryKey ?? undefined;
  const current = settings();
  const baseLabel = current.label || defaultLabel;
  const label = !view?.config?.workspace || baseLabel === defaultLabel
    ? suggestProfileLabel(baseLabel, peers, view?.actor)
    : baseLabel;
  const next = await confirmConnection({ ...current, label, directoryKey,
    expectedConnectionRevision: picker?.info.connectionRevision, ...selection });
  if (!next) return;
  element('label').value = next.config.label || label;
  await closePicker();
  render(next, { resetWorkspaceName: true, resetSafeguard: true });
}

// Refresh the settings and the current page of recovery records.
function render(next, { resetWorkspaceName = false, resetSafeguard = false } = {}) {
  const previouslyViewedWorkspace = view?.config.workspace?.id;
  if (view && (view.config.connectionRevision !== next.config.connectionRevision ||
    previouslyViewedWorkspace !== next.config.workspace?.id || view.config.scopeFolderId !== next.config.scopeFolderId)) {
    resetConnectionControls();
  }
  view = next;
  const phase = view.status.phase;
  const labels = {
    setup: t('phaseSetup', '开始设置'),
    preview: t('phasePreview', '等待开始'),
    ready: t('phaseReady', '自动同步中'),
    paused: t('phasePaused', '已暂停'),
    permission: t('phasePermission', '需要目录授权'),
    safeguard: t('phaseSafeguard', '安全熔断已拦截'),
    error: t('phaseError', '等待重试'),
  };
  element('status-title').textContent = labels[phase] || t('settingsTitle');
  element('status-message').textContent = syncStatusMessage(view.status);
  element('status-dot').className = `dot ${phase}`;
  element('browser-label').textContent = view.config.label || defaultLabel;
  element('bookmark-count').textContent = view.bookmarks.toLocaleString();
  element('folder-count').textContent = view.folders.toLocaleString();
  element('last-sync').textContent = view.status.lastSync
    ? new Date(view.status.lastSync).toLocaleTimeString(uiLanguage(), { hour12: false })
    : t('notSynced', '尚未同步');
  element('directory-name').textContent = view.config.directoryName || t('noSharedFolder');
  const ws = view.config.workspace;
  if (ws) {
    const wsTitle = messageText('workspaceDisplay', ws.name || ws.id.slice(0, 8));
    const modeHint = view.config.workspaceSlug ? messageText('hubWorkspace', view.config.workspaceSlug) : t('singleWorkspace');
    const scopeHint = ws.scope === 'folder' ? t('scopeFolderTag', '仅同步指定文件夹') : t('scopeFull', '全部书签（默认）');
    element('workspace-name').textContent = `${wsTitle} · ${ws.id.slice(0, 8)} · ${modeHint} · ${scopeHint}`;
  } else {
    element('workspace-name').textContent = t('directoryPreview');
  }
  const isFolderScope = ws?.scope === 'folder';
  element('scope-details').hidden = !ws;
  element('scope-folder-panel').hidden = !ws || !isFolderScope;
  element('exclude-folders-panel').hidden = !ws || isFolderScope;
  if (isFolderScope) renderScopeFolder(view.config.scopeFolderId);
  element('advanced-overwrite').hidden = !ws || phase === 'permission';
  if (!initialized) {
    element('label').value = view.config.label || defaultLabel;
    element('interval').value = String(view.config.intervalSeconds);
  }
  const safeguardInput = element('safeguard');
  if (!initialized || resetSafeguard || Number(safeguardInput.value) === safeguardBaseline) {
    const guard = view.config.safeguard;
    safeguardBaseline = guard?.enabled === false ? 0 : (guard?.ratio ?? 0.5);
    safeguardInput.value = String(safeguardBaseline);
  }
  const workspaceInput = element('workspace-label');
  if (!initialized || resetWorkspaceName || previouslyViewedWorkspace !== ws?.id || workspaceInput.value.trim() === workspaceNameBaseline) {
    workspaceNameBaseline = ws?.name || '';
    workspaceInput.value = workspaceNameBaseline;
  }
  initialized = true;
  const blocked = phase === 'permission' || phase === 'safeguard';
  element('enable').hidden = !ws || view.config.enabled || blocked;
  element('enable').textContent = view.status.lastSync ? t('btnResume', '恢复自动同步') : t('btnEnable', '开始自动同步');
  element('sync').hidden = !ws || (phase === 'preview' && !view.status.lastSync) || blocked;
  element('pause').hidden = !view.config.enabled || phase === 'safeguard';
  element('grant').hidden = phase !== 'permission';
  element('resume-folder-import').hidden = !view.folderImportPending;
  element('discard-folder-import').hidden = !view.folderImportPending;
  element('save').hidden = !ws;
  element('switch-workspace').hidden = !ws || phase === 'permission';
  element('choose').textContent = t(ws ? 'changeDirectory' : 'chooseDirectory');
  const guardState = phase === 'safeguard' ? view.status.safeguard : null;
  const guardBatches = guardState ? guardState.batches || [guardState] : [];
  element('safeguard-box').hidden = !guardState;
  if (guardState) {
    element('safeguard-detail').textContent = guardBatches.map(formatGuardBatch).join(' ');
  }
  const plan = view.status.plan;
  element('plan').hidden = phase !== 'preview' || !plan;
  if (plan) {
    const counts = messageText('backupChangeCounts', plan.creates, plan.updates, plan.moves, plan.removes, plan.reorders || 0);
    element('plan').textContent = messageText('syncPreviewCounts', counts);
  }
  const cloudWarning = phase === 'preview' && !view.status.lastSync && (view.status.peers?.length || view.status.usesArchivedData);
  element('plan-cloud-note').hidden = !cloudWarning;
  if (cloudWarning) {
    const peerNames = view.status.peers?.map(peer => peer.label || t('otherDevice')).join(', ');
    const source = peerNames ? messageText('syncPreviewPeers', peerNames) : t('syncPreviewArchive');
    element('plan-cloud-note').textContent = source + ' ' + t('syncPreviewCloud');
  }
  const planDetails = view.status.planDetails || [];
  const showDetails = (phase === 'preview' || phase === 'safeguard') && planDetails.length > 0;
  element('plan-details').hidden = !showDetails;
  if (showDetails) {
    const totalCount = guardState ? guardBatches.reduce((sum, batch) => sum + batch.removes, 0) : (plan?.total || planDetails.length);
    element('plan-details-summary').textContent = t('planDetailsCount', `查看预计变更明细（${planDetails.length} / ${totalCount}）`,
      [String(planDetails.length), String(totalCount)]);
    element('plan-details-list').replaceChildren();
    for (const item of planDetails) element('plan-details-list').append(planRow(item));
  }
  element('peers').replaceChildren();
  for (const peer of view.status.peers || []) {
    const shortId = peer.actor.slice(0, 6);
    const label = peer.label || t('otherDevice');
    element('peers').append(row(
      `${label} · #${shortId}`,
      messageText('peerLastPublish', formatTime(peer.modified)),
      async () => {
        if (!window.confirm(messageText('peerArchiveConfirm', `${label} (#${shortId})`))) return;
        render(await command('archivePeer', { actor: peer.actor, versions: peer.versions, recovery: recoveryQuery() }));
      },
      t('peerArchive'),
    ));
  }
  if (!view.status.peers?.length) element('peers').append(row(t('peerWaiting'), t('peersPlaceholder')));
  element('recovery').replaceChildren();
  for (const conflict of view.conflicts.slice(0, 30)) {
    const fields = { title: 'conflictTitle', url: 'conflictUrl', parent: 'conflictParent', deleted: 'conflictDeleted' };
    const display = (value, formatted) => conflict.field === 'deleted'
      ? t(value ? 'conflictRemovedValue' : 'conflictKeptValue')
      : String(formatted ?? value).slice(0, 120);
    const winnerText = display(conflict.winner.value, conflict.winnerDisplay);
    const loserText = display(conflict.loser.value, conflict.loserDisplay);
    const detail = messageText('conflictDetail', conflict.winnerLabel || t('conflictCurrent'), winnerText,
      conflict.loserLabel || t('otherDevice'), loserText, formatTime(conflict.loser.stamp.time));
    element('recovery').append(row(
      `${conflict.title} · ${messageText('conflictLabel', t(fields[conflict.field]))}`,
      detail,
      [
        {
          label: conflict.field === 'deleted' && conflict.loser.value
            ? t('recoveryUseDeletedVersion', '采用删除版本') : t('recoveryRestoreOther', '恢复另一版'),
          onClick: async () => render(await command('restore', { id: conflict.id, conflictKey: conflict.key, recovery: recoveryQuery() })),
        },
        {
          label: t('recoveryDismiss', '忽略冲突'),
          onClick: async () => render(await command('dismissConflict', { conflictKey: conflict.key, recovery: recoveryQuery() })),
        },
      ],
    ));
  }
  for (const item of view.deleted) {
    const title = messageText(item.kind === 'folder' ? 'deletedFolderLabel' : 'deletedBookmarkLabel', item.title || t('untitled'));
    element('recovery').append(row(title,
      `${item.url || t('deletedFolderDetail')} · ${formatTime(item.at)}`,
      async () => render(await command('restore', { id: item.id, recovery: recoveryQuery() }))));
  }
  if (!view.deleted.length && !view.conflicts.length) {
    const hasFilter = Boolean(element('recovery-query')?.value?.trim()) || (element('recovery-filter')?.value || 'all') !== 'all';
    element('recovery').append(row(
      hasFilter ? t('recoveryNoMatch', '没有匹配的恢复记录') : t('recoveryEmpty', '暂无恢复记录'),
      t(hasFilter ? 'recoveryClearFilters' : 'recoveryEmptyHelp'),
    ));
  }
  renderDeletedNavigation();
  const healed = view.status.actorHealed
    ? ` · 克隆配置已自愈 ${view.status.actorHealed.from.slice(0, 6)}→${view.status.actorHealed.to.slice(0, 6)}`
    : '';
  element('diagnostics').textContent = `本端标识 ${view.actor} · 忽略只读项 ${view.status.ignored || 0} · 恢复记录 ${view.totalDeletedCount ?? view.deletedCount} · 最近触发 ${view.status.reason || '尚无'}${view.status.repairs?.length ? ` · 已处理文件夹冲突 ${view.status.repairs.length}` : ''}${healed}`;
}

// Keep page boundaries correct after restores or a background refresh.
function renderDeletedNavigation() {
  if (!view) return;
  const { deletedPage, deletedPages } = view;
  element('deleted-pages').hidden = deletedPages < 2;
  const pageLabel = messageText('recoveryPageNumber', deletedPage + 1, deletedPages);
  if (element('deleted-page').textContent !== pageLabel) element('deleted-page').textContent = pageLabel;
  element('deleted-previous').disabled = busy || deletedPage <= 0;
  element('deleted-next').disabled = busy || deletedPage + 1 >= deletedPages;
}

async function runAction(action) {
  if (busy) return;
  busy = true;
  ++recoveryRequest;
  element('notice').hidden = true;
  document.querySelectorAll('button').forEach(button => { button.disabled = true; });
  try { await action(); }
  catch (error) {
    if (error.name !== 'AbortError') showError(error);
  } finally {
    busy = false;
    document.querySelectorAll('button').forEach(button => { button.disabled = false; });
    renderDeletedNavigation();
    void refreshRecovery();
  }
}

function showError(error) {
  let message = error.message;
  if (error.code === 'permission' || error.name === 'NotAllowedError' || error.name === 'SecurityError') {
    message = t('recoveryGrantError', '尚未取得目录读写权限。请重新选择目录并允许访问，或点击“恢复目录授权”。');
  }
  const backupErrors = {
    'backup-changed': 'backupChanged',
    'backup-workspace-required': 'backupWorkspaceRequired',
    'backup-root-mapping': 'backupRootMapping',
    'backup-exclusion-mapping': 'backupExclusionMapping',
    'backup-import-pending': 'backupImportPending',
    'backup-import-changed': 'backupImportChanged',
    'safeguard-settings-changed': 'safeguardSettingsChanged',
    'overwrite-changed': 'overwriteChanged',
    'overwrite-empty-workspace': 'overwriteEmptyWorkspace',
    'scope-folder-required': 'scopeFolderRequired',
    'scope-folder-missing': 'scopeFolderMissing',
    'scope-folder-excluded': 'scopeFolderExcluded',
    'workspace-scope-changed': 'workspaceScopeChanged',
    'exclude-identity-unknown': 'excludeIdentityUnknown',
  };
  element('notice').textContent = backupErrors[error.code] ? t(backupErrors[error.code], message) : message;
  element('notice').hidden = false;
}

function settings() {
  const ratio = Number(element('safeguard').value);
  const changed = ratio !== safeguardBaseline;
  return {
    label: element('label').value.trim() || defaultLabel,
    intervalSeconds: Number(element('interval').value),
    ...(changed ? { safeguard: { enabled: ratio > 0, ratio: ratio || 0.5 }, expectedSafeguardRatio: safeguardBaseline } : {}),
  };
}

function planRow(item) {
  const operations = {
    create: t('planCreate', '新增'), update: t('planUpdate', '更新'), move: t('planMove', '移动'),
    remove: t('planRemove', '删除'), reorder: t('planReorder', '重排'),
  };
  const kind = item.kind === 'folder' ? t('singleFolder', '文件夹') : t('singleBookmark', '书签');
  const direction = item.direction === 'incoming' ? t('incoming', '拉取') : item.direction === 'outgoing' ? t('outgoing', '发布') : '';
  const label = [direction, operations[item.op]].filter(Boolean).join(' · ');
  return row(`[${label}] ${item.title} · ${kind}`,
    item.parentTitle ? t('planLocation', `位置：${item.parentTitle}`, item.parentTitle) : t('planReorderHint', '调整同级子项顺序'));
}

function showBackupPreview(preview, options) {
  pendingBackup = { preview, options };
  element('backup-preview').hidden = false;
  const modeLabel = preview.mode === 'folder' ? t('backupImportFolder', '导入为独立恢复文件夹') : t('backupRollback', '整树回滚');
  element('backup-preview-title').textContent = `${t('backupPreview', '快照恢复预览')} · ${modeLabel} · ${formatTime(preview.createdAt)}`;
  const p = preview.plan;
  const snapshotCounts = [String(preview.bookmarks), String(preview.folders)];
  const countChanges = plan => t('backupChangeCounts',
    `新增 ${plan.creates}，更新 ${plan.updates}，移动 ${plan.moves}，删除 ${plan.removes}，重排 ${plan.reorders}。`,
    [plan.creates, plan.updates, plan.moves, plan.removes, plan.reorders].map(String));
  const local = preview.mode === 'folder'
    ? t('backupFolderSummary', `将在独立文件夹中导入 ${preview.bookmarks} 条书签和 ${preview.folders} 个文件夹。`, snapshotCounts)
    : `${t('backupLocalChanges', '本端预计变更')} · ${countChanges(p)}`;
  const shared = preview.workspacePlan
    ? `${t('backupSharedChanges', '工作区预计变更')} · ${countChanges(preview.workspacePlan)}` : '';
  element('backup-preview-summary').textContent = [local, shared].filter(Boolean).join(' ');
  element('backup-preview-list').replaceChildren();
  for (const item of preview.details || []) element('backup-preview-list').append(planRow(item));
  for (const item of preview.workspacePlan?.removed || []) {
    element('backup-preview-list').append(planRow({ ...item, direction: 'outgoing' }));
  }
  if (!p.total && !preview.workspacePlan?.total) {
    element('backup-preview-list').append(row(t('backupNoChange', '当前书签已与该快照一致'), ''));
  }
}

function renderBackups(backups) {
  element('backups-list').replaceChildren();
  if (!backups.length) {
    element('backups-list').append(row(t('backupEmpty'), t('backupEmptyHelp')));
    return;
  }
  for (const item of backups) {
    if (item.corrupted) {
      element('backups-list').append(row(messageText('backupDamaged', item.name), item.error || t('backupInvalidFile')));
      continue;
    }
    const sizeKb = Math.max(1, Math.round((item.size || 0) / 1024));
    element('backups-list').append(row(
      `${formatTime(item.createdAt)} · ${item.label || item.actor.slice(0, 6)}`,
      messageText('backupListCounts', item.bookmarks, item.folders, sizeKb),
      [
        {
          label: t('backupReviewRestore', '预览回滚'),
          className: 'primary',
          onClick: async () => {
            const preview = await command('previewBackupRestore', { options: { name: item.name, mode: 'replace' } });
            showBackupPreview(preview, { name: item.name, mode: 'replace' });
          },
        },
        {
          label: t('backupImportFolder', '导入为新文件夹'),
          onClick: async () => {
            const preview = await command('previewBackupRestore', { options: { name: item.name, mode: 'folder' } });
            showBackupPreview(preview, { name: item.name, mode: 'folder' });
          },
        },
      ],
    ));
  }
}

function renderExcludedFolders(folders) {
  const list = element('excluded-folders-list');
  list.replaceChildren();
  if (!folders.length) {
    list.append(row(t('excludeEmpty', '暂无可排除的本地文件夹'), t('excludeEmptyHelp', '根目录本身不可排除，可在书签栏或其他收藏夹下创建子文件夹。')));
    element('save-excluded-folders').hidden = true;
    return;
  }
  for (const folder of folders) {
    const label = document.createElement('label');
    label.className = 'check-row';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = folder.id;
    input.checked = Boolean(folder.isExcluded);
    const body = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = folder.path;
    const detail = document.createElement('small');
    detail.textContent = messageText('excludeFolderChildren', folder.childCount);
    body.append(title, detail);
    label.append(input, body);
    list.append(label);
  }
  element('save-excluded-folders').hidden = false;
}

function showOverwritePreview(preview) {
  pendingOverwrite = preview;
  element('overwrite-preview').hidden = false;
  const dirLabel = preview.direction === 'push'
    ? t('overwritePushTitle', '以本端覆盖工作区')
    : t('overwritePullTitle', '以工作区覆盖本端');
  element('overwrite-preview-title').textContent = `${t('overwritePreviewTitle', '单向覆盖影响预览')} · ${dirLabel}`;
  const countChanges = plan => t('backupChangeCounts',
    `新增 ${plan.creates}，更新 ${plan.updates}，移动 ${plan.moves}，删除 ${plan.removes}，重排 ${plan.reorders}。`,
    [plan.creates, plan.updates, plan.moves, plan.removes, plan.reorders].map(String));
  const local = `${t('backupLocalChanges', '本端预计变更')} · ${countChanges(preview.plan)}`;
  const shared = `${t('backupSharedChanges', '工作区预计变更')} · ${countChanges(preview.workspacePlan)}`;
  element('overwrite-preview-summary').textContent = `${local} ${shared}`;
  const list = element('overwrite-preview-list');
  list.replaceChildren();
  for (const item of preview.details || []) list.append(planRow(item));
  for (const item of preview.workspacePlan?.details || []) list.append(planRow(item));
  if (!preview.plan.total && !preview.workspacePlan.total) {
    list.append(row(t('overwriteNoChange', '当前本端与共享工作区已完全一致。'), ''));
  }
}

element('choose').onclick = () => runAction(async () => {
  await closePicker();
  const handle = await window.showDirectoryPicker({ mode: 'readwrite', id: 'bookmark-sync-shared-directory' });
  const directoryKey = `selection:${crypto.randomUUID()}`;
  await database.set(directoryKey, handle);
  try {
    const info = await command('inspectDirectory', { settings: { directoryKey } });
    if (info.mode === 'hub' || info.mode === 'empty' || info.workspace?.scope === 'folder') {
      await openPicker(info, directoryKey);
      return;
    }
    const label = !view?.config?.workspace || settings().label === defaultLabel
      ? suggestProfileLabel(settings().label, info.peers || [], view?.actor)
      : settings().label;
    const next = await confirmConnection({ ...settings(), label, directoryKey, workspaceSlug: null,
      connection: 'join', expectedWorkspaceId: info.workspace?.id, expectedConnectionRevision: info.connectionRevision });
    if (next) {
      element('label').value = next.config.label || label;
      render(next, { resetWorkspaceName: true, resetSafeguard: true });
    }
    await database.remove(directoryKey);
  } catch (error) {
    await database.remove(directoryKey).catch(() => {});
    throw error;
  }
});
element('switch-workspace').onclick = () => runAction(async () => {
  await closePicker();
  const info = await command('inspectDirectory');
  await openPicker(info, null);
});
element('new-workspace-scope').onchange = () => {
  const hasScoped = (pendingPicker?.info?.workspaces || []).some(item => item.workspace.scope === 'folder') ||
    pendingPicker?.info?.workspace?.scope === 'folder';
  element('picker-scope-row').hidden = element('new-workspace-scope').value !== 'folder' && !hasScoped;
};
element('picker-cancel').onclick = () => runAction(async () => { await closePicker(); });
element('connect-single').onclick = () => runAction(async () => {
  const workspaceName = element('new-workspace-name').value.trim() || undefined;
  const workspaceScope = element('new-workspace-scope').value;
  const scopeChoice = workspaceScope === 'folder' ? pickerScopeOptions() : {};
  await connectWorkspace({ workspaceSlug: null, workspaceName, workspaceScope, connection: 'single', ...scopeChoice });
});
element('create-workspace').onclick = () => runAction(async () => {
  const workspaceName = element('new-workspace-name').value.trim();
  if (!workspaceName) throw new Error(t('workspaceNameRequired'));
  const workspaceScope = element('new-workspace-scope').value;
  const scopeChoice = workspaceScope === 'folder' ? pickerScopeOptions() : {};
  await connectWorkspace({ workspaceName, workspaceScope, connection: 'new', ...scopeChoice });
});
element('refresh-scope-folders').onclick = () => runAction(async () => {
  const folders = await loadLocalFolders();
  populateScopeSelect(element('scope-folder-select'), folders, { includeCreate: true, selectedId: view?.config?.scopeFolderId || null });
  element('apply-scope-folder').hidden = false;
  if (view) render(view);
});
element('apply-scope-folder').onclick = () => runAction(async () => {
  const value = element('scope-folder-select').value;
  const scopeChoice = !value || value === '__create__' ? { createScopeFolder: true } : { scopeFolderId: value };
  const next = await confirmConnection({
    ...settings(), ...scopeChoice,
    expectedWorkspaceId: view?.config.workspace?.id,
    expectedConnectionRevision: view?.config.connectionRevision || null,
  });
  if (!next) return;
  render(next, { resetWorkspaceName: true, resetSafeguard: true });
});
element('load-excluded-folders').onclick = () => runAction(async () => {
  renderExcludedFolders(await loadLocalFolders());
});
element('save-excluded-folders').onclick = () => runAction(async () => {
  const selected = [...element('excluded-folders-list').querySelectorAll('input[type=checkbox]:checked')].map(box => box.value);
  const next = await command('setExcludedFolders', { nativeIds: selected });
  render(next);
  renderExcludedFolders(await loadLocalFolders());
});
element('preview-overwrite-push').onclick = () => runAction(async () => {
  showOverwritePreview(await command('previewOverwrite', { options: { direction: 'push' } }));
});
element('preview-overwrite-pull').onclick = () => runAction(async () => {
  showOverwritePreview(await command('previewOverwrite', { options: { direction: 'pull' } }));
});
element('overwrite-cancel').onclick = () => {
  pendingOverwrite = null;
  element('overwrite-preview').hidden = true;
};
element('overwrite-confirm').onclick = () => runAction(async () => {
  if (!pendingOverwrite) return;
  const promptKey = pendingOverwrite.direction === 'push' ? 'overwritePushPrompt' : 'overwritePullPrompt';
  if (!window.confirm(t(promptKey))) return;
  const next = await command('executeOverwrite', {
    options: { direction: pendingOverwrite.direction, consentKey: pendingOverwrite.key },
    recovery: recoveryQuery(),
  });
  pendingOverwrite = null;
  element('overwrite-preview').hidden = true;
  render(next);
});
element('grant').onclick = () => runAction(async () => {
  const handle = await database.get('directory');
  if (!handle) throw new Error(t('directorySelectionMissing'));
  const permission = await handle.requestPermission({ mode: 'readwrite' });
  if (permission !== 'granted') throw new Error(t('recoveryGrantError'));
  render(await command('permissionRestored'));
});
element('enable').onclick = () => runAction(async () => render(await command('enable')));
element('pause').onclick = () => runAction(async () => render(await command('pause')));
element('sync').onclick = () => runAction(async () => render(await command('sync')));
element('confirm-safeguard').onclick = () => runAction(async () => {
  const token = view?.status?.safeguard?.token;
  if (!token) return;
  if (!window.confirm(t('confirmSafeguardPrompt', '确认放行已显示的删除并继续同步吗？'))) return;
  render(await command('confirmLargeChange', { token, recovery: recoveryQuery() }));
});
element('pause-safeguard').onclick = () => runAction(async () => {
  render(await command('pause'));
  element('recovery-title').scrollIntoView({ behavior: 'smooth', block: 'start' });
});
element('save').onclick = () => runAction(async () => {
  const workspaceName = element('workspace-label').value.trim();
  const rename = workspaceName === workspaceNameBaseline ? {} : { workspaceName, updateWorkspaceName: true };
  const next = await command('configure', { settings: { ...settings(), ...rename, expectedWorkspaceId: view?.config.workspace?.id,
    expectedConnectionRevision: view?.config.connectionRevision || null } });
  render(next, { resetWorkspaceName: true, resetSafeguard: true });
});
element('recovery-query').oninput = () => {
  clearTimeout(searchDebounce);
  ++recoveryRequest;
  recoveryPage = 0;
  searchDebounce = setTimeout(() => {
    void refreshRecovery();
  }, 200);
};
element('recovery-filter').onchange = () => { clearTimeout(searchDebounce); void refreshRecovery(0); };
element('deleted-previous').onclick = () => { void refreshRecovery(Math.max(0, recoveryPage - 1)); };
element('deleted-next').onclick = () => { void refreshRecovery(Math.min(view.deletedPages - 1, recoveryPage + 1)); };
element('refresh-backups').onclick = () => runAction(async () => {
  renderBackups(await command('listBackups'));
});
element('resume-folder-import').onclick = () => runAction(async () => {
  const next = await command('resumeFolderImport', { recovery: recoveryQuery() });
  pendingBackup = null;
  element('backup-preview').hidden = true;
  render(next);
});
element('discard-folder-import').onclick = () => runAction(async () => {
  const taskId = view?.folderImportId;
  if (!taskId || !window.confirm(t('backupDiscardImportPrompt',
    '放弃未完成的导入？已写入的书签将保留，并在下次正常同步时作为普通书签处理。'))) return;
  const next = await command('discardFolderImport', { taskId, recovery: recoveryQuery() });
  pendingBackup = null;
  element('backup-preview').hidden = true;
  render(next);
});
element('import-backup').onclick = () => {
  element('import-backup-file').value = '';
  element('import-backup-file').click();
};
element('import-backup-file').onchange = () => runAction(async () => {
  const file = element('import-backup-file').files?.[0];
  if (!file) return;
  if (file.size > 20 * 1024 * 1024) throw new Error(t('backupFileTooLarge'));
  let parsed;
  try { parsed = JSON.parse(await file.text()); }
  catch { throw new Error(t('backupInvalidFile')); }
  const mode = window.confirm(t('backupModePrompt', '点击“确定”预览整树回滚；点击“取消”预览导入独立文件夹。')) ? 'replace' : 'folder';
  const preview = await command('previewBackupRestore', { options: { backup: parsed, mode } });
  showBackupPreview(preview, { backup: parsed, mode });
});
element('backup-cancel').onclick = () => {
  pendingBackup = null;
  element('backup-preview').hidden = true;
};
element('backup-confirm').onclick = () => runAction(async () => {
  if (!pendingBackup) return;
  const { preview, options } = pendingBackup;
  if (preview.mode === 'replace' && !window.confirm(t('backupRestorePrompt', '确认按预览回滚全部书签并将结果同步到工作区吗？'))) return;
  const next = await command('restoreBackup', { options: { ...options, consentKey: preview.key }, recovery: recoveryQuery() });
  pendingBackup = null;
  element('backup-preview').hidden = true;
  render(next);
});
element('export').onclick = () => runAction(async () => {
  const backup = await command('export');
  const url = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `BookMarkSync-backup-${new Date().toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

void refreshRecovery();
setInterval(() => {
  if (!busy && !document.hidden) void refreshRecovery();
}, 3000);
