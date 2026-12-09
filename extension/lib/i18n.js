export function t(key, fallback = '', substitutions) {
  try {
    const message = globalThis.chrome?.i18n?.getMessage?.(key, substitutions);
    return message || fallback;
  } catch {
    return fallback;
  }
}

export function applyI18n(root = document) {
  root.documentElement.lang = uiLanguage();
  for (const node of root.querySelectorAll('[data-i18n]')) {
    const text = t(node.dataset.i18n);
    if (text) node.textContent = text;
  }
  for (const node of root.querySelectorAll('[data-i18n-placeholder]')) {
    const text = t(node.dataset.i18nPlaceholder);
    if (text) node.placeholder = text;
  }
  for (const node of root.querySelectorAll('[data-i18n-label]')) {
    const text = t(node.dataset.i18nLabel);
    if (text) node.setAttribute('aria-label', text);
  }
}

export function uiLanguage() {
  return globalThis.chrome?.i18n?.getUILanguage?.() || 'zh-CN';
}

export function formatGuardBatch(batch) {
  const incoming = batch.direction === 'incoming';
  const percent = Math.round(batch.ratio * 100);
  const values = [batch.removes, batch.baseline, percent].map(String);
  return t(incoming ? 'guardIncoming' : 'guardOutgoing',
    `${incoming ? '拉取删除' : '发布删除'} ${batch.removes} / ${batch.baseline} 项（${percent}%）。`, values);
}

export function syncStatusMessage(status) {
  if (status.phase === 'safeguard' && status.safeguard) {
    const batches = status.safeguard.batches || [status.safeguard];
    return batches.map(formatGuardBatch).join(' ');
  }
  const keys = {
    setup: 'statusSetup',
    permission: 'statusPermission',
    ready: 'statusReady',
    paused: status.lastSync ? 'statusPaused' : 'statusPauseWaiting',
    preview: status.lastSync ? 'statusPreviewUpdated' : 'statusPreviewInitial',
  };
  return keys[status.phase] ? t(keys[status.phase], status.message) : status.message;
}
