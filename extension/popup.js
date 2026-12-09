import { browserLabel } from './lib/engine.js';
import { applyI18n, syncStatusMessage, t, uiLanguage } from './lib/i18n.js';

const element = id => document.getElementById(id);
const defaultLabel = await browserLabel(navigator);
let busy = false;

applyI18n();

async function command(type, fields = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...fields });
  if (!response?.ok) throw new Error(response?.error || t('statusUnavailable', '扩展后台暂时无法连接，请稍后重试。'));
  return response.result;
}

function render(view) {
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
  element('status-title').textContent = labels[phase] || 'BookMarkSync';
  element('status-dot').className = `dot ${phase}`;
  element('browser-label').textContent = view.config.label || defaultLabel;
  const ws = view.config.workspace;
  element('workspace-info').textContent = ws
    ? `${view.config.directoryName || t('sharedFolder', '共享目录')} · ${ws.name || ws.id.slice(0, 8)}`
    : t('noSharedFolder', '尚未连接共享目录');
  element('status-message').textContent = syncStatusMessage(view.status);
  element('bookmark-count').textContent = view.bookmarks.toLocaleString();
  element('folder-count').textContent = view.folders.toLocaleString();
  element('last-sync').textContent = view.status.lastSync
    ? new Date(view.status.lastSync).toLocaleTimeString(uiLanguage(), { hour12: false })
    : t('notSynced', '尚未同步');

  const blocked = phase === 'permission' || phase === 'safeguard';
  element('sync').hidden = !ws || (phase === 'preview' && !view.status.lastSync) || blocked;
  element('enable').hidden = !ws || view.config.enabled || blocked;
  element('enable').textContent = view.status.lastSync ? t('btnResume', '恢复自动同步') : t('btnEnable', '开始自动同步');
  element('pause').hidden = !view.config.enabled || phase === 'safeguard';
  element('open-grant').hidden = phase !== 'permission';
  element('open-safeguard').hidden = phase !== 'safeguard';
}

async function runAction(action) {
  if (busy) return;
  busy = true;
  element('notice').hidden = true;
  document.querySelectorAll('button').forEach(button => { button.disabled = true; });
  try { await action(); }
  catch (error) {
    element('notice').textContent = error.message || String(error);
    element('notice').hidden = false;
  } finally {
    busy = false;
    document.querySelectorAll('button').forEach(button => { button.disabled = false; });
  }
}

element('sync').onclick = () => runAction(async () => render(await command('sync')));
element('enable').onclick = () => runAction(async () => render(await command('enable')));
element('pause').onclick = () => runAction(async () => render(await command('pause')));
for (const id of ['open-grant', 'open-safeguard', 'open-options']) {
  element(id).onclick = () => { void chrome.runtime.openOptionsPage(); window.close(); };
}

void runAction(async () => render(await command('status')));
