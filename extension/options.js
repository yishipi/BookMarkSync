import { browserLabel, suggestProfileLabel } from './lib/engine.js';
import { database } from './lib/storage.js';

const element = id => document.getElementById(id);
const defaultLabel = await browserLabel(navigator);
let view;
let busy = false;
let initialized = false;
let pendingPicker = null;
let workspaceNameBaseline = '';

async function command(type, fields = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...fields });
  if (!response?.ok) throw new Error(response?.error || '扩展后台暂时无法连接，请稍后重试。');
  return response.result;
}

function formatTime(value) {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '尚未同步';
}

function row(title, description, action, actionLabel = '恢复') {
  const outer = document.createElement('div');
  outer.className = 'row';
  const content = document.createElement('div');
  const heading = document.createElement('strong');
  heading.textContent = title;
  const detail = document.createElement('small');
  detail.textContent = description;
  content.append(heading, detail);
  outer.append(content);
  if (action) {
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
}

function openPicker(info, directoryKey) {
  pendingPicker = { info, directoryKey };
  element('workspace-picker').hidden = false;
  element('picker-title').textContent = `目录「${info.directoryName}」中的工作区`;
  element('picker-hint').textContent = info.mode === 'empty'
    ? '这是一个空目录：可直接按单一目录连接，或新建命名工作区以便多 Profile 在同一总目录下隔离同步。'
    : '选择一个已有工作区加入，或在当前总目录下新建独立工作区。';
  element('connect-single').hidden = info.mode !== 'empty';
  element('picker-list').replaceChildren();
  for (const issue of info.directoryIssues || []) {
    element('picker-list').append(row(`${issue.file}（暂不可用）`, issue.message));
  }
  for (const item of info.workspaces || []) {
    const isCurrent = item.workspace.id === view?.config?.workspace?.id && item.slug === view?.config?.workspaceSlug;
    const peerText = item.peers?.length
      ? `已有设备：${item.peers.map(p => `${p.label || '未命名'} (#${p.actor.slice(0, 6)})`).join('、')}`
      : '暂无其他设备发布记录';
    const title = `${item.workspace.name || item.slug} · ${item.workspace.id.slice(0, 8)}${isCurrent ? '（当前）' : ''}`;
    element('picker-list').append(row(title, peerText, async () => {
      await connectWorkspace({ workspaceSlug: item.slug, expectedWorkspaceId: item.workspace.id, connection: 'join' }, item.peers);
    }, isCurrent ? '重新连接' : '加入此工作区'));
  }
  for (const item of info.unavailableWorkspaces || []) {
    element('picker-list').append(row(`${item.slug}（暂不可用）`, item.message));
  }
  if (!info.workspaces?.length && !info.unavailableWorkspaces?.length && !info.directoryIssues?.length && info.mode === 'hub') {
    element('picker-list').append(row('暂无工作区', '在下方输入名称创建第一个工作区。'));
  }
  if (info.workspace) {
    element('picker-list').append(row(info.workspace.name || '根目录工作区', '传统单一目录', async () => {
      await connectWorkspace({ workspaceSlug: null, expectedWorkspaceId: info.workspace.id, connection: 'join' }, info.peers);
    }, '连接根目录'));
  }
}

async function confirmConnection(selection) {
  let result = await command('configure', { settings: selection });
  while (result.switchPreview) {
    const p = result.switchPreview;
    const receive = p.inboundDetails.map(item => item.title).join('、');
    const send = p.outboundTitles.join('、');
    const message = [
      `切换到「${p.title}」后会合并当前浏览器 Profile 的整份书签。`,
      `本端预计变更 ${p.inbound.total} 项${receive ? '，包括 ' + receive : ''}。`,
      `目标工作区预计接收 ${p.outbound} 项${send ? '，包括 ' + send : ''}。`,
      '个人和工作书签需要隔离时，请取消并使用不同的浏览器 Profile。',
      '是否确认切换并合并这些书签？',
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
  render(next, { resetWorkspaceName: true });
}

// Refresh the settings and the current page of recovery records.
function render(next, { resetWorkspaceName = false } = {}) {
  const previouslyViewedWorkspace = view?.config.workspace?.id;
  view = next;
  const phase = view.status.phase;
  const labels = { setup: '开始设置', preview: '等待开始', ready: '自动同步中', paused: '已暂停', permission: '需要目录授权', error: '等待重试' };
  element('status-title').textContent = labels[phase] || '本地书签同步';
  element('status-message').textContent = view.status.message;
  element('status-dot').className = `dot ${phase}`;
  element('browser-label').textContent = view.config.label || defaultLabel;
  element('bookmark-count').textContent = view.bookmarks.toLocaleString();
  element('folder-count').textContent = view.folders.toLocaleString();
  element('last-sync').textContent = view.status.lastSync ? new Date(view.status.lastSync).toLocaleTimeString('zh-CN', { hour12: false }) : '尚未同步';
  element('directory-name').textContent = view.config.directoryName || '尚未连接目录';
  const ws = view.config.workspace;
  if (ws) {
    const wsTitle = ws.name ? `工作区「${ws.name}」` : `工作区 ${ws.id.slice(0, 8)}`;
    const modeHint = view.config.workspaceSlug ? `多工作区 ${view.config.workspaceSlug}` : '单一目录';
    element('workspace-name').textContent = `${wsTitle} · ${ws.id.slice(0, 8)} · ${modeHint}`;
  } else {
    element('workspace-name').textContent = '首次连接后会显示合并预览，不会立即修改书签。';
  }
  if (!initialized) {
    element('label').value = view.config.label || defaultLabel;
    element('interval').value = String(view.config.intervalSeconds);
  }
  const workspaceInput = element('workspace-label');
  if (!initialized || resetWorkspaceName || previouslyViewedWorkspace !== ws?.id || workspaceInput.value.trim() === workspaceNameBaseline) {
    workspaceNameBaseline = ws?.name || '';
    workspaceInput.value = workspaceNameBaseline;
  }
  initialized = true;
  element('enable').hidden = !ws || view.config.enabled || phase === 'permission';
  element('enable').textContent = view.status.lastSync ? '恢复自动同步' : '开始自动同步';
  element('sync').hidden = !ws || (phase === 'preview' && !view.status.lastSync) || phase === 'permission';
  element('pause').hidden = !view.config.enabled;
  element('grant').hidden = phase !== 'permission';
  element('save').hidden = !ws;
  element('switch-workspace').hidden = !ws || phase === 'permission';
  element('choose').textContent = ws ? '更换目录' : '选择目录';
  const plan = view.status.plan;
  element('plan').hidden = phase !== 'preview' || !plan;
  if (plan) {
    const reorderText = plan.reorders ? `，调整排序 ${plan.reorders} 个文件夹` : '';
    element('plan').textContent = `本端预计：新增 ${plan.creates}，更新 ${plan.updates}，移动 ${plan.moves}，删除 ${plan.removes}${reorderText}。首次合并的匹配歧义会保留；完整备份在应用前保存。`;
  }
  const cloudWarning = phase === 'preview' && !view.status.lastSync && (view.status.peers?.length || view.status.usesArchivedData);
  element('plan-cloud-note').hidden = !cloudWarning;
  if (cloudWarning) {
    const peerNames = view.status.peers?.map(peer => peer.label || '另一端').join('、');
    const source = peerNames ? `该工作区已有其他端（${peerNames}）。` : '该工作区有其他端留下的归档书签。';
    element('plan-cloud-note').textContent = `多 Profile 提醒：${source}若各 Profile 开启了不同账号的浏览器云同步，合并后的书签会同步到各自云账号，请确认无需隔离。`;
  }
  const planDetails = view.status.planDetails || [];
  const showDetails = phase === 'preview' && planDetails.length > 0;
  element('plan-details').hidden = !showDetails;
  if (showDetails) {
    const opLabels = { create: '新增', update: '更新', move: '移动', remove: '删除', reorder: '重排' };
    element('plan-details-summary').textContent = `查看预计变更明细（显示 ${planDetails.length} / ${plan?.total || planDetails.length} 项）`;
    element('plan-details-list').replaceChildren();
    for (const item of planDetails) {
      const kind = item.kind === 'folder' ? '文件夹' : '书签';
      const detail = item.parentTitle ? `位置：${item.parentTitle}` : '调整同级子项顺序';
      element('plan-details-list').append(row(`[${opLabels[item.op] || item.op}] ${item.title} · ${kind}`, detail));
    }
  }
  element('peers').replaceChildren();
  for (const peer of view.status.peers || []) {
    const shortId = peer.actor.slice(0, 6);
    element('peers').append(row(
      `${peer.label || '另一端'} · #${shortId}`,
      `最近发布 ${formatTime(peer.modified)}`,
      async () => {
        if (!window.confirm(`确定归档「${peer.label || '另一端'} (#${shortId})」当前显示的副本吗？\n归档保存在 backups/archived-replicas/。该设备再次发布时会重新出现在列表中。`)) return;
        render(await command('archivePeer', { actor: peer.actor, versions: peer.versions, deletedPage: view.deletedPage }));
      },
      '移除离线端',
    ));
  }
  if (!view.status.peers?.length) element('peers').append(row('等待另一端', '请在另一个浏览器或 Profile 中安装扩展，连接同一工作区并开始同步。'));
  element('recovery').replaceChildren();
  for (const conflict of view.conflicts.slice(0, 30)) {
    const fields = { title: '标题', url: '网址', parent: '位置', deleted: '删除状态' };
    element('recovery').append(row(`${conflict.title} · ${fields[conflict.field]}冲突`,
      `保留版本：${String(conflict.loser.value).slice(0, 220)} · ${formatTime(conflict.loser.stamp.time)}`,
      async () => render(await command('restore', { id: conflict.id, conflictKey: conflict.key, deletedPage: view.deletedPage }))));
  }
  for (const item of view.deleted) {
    element('recovery').append(row(`${item.title || '未命名'} · 已删除${item.kind === 'folder' ? '文件夹' : '书签'}`,
      `${item.url || '恢复文件夹时会恢复同一次删除的子项'} · ${formatTime(item.at)}`,
      async () => render(await command('restore', { id: item.id, deletedPage: view.deletedPage }))));
  }
  if (!view.deleted.length && !view.conflicts.length) element('recovery').append(row('暂无恢复记录', '同时修改产生的冲突版本和已删除内容会显示在这里。'));
  renderDeletedNavigation();
  const healed = view.status.actorHealed
    ? ` · 克隆配置已自愈 ${view.status.actorHealed.from.slice(0, 6)}→${view.status.actorHealed.to.slice(0, 6)}`
    : '';
  element('diagnostics').textContent = `本端标识 ${view.actor} · 忽略只读项 ${view.status.ignored || 0} · 恢复记录 ${view.deletedCount} · 最近触发 ${view.status.reason || '尚无'}${view.status.repairs?.length ? ` · 已处理文件夹冲突 ${view.status.repairs.length}` : ''}${healed}`;
}

// Keep page boundaries correct after restores or a background refresh.
function renderDeletedNavigation() {
  if (!view) return;
  const { deletedPage, deletedPages } = view;
  element('deleted-pages').hidden = deletedPages < 2;
  const pageLabel = `第 ${deletedPage + 1} / ${deletedPages} 页`;
  if (element('deleted-page').textContent !== pageLabel) element('deleted-page').textContent = pageLabel;
  element('deleted-previous').disabled = busy || deletedPage <= 0;
  element('deleted-next').disabled = busy || deletedPage + 1 >= deletedPages;
}

async function runAction(action) {
  if (busy) return;
  busy = true;
  element('notice').hidden = true;
  document.querySelectorAll('button').forEach(button => { button.disabled = true; });
  try { await action(); }
  catch (error) {
    if (error.name !== 'AbortError') {
      element('notice').textContent = error.name === 'NotAllowedError' || error.name === 'SecurityError'
        ? '尚未取得目录读写权限。请重新选择目录并允许访问，或点击“恢复目录授权”。'
        : error.message;
      element('notice').hidden = false;
    }
  } finally {
    busy = false;
    document.querySelectorAll('button').forEach(button => { button.disabled = false; });
    renderDeletedNavigation();
  }
}

function settings() {
  return {
    label: element('label').value.trim() || defaultLabel,
    intervalSeconds: Number(element('interval').value),
  };
}

element('choose').onclick = () => runAction(async () => {
  await closePicker();
  const handle = await window.showDirectoryPicker({ mode: 'readwrite', id: 'bookmark-sync-shared-directory' });
  const directoryKey = `selection:${crypto.randomUUID()}`;
  await database.set(directoryKey, handle);
  try {
    const info = await command('inspectDirectory', { settings: { directoryKey } });
    if (info.mode === 'hub' || info.mode === 'empty') {
      openPicker(info, directoryKey);
      return;
    }
    const label = !view?.config?.workspace || settings().label === defaultLabel
      ? suggestProfileLabel(settings().label, info.peers || [], view?.actor)
      : settings().label;
    const next = await confirmConnection({ ...settings(), label, directoryKey, workspaceSlug: null,
      connection: 'join', expectedWorkspaceId: info.workspace?.id, expectedConnectionRevision: info.connectionRevision });
    if (next) {
      element('label').value = next.config.label || label;
      render(next, { resetWorkspaceName: true });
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
  openPicker(info, null);
});
element('picker-cancel').onclick = () => runAction(async () => { await closePicker(); });
element('connect-single').onclick = () => runAction(async () => {
  const workspaceName = element('new-workspace-name').value.trim() || undefined;
  await connectWorkspace({ workspaceSlug: null, workspaceName, connection: 'single' });
});
element('create-workspace').onclick = () => runAction(async () => {
  const workspaceName = element('new-workspace-name').value.trim();
  if (!workspaceName) throw new Error('请输入新建工作区的名称，例如“工作书签”或“个人书签”。');
  await connectWorkspace({ workspaceName, connection: 'new' });
});
element('grant').onclick = () => runAction(async () => {
  const handle = await database.get('directory');
  if (!handle) throw new Error('目录记录不存在，请重新选择目录。');
  const permission = await handle.requestPermission({ mode: 'readwrite' });
  if (permission !== 'granted') throw new Error('尚未授予读写权限，自动同步会继续等待。');
  render(await command('permissionRestored'));
});
element('enable').onclick = () => runAction(async () => render(await command('enable')));
element('pause').onclick = () => runAction(async () => render(await command('pause')));
element('sync').onclick = () => runAction(async () => render(await command('sync')));
element('save').onclick = () => runAction(async () => {
  const workspaceName = element('workspace-label').value.trim();
  const rename = workspaceName === workspaceNameBaseline ? {} : { workspaceName, updateWorkspaceName: true };
  const next = await command('configure', { settings: { ...settings(), ...rename, expectedWorkspaceId: view?.config.workspace?.id,
    expectedConnectionRevision: view?.config.connectionRevision || null } });
  render(next, { resetWorkspaceName: true });
});
element('deleted-previous').onclick = () => runAction(async () => {
  render(await command('status', { deletedPage: view.deletedPage - 1 }));
});
element('deleted-next').onclick = () => runAction(async () => {
  render(await command('status', { deletedPage: view.deletedPage + 1 }));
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

void runAction(async () => render(await command('status')));
setInterval(() => {
  if (busy || document.hidden) return;
  const deletedPage = view?.deletedPage;
  void command('status', { deletedPage }).then(next => {
    if (!busy && view?.deletedPage === deletedPage) render(next);
  }).catch(() => {});
}, 3000);
