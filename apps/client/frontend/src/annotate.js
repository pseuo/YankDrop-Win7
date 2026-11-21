/**
 * 截图标注器（五期）：框选 / 整屏截图之后的画布编辑层。
 *
 * 工具：画笔 / 箭头 / 矩形 / 文字 / 马赛克 + 颜色 + 粗细 + 撤销。
 * 结构：base 画布（当前画面）+ stroke 画布（正在画的这一笔）；
 * 一笔完成时烙回 base，撤销栈存 base 的 dataURL 快照（截图 ≤20MB，
 * 内存几份快照无压力）。
 *
 * 输出：Promise<dataURL>——「完成」resolve 标注后的 PNG dataURL，
 * 「直接发送」resolve null（沿用原图），「取消」也 resolve null。
 * main.js 负责 dataURL → SaveShotEdit → 发送的落盘链路。
 */

 

const ANNOTATE_COLORS = ['#ff4d4f', '#ff7a45', '#ffd666', '#52c41a', '#4fd1e5', '#ffffff'];
const ANNOTATE_WIDTHS = [2, 4, 8];

/**
 * 打开标注层。imgSrc 是截图的 dataURL（与 chatReadShot 的产出同形）。
 */
export function openShotAnnotator(imgSrc) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'annotate-overlay';
    const tr = (k, fb) => (window.__t ? window.__t(k) : fb);
    overlay.innerHTML = `
      <div class="annotate-toolbar glass">
        ${[
          { tool: 'pen',    ico: '✏️', key: 'annotate.pen',    fb: 'Pen' },
          { tool: 'arrow',  ico: '➤',  key: 'annotate.arrow',  fb: 'Arrow' },
          { tool: 'rect',   ico: '▭',  key: 'annotate.rect',   fb: 'Rect' },
          { tool: 'text',   ico: '🅣',  key: 'annotate.text',   fb: 'Text' },
          { tool: 'mosaic', ico: '🌫', key: 'annotate.mosaic', fb: 'Mosaic' },
        ].map((t, i) => `<button class="annotate-tool${i === 0 ? ' active' : ''}" data-tool="${t.tool}" title="${tr(t.key, t.fb)}">${t.ico}</button>`).join('')}
        <span class="annotate-sep"></span>
        ${ANNOTATE_COLORS.map((c, i) => `<button class="annotate-color${i === 0 ? ' active' : ''}" data-color="${c}" style="background:${c}"></button>`).join('')}
        <span class="annotate-sep"></span>
        ${ANNOTATE_WIDTHS.map((w, i) => `<button class="annotate-width${i === 1 ? ' active' : ''}" data-width="${w}"><span style="width:${w * 2 + 2}px;height:${w * 2 + 2}px"></span></button>`).join('')}
        <span class="annotate-sep"></span>
        <button class="annotate-tool" data-act="undo" title="${tr('annotate.undo', 'Undo')}">↶</button>
      </div>
      <div class="annotate-canvas-wrap">
        <canvas class="annotate-base"></canvas>
        <canvas class="annotate-stroke"></canvas>
        <input class="annotate-text-input" maxlength="500" style="display:none">
      </div>
      <div class="annotate-actions">
        <button class="hint-pill" data-act="cancel">${tr('annotate.cancel', 'Cancel')}</button>
        <button class="hint-pill" data-act="asis">${tr('annotate.asis', 'Send as is')}</button>
        <button class="hint-pill primary" data-act="done">${tr('annotate.done', 'Done')}</button>
      </div>`;

    document.body.appendChild(overlay);
    const base = overlay.querySelector('.annotate-base');
    const stroke = overlay.querySelector('.annotate-stroke');
    const textInput = overlay.querySelector('.annotate-text-input');
    const bctx = base.getContext('2d');
    const sctx = stroke.getContext('2d');

    const img = new Image();
    img.onload = () => {
      // 画布保持原始分辨率（标注精度 = 图片像素）；显示层用 CSS 缩放适配窗口。
      base.width = img.naturalWidth;
      base.height = img.naturalHeight;
      stroke.width = base.width;
      stroke.height = base.height;
      bctx.drawImage(img, 0, 0);
      fit();
    };
    img.src = imgSrc;

    const state = { tool: 'pen', color: ANNOTATE_COLORS[0], width: ANNOTATE_WIDTHS[1], drawing: false, sx: 0, sy: 0 };
    const undoStack = [];

    const fit = () => {
      const wrap = overlay.querySelector('.annotate-canvas-wrap');
      const scale = Math.min(
        (window.innerWidth - 48) / base.width,
        (window.innerHeight - 170) / base.height,
        1,
      );
      wrap.style.width = `${Math.round(base.width * scale)}px`;
      wrap.style.height = `${Math.round(base.height * scale)}px`;
    };
    window.addEventListener('resize', fit);

    const toImg = (ev) => {
      const r = base.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(base.width, Math.round((ev.clientX - r.left) * (base.width / r.width)))),
        y: Math.max(0, Math.min(base.height, Math.round((ev.clientY - r.top) * (base.height / r.height)))),
      };
    };

    const snapshot = () => { undoStack.push(base.toDataURL('image/png')); if (undoStack.length > 20) undoStack.shift(); };
    const undo = () => {
      const last = undoStack.pop();
      if (!last) return;
      const im = new Image();
      im.onload = () => { bctx.clearRect(0, 0, base.width, base.height); bctx.drawImage(im, 0, 0); };
      im.src = last;
    };

    const setStrokeStyle = () => {
      sctx.lineWidth = state.width;
      sctx.lineCap = 'round';
      sctx.lineJoin = 'round';
      sctx.strokeStyle = state.color;
      sctx.fillStyle = state.color;
    };

    /** 马赛克：把 base 上以 (x,y) 为中心 r 半径的圆块像素化后烙回去。 */
    const mosaicAt = (x, y) => {
      const r = Math.max(12, state.width * 4);
      const bx = Math.max(0, x - r);
      const by = Math.max(0, y - r);
      const bw = Math.min(base.width - bx, r * 2);
      const bh = Math.min(base.height - by, r * 2);
      if (bw <= 0 || bh <= 0) return;
      const tmp = document.createElement('canvas');
      // 缩到极小再放大 = 像素化。块尺寸固定 8px 视觉颗粒。
      const px = Math.max(1, Math.round(bw / 8));
      const py = Math.max(1, Math.round(bh / 8));
      tmp.width = px;
      tmp.height = py;
      const tc = tmp.getContext('2d');
      tc.drawImage(base, bx, by, bw, bh, 0, 0, px, py);
      bctx.imageSmoothingEnabled = false;
      bctx.drawImage(tmp, 0, 0, px, py, bx, by, bw, bh);
      bctx.imageSmoothingEnabled = true;
    };

    const onDown = (ev) => {
      const p = toImg(ev);
      state.drawing = true;
      state.sx = p.x;
      state.sy = p.y;
      if (state.tool === 'text') {
        state.drawing = false;
        textInput.style.display = '';
        textInput.style.left = `${ev.clientX}px`;
        textInput.style.top = `${ev.clientY - 14}px`;
        setTimeout(() => textInput.focus(), 0);
        return;
      }
      if (state.tool === 'mosaic') { snapshot(); mosaicAt(p.x, p.y); return; }
      snapshot();
      if (state.tool === 'pen') setStrokeStyle();
    };

    const onMove = (ev) => {
      if (!state.drawing) return;
      const p = toImg(ev);
      if (state.tool === 'pen') {
        sctx.beginPath();
        sctx.moveTo(state.sx, state.sy);
        sctx.lineTo(p.x, p.y);
        setStrokeStyle();
        sctx.stroke();
        bctx.beginPath();
        bctx.moveTo(state.sx, state.sy);
        bctx.lineTo(p.x, p.y);
        bctx.stroke();
        state.sx = p.x;
        state.sy = p.y;
      } else if (state.tool === 'mosaic') {
        mosaicAt(p.x, p.y);
      } else {
        // 箭头 / 矩形：实时预览在 stroke 层。
        sctx.clearRect(0, 0, stroke.width, stroke.height);
        setStrokeStyle();
        sctx.beginPath();
        if (state.tool === 'rect') {
          sctx.rect(state.sx, state.sy, p.x - state.sx, p.y - state.sy);
          sctx.stroke();
        } else {
          sctx.moveTo(state.sx, state.sy);
          sctx.lineTo(p.x, p.y);
          sctx.stroke();
          drawArrowHead(sctx, state.sx, state.sy, p.x, p.y);
        }
      }
    };

    const drawArrowHead = (ctx, x0, y0, x1, y1) => {
      const ang = Math.atan2(y1 - y0, x1 - x0);
      const len = Math.max(10, state.width * 5);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x1 - len * Math.cos(ang - Math.PI / 6), y1 - len * Math.sin(ang - Math.PI / 6));
      ctx.lineTo(x1 - len * Math.cos(ang + Math.PI / 6), y1 - len * Math.sin(ang + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    };

    const onUp = (ev) => {
      if (!state.drawing) return;
      state.drawing = false;
      const p = toImg(ev);
      if (state.tool === 'arrow' || state.tool === 'rect') {
        setStrokeStyle();
        bctx.beginPath();
        if (state.tool === 'rect') {
          bctx.rect(state.sx, state.sy, p.x - state.sx, p.y - state.sy);
          bctx.stroke();
        } else {
          bctx.moveTo(state.sx, state.sy);
          bctx.lineTo(p.x, p.y);
          bctx.stroke();
          drawArrowHead(bctx, state.sx, state.sy, p.x, p.y);
        }
        sctx.clearRect(0, 0, stroke.width, stroke.height);
      }
    };

    const commitText = () => {
      const v = textInput.value.trim();
      textInput.style.display = 'none';
      textInput.value = '';
      if (!v) return;
      const r = base.getBoundingClientRect();
      const scale = base.width / r.width;
      const left = parseFloat(textInput.style.left);
      const top = parseFloat(textInput.style.top);
      const p = toImg({ clientX: left, clientY: top + 14 * scale });
      snapshot();
      setStrokeStyle();
      bctx.font = `bold ${Math.max(16, Math.round(18 * scale))}px system-ui, sans-serif`;
      bctx.fillStyle = state.color;
      bctx.strokeStyle = 'rgba(0,0,0,.55)';
      bctx.lineWidth = Math.max(2, state.width);
      const lines = v.split('\n');
      const lineH = Math.max(20, Math.round(24 * scale));
      lines.forEach((line, i) => {
        bctx.strokeText(line, p.x, p.y + i * lineH);
        bctx.fillText(line, p.x, p.y + i * lineH);
      });
    };

    stroke.addEventListener('pointerdown', onDown);
    stroke.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    textInput.addEventListener('blur', commitText);
    textInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); textInput.blur(); }
      if (e.key === 'Escape') { textInput.value = ''; textInput.blur(); }
    });

    overlay.querySelector('.annotate-toolbar').addEventListener('click', (e) => {
      const tool = e.target.closest('[data-tool]');
      if (tool) {
        overlay.querySelectorAll('[data-tool]').forEach(b => b.classList.toggle('active', b === tool));
        state.tool = tool.dataset.tool;
        return;
      }
      const color = e.target.closest('[data-color]');
      if (color) {
        overlay.querySelectorAll('[data-color]').forEach(b => b.classList.toggle('active', b === color));
        state.color = color.dataset.color;
        return;
      }
      const width = e.target.closest('[data-width]');
      if (width) {
        overlay.querySelectorAll('[data-width]').forEach(b => b.classList.toggle('active', b === width));
        state.width = Number(width.dataset.width) || 4;
        return;
      }
      if (e.target.closest('[data-act="undo"]')) undo();
    });

    const finish = (value) => {
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('resize', fit);
      overlay.remove();
      resolve(value);
    };
    overlay.querySelector('[data-act="cancel"]').addEventListener('click', () => finish(null));
    overlay.querySelector('[data-act="asis"]').addEventListener('click', () => finish(null));
    overlay.querySelector('[data-act="done"]').addEventListener('click', () => finish(base.toDataURL('image/png')));
    overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') finish(null); });
  });
}
