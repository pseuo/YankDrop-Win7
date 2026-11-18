// 悬浮滚动条（overlay scrollbar）
//
// WebView2 的经典滚动条又粗又带上下箭头，压在玻璃界面上像根铁条。
// styles.css 已把原生滚动条整体隐藏；这里在「元素正在滚动」时于右缘画一条
// 6px 的细指示条，停止滚动 900ms 后自动淡出——macOS 风格，平时零存在感。
//
// 实现要点：
//  - scroll 事件不冒泡，但 capture 阶段在 document 上能收到所有容器的滚动，
//    所以不用逐个容器注册，任何 overflow:auto/scroll 的元素自动生效。
//  - 指示条挂在 body 下（position:fixed），不随内容滚动，位置实时重算。
//  - 支持按住拖拽直接翻页；拖拽与悬停期间保持可见，松手后再计时淡出。

const HIDE_MS = 900;   // 停止滚动后多久淡出
const MIN_THUMB = 28;  // 指示条最短可视长度（太短点不中）
const WIDTH = 6;       // 与 styles.css 里 .osb 的 width 保持一致
const GAP = 3;         // 距容器右缘的间距

const state = new WeakMap(); // 滚动容器 → {thumb, timer, dragging}
const live = new Set();      // 已创建指示条的容器（用于 resize 重算）

function ensureThumb(el) {
  let s = state.get(el);
  if (s) return s;
  const thumb = document.createElement('div');
  thumb.className = 'osb';
  thumb.setAttribute('aria-hidden', 'true');
  document.body.appendChild(thumb);
  s = { thumb, timer: 0, dragging: false };
  state.set(el, s);
  live.add(el);

  // 按住拖动：把指示条的位移换算回 scrollTop
  thumb.addEventListener('pointerdown', (e) => {
    const rect = el.getBoundingClientRect();
    const sh = el.scrollHeight;
    if (sh <= rect.height) return;
    e.preventDefault();
    thumb.setPointerCapture(e.pointerId);
    s.dragging = true;
    thumb.classList.add('drag');
    clearTimeout(s.timer);
    const grab = e.clientY - thumb.getBoundingClientRect().top;
    const onMove = (ev) => {
      const r = el.getBoundingClientRect();
      const track = r.height - thumb.offsetHeight;
      el.scrollTop = ((ev.clientY - grab - r.top) / track) * (sh - r.height);
    };
    const onUp = () => {
      s.dragging = false;
      thumb.classList.remove('drag');
      armHide(s);
      thumb.removeEventListener('pointermove', onMove);
      thumb.removeEventListener('pointerup', onUp);
      thumb.removeEventListener('pointercancel', onUp);
    };
    thumb.addEventListener('pointermove', onMove);
    thumb.addEventListener('pointerup', onUp);
    thumb.addEventListener('pointercancel', onUp);
  });

  // 悬停在指示条上时保持可见，移开后重新计时淡出
  thumb.addEventListener('pointerenter', () => clearTimeout(s.timer));
  thumb.addEventListener('pointerleave', () => { if (!s.dragging) armHide(s); });

  return s;
}

function armHide(s) {
  clearTimeout(s.timer);
  s.timer = setTimeout(() => s.thumb.classList.remove('show'), HIDE_MS);
}

function paint(el, s) {
  const rect = el.getBoundingClientRect();
  const sh = el.scrollHeight;
  // 不滚动 / 不可见（切走的 view、收起的弹层）时不显示
  if (sh <= rect.height + 1 || rect.width === 0 || rect.height === 0) {
    s.thumb.classList.remove('show');
    return;
  }
  const th = Math.max(MIN_THUMB, Math.round(rect.height * rect.height / sh));
  const y = rect.top + (el.scrollTop / (sh - rect.height)) * (rect.height - th);
  s.thumb.style.left = Math.round(rect.right - WIDTH - GAP) + 'px';
  s.thumb.style.top = Math.round(y) + 'px';
  s.thumb.style.height = th + 'px';
  s.thumb.classList.add('show');
  armHide(s);
}

document.addEventListener('scroll', (e) => {
  const el = e.target;
  // 页面级滚动（document/body）本项目用不到：body 是 overflow:hidden 的固定舞台
  if (!(el instanceof Element) || el === document.documentElement || el === document.body) return;
  paint(el, ensureThumb(el));
}, true);

// 窗口缩放 / 内容高度变化后，正在显示的指示条位置要跟着重算
window.addEventListener('resize', () => {
  for (const el of live) {
    const s = state.get(el);
    if (s && s.thumb.classList.contains('show')) paint(el, s);
  }
});
