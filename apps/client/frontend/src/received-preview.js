const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const VIDEO_TYPES = new Set(['video/mp4', 'video/webm']);
const AUDIO_TYPES = new Set(['audio/mpeg', 'audio/wav', 'audio/ogg']);
const PREVIEW_TYPES = new Set([...IMAGE_TYPES, ...VIDEO_TYPES, ...AUDIO_TYPES, 'application/pdf']);

export async function openReceivedPreview({ api, path, name = '', language = 'zh', onClose = () => {} }) {
  if (!api || typeof api.readReceivedAttachment !== 'function') {
    throw new TypeError('缺少收件预览 API');
  }
  const attachment = await api.readReceivedAttachment(path);
  if (!attachment || !PREVIEW_TYPES.has(attachment.mime) || typeof attachment.b64 !== 'string') {
    throw new Error('文件无法预览');
  }

  const binary = atob(attachment.b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const url = URL.createObjectURL(new Blob([bytes], { type: attachment.mime }));
  const overlay = document.createElement('div');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  const label = language === 'en' ? 'Received file preview' : '收件文件预览';
  const closeLabel = language === 'en' ? 'Close preview' : '关闭预览';
  overlay.setAttribute('aria-label', name || label);
  Object.assign(overlay.style, {
    position: 'fixed', inset: '0', zIndex: '10000', display: 'flex', flexDirection: 'column',
    background: 'var(--canvas, #f5f7fa)', color: 'var(--text-1, #18202a)', font: '14px system-ui, sans-serif',
  });

  const header = document.createElement('header');
  Object.assign(header.style, { display: 'flex', alignItems: 'center', gap: '12px', padding: '12px 16px' });
  const title = document.createElement('div');
  title.textContent = name || label;
  Object.assign(title.style, { flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' });
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = closeLabel;
  close.setAttribute('aria-label', closeLabel);
  Object.assign(close.style, { padding: '7px 12px', color: 'inherit', background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: '4px', cursor: 'pointer' });
  header.append(title, close);

  const stage = document.createElement('main');
  Object.assign(stage.style, { flex: '1', minHeight: '0', display: 'grid', placeItems: 'center', overflow: 'auto', padding: '12px' });
  let content;
  if (attachment.mime === 'application/pdf') {
    content = document.createElement('iframe');
    content.title = name || (language === 'en' ? 'PDF preview' : 'PDF 预览');
    content.src = url;
    content.setAttribute('sandbox', '');
    Object.assign(content.style, { width: 'min(100%, 1100px)', height: '100%', minHeight: '300px', border: '0', background: '#fff' });
  } else if (VIDEO_TYPES.has(attachment.mime) || AUDIO_TYPES.has(attachment.mime)) {
    content = document.createElement(VIDEO_TYPES.has(attachment.mime) ? 'video' : 'audio');
    content.controls = true;
    content.preload = 'metadata';
    content.src = url;
    if (VIDEO_TYPES.has(attachment.mime)) {
      content.playsInline = true;
      Object.assign(content.style, { display: 'block', maxWidth: '100%', maxHeight: '100%' });
    } else {
      content.setAttribute('aria-label', name || (language === 'en' ? 'Audio preview' : '音频预览'));
      content.style.width = 'min(100%, 720px)';
    }
  } else if (IMAGE_TYPES.has(attachment.mime)) {
    content = document.createElement('img');
    content.alt = name || '';
    content.src = url;
    Object.assign(content.style, { display: 'block', maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' });
  } else {
    throw new Error('文件无法预览');
  }
  stage.append(content);
  overlay.append(header, stage);

  const previousFocus = document.activeElement;
  let closed = false;
  const closePreview = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKeyDown, true);
    overlay.remove();
    URL.revokeObjectURL(url);
    previousFocus?.focus?.();
    onClose();
  };
  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      closePreview();
    } else if (event.key === 'Tab') {
      event.preventDefault();
      close.focus();
    }
  };
  close.addEventListener('click', closePreview, { once: true });
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) closePreview();
  });
  document.addEventListener('keydown', onKeyDown, true);
  document.body.append(overlay);
  close.focus();
  return closePreview;
}
