
(function () {
  'use strict';

  /* =========================================================
   *  0. 常量与全局状态
   * ========================================================= */
  const Z_BASE = 2147482000;          // 截图元素的基准层级
  let   zTop   = Z_BASE;              // 层级自增计数器

  const shotData = new WeakMap();     // el -> { pinned, x, y }

  let busy       = false;             // 是否正在截图流程中
  let overlay    = null;              // 选择遮罩层 DOM
  let maskCtx    = null;              // 遮罩 canvas 上下文
  let snapCanvas = null;              // 快照 canvas（原始像素）
  let scalePx    = 1;                 // 快照 canvas 像素 / CSS 像素
  let viewW      = 0;                 // 截图时的视口宽（CSS px）
  let viewH      = 0;                 // 截图时的视口高（CSS px）
  let mode       = 'rect';            // rect | circle | free
  let drag       = null;              // 当前拖拽选择状态
  let prevOverflow = '';              // 截图前 html 的 overflow
  let loadingEl  = null;

  /* =========================================================
   *  1. 截图元素：创建 / 拖动 / 固定 / 全局悬浮
   * ========================================================= */
  function createShot(dataURL, x, y, w, h) {
    const el = document.createElement('div');
    el.className = 'shot-item';
    el.style.position = 'fixed';
    el.style.width  = Math.round(w) + 'px';
    el.style.height = Math.round(h) + 'px';
    el.style.left   = Math.round(x) + 'px';
    el.style.top    = Math.round(y) + 'px';
    el.style.zIndex = String(++zTop);

    // --- 图片本体 ---
    const img = new Image();
    img.className  = 'shot-img';
    img.draggable  = false;
    img.src        = dataURL;
    el.appendChild(img);

    // --- 悬浮操作条 ---
    const bar = document.createElement('div');
    bar.className = 'shot-bar';

    // 1. 固定到网页按钮
    const pinBtn = document.createElement('button');
    pinBtn.type      = 'button';
    pinBtn.className = 'shot-btn pin';
    pinBtn.innerHTML = '📌 固定';
    pinBtn.title     = '固定在网页上（随网页滚动）';

    // 2. 新增：全局悬浮按钮
    const pipBtn = document.createElement('button');
    pipBtn.type      = 'button';
    pipBtn.className = 'shot-btn pin';
    pipBtn.innerHTML = '📺 全局悬浮';
    pipBtn.title     = '在桌面最上层显示，可跨软件拖动';

    // 3. 关闭按钮
    const closeBtn = document.createElement('button');
    closeBtn.type      = 'button';
    closeBtn.className = 'shot-btn close';
    closeBtn.innerHTML = '✕';
    closeBtn.title     = '关闭';

    bar.appendChild(pinBtn);
    bar.appendChild(pipBtn);
    bar.appendChild(closeBtn);
    el.appendChild(bar);

    // --- 数据 ---
    shotData.set(el, { pinned: false, x: Math.round(x), y: Math.round(y) });

    /* ---------- 拖动逻辑 ---------- */
    el.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      if (e.target.closest('.shot-bar')) return;   // 点按钮时不拖动
      e.preventDefault();
      e.stopPropagation();

      const d = shotData.get(el);
      const startX = e.clientX;
      const startY = e.clientY;
      const originX = d.x;
      const originY = d.y;

      el.setPointerCapture(e.pointerId);
      el.classList.add('dragging');
      el.style.zIndex = String(++zTop);            // 拖谁谁置顶

      const onMove = function (ev) {
        d.x = originX + (ev.clientX - startX);
        d.y = originY + (ev.clientY - startY);
        applyPosition(el);
      };
      const onUp = function () {
        el.classList.remove('dragging');
        el.removeEventListener('pointermove', onMove);
        el.removeEventListener('pointerup', onUp);
        el.removeEventListener('pointercancel', onUp);
      };

      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
      el.addEventListener('pointercancel', onUp);
    });

    /* ---------- 固定 / 取消固定 ---------- */
    pinBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      const d = shotData.get(el);
      const rect = el.getBoundingClientRect();

      if (!d.pinned) {
        d.x = rect.left + window.scrollX;
        d.y = rect.top  + window.scrollY;
        d.pinned = true;
        el.classList.add('pinned');
        pinBtn.innerHTML = '📌 已固定';
        pinBtn.title     = '点击取消固定';
      } else {
        d.x = rect.left;
        d.y = rect.top;
        d.pinned = false;
        el.classList.remove('pinned');
        pinBtn.innerHTML = '📌 固定';
        pinBtn.title     = '固定在网页上（随网页滚动）';
      }
      applyPosition(el);
    });

    /* ---------- 全局悬浮 (Document PiP) 逻辑 ---------- */
    pipBtn.addEventListener('click', async function (e) {
      e.stopPropagation();
      
      // 检查浏览器是否支持
      if (!('documentPictureInPicture' in window)) {
        alert('您的浏览器不支持画中画悬浮，请使用最新版 Chrome 或 Edge 浏览器。');
        return;
      }

      try {
        // 请求一个画中画窗口 (窗口大小和截图一致)
        const pipWindow = await window.documentPictureInPicture.requestWindow({
          width: Math.round(w),
          height: Math.round(h)
        });

        // 向画中画窗口注入样式（去掉边距，铺满图片）
        const style = pipWindow.document.createElement('style');
        style.textContent = `
          body { margin: 0; padding: 0; overflow: hidden; background: transparent; }
          img { width: 100vw; height: 100vh; object-fit: contain; -webkit-user-drag: none; }
        `;
        pipWindow.document.head.appendChild(style);

        // 把图片放进画中画窗口
        const pipImg = pipWindow.document.createElement('img');
        pipImg.src = dataURL;
        pipWindow.document.body.appendChild(pipImg);

        // 画中画窗口关闭后，原网页里的这张图也删掉
        pipWindow.addEventListener('pagehide', () => {
          el.remove(); 
        });

        // 悬浮成功后，移除原网页里的截图
        el.remove();

      } catch (err) {
        console.error('悬浮失败:', err);
        alert('悬浮失败，请重试。');
      }
    });

    /* ---------- 关闭 ---------- */
    closeBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      el.remove();
    });

    document.body.appendChild(el);
    return el;
  }

  /** 根据状态把元素放到正确的位置 */
  function applyPosition(el) {
    const d = shotData.get(el);
    if (!d) return;
    if (d.pinned) {
      el.style.left = (d.x - window.scrollX) + 'px';
      el.style.top  = (d.y - window.scrollY) + 'px';
    } else {
      el.style.left = d.x + 'px';
      el.style.top  = d.y + 'px';
    }
  }

  /* 滚动 / 缩放时同步已固定的截图 */
  function syncPinned() {
    document.querySelectorAll('.shot-item').forEach(function (el) {
      const d = shotData.get(el);
      if (d && d.pinned) applyPosition(el);
    });
  }
  window.addEventListener('scroll', syncPinned, { passive: true });
  window.addEventListener('resize', syncPinned);

  /* =========================================================
   *  2. 抓取当前视口画面
   * ========================================================= */
  async function captureViewport() {
    const htmlEl = document.documentElement;
    const bg = getComputedStyle(document.body).backgroundColor;
    const scale = Math.min(window.devicePixelRatio || 1, 2);

    const docW = Math.max(htmlEl.scrollWidth,  window.innerWidth);
    const docH = Math.max(htmlEl.scrollHeight, window.innerHeight);

    // 整页渲染
    const full = await html2canvas(htmlEl, {
      scale: scale,
      useCORS: true,
      logging: false,
      backgroundColor: (bg && bg !== 'rgba(0, 0, 0, 0)') ? bg : '#ffffff',
      windowWidth: docW,
      windowHeight: docH
    });

    // 换算：canvas 像素 / CSS 像素
    const f = full.width / docW;

    // 从整页里裁出当前视口
    const out = document.createElement('canvas');
    out.width  = Math.max(1, Math.round(window.innerWidth  * f));
    out.height = Math.max(1, Math.round(window.innerHeight * f));

    out.getContext('2d').drawImage(
      full,
      Math.round(window.scrollX * f),
      Math.round(window.scrollY * f),
      out.width,
      out.height,
      0, 0, out.width, out.height
    );

    return out;
  }

  /* =========================================================
   *  3. 截图主流程
   * ========================================================= */
  async function startCapture() {
    if (busy) return;
    busy = true;

    // 锁定滚动，避免快照与视口错位
    prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';

    showLoading(true);

    // 等两帧，确保布局稳定、加载提示已渲染
    await new Promise(function (r) {
      requestAnimationFrame(function () { requestAnimationFrame(r); });
    });

    viewW = window.innerWidth;
    viewH = window.innerHeight;

    let snap;
    try {
      snap = await captureViewport();
    } catch (err) {
      console.error('[截图失败]', err);
      showLoading(false);
      document.documentElement.style.overflow = prevOverflow;
      busy = false;
      alert('截图失败：' + (err && err.message ? err.message : err));
      return;
    }

    showLoading(false);
    snapCanvas = snap;
    scalePx = snap.width / viewW;

    openOverlay(snap);
  }

  /* =========================================================
   *  4. 选择遮罩层
   * ========================================================= */
  function openOverlay(snap) {
    overlay = document.createElement('div');
    overlay.className = 'shot-overlay';
    overlay.style.width  = viewW + 'px';
    overlay.style.height = viewH + 'px';

    // ---- 4.1 背景快照 ----
    snap.style.width  = viewW + 'px';
    snap.style.height = viewH + 'px';
    snap.className = 'shot-snapshot';
    overlay.appendChild(snap);

    // ---- 4.2 暗色遮罩层（在上面挖洞） ----
    const mask = document.createElement('canvas');
    mask.className = 'shot-mask';
    mask.width  = Math.round(viewW * scalePx);
    mask.height = Math.round(viewH * scalePx);
    mask.style.width  = viewW + 'px';
    mask.style.height = viewH + 'px';
    overlay.appendChild(mask);

    maskCtx = mask.getContext('2d');
    maskCtx.setTransform(scalePx, 0, 0, scalePx, 0, 0);

    // ---- 4.3 顶部工具条 ----
    const tools = document.createElement('div');
    tools.className = 'shot-tools';
    tools.innerHTML =
      '<button type="button" data-mode="rect" class="active">▭ 矩形</button>' +
      '<button type="button" data-mode="circle">◯ 圆形</button>' +
      '<button type="button" data-mode="free">✎ 自由</button>' +
      '<span class="shot-tip">拖拽选择 · Esc 取消</span>';
    overlay.appendChild(tools);

    tools.querySelectorAll('button[data-mode]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        mode = btn.dataset.mode;
        drag = null;
        tools.querySelectorAll('button[data-mode]').forEach(function (b) {
          b.classList.toggle('active', b === btn);
        });
        drawOverlay();
      });
    });

    // ---- 4.4 尺寸标签 ----
    const sizeEl = document.createElement('div');
    sizeEl.className = 'shot-size';
    overlay.appendChild(sizeEl);

    document.body.appendChild(overlay);

    // ---- 4.5 事件绑定 ----
    overlay.addEventListener('pointerdown', onMaskDown);
    overlay.addEventListener('pointermove', onMaskMove);
    overlay.addEventListener('pointerup',   onMaskUp);
    overlay.addEventListener('pointercancel', onMaskCancel);
    overlay.addEventListener('wheel', function (e) { e.preventDefault(); }, { passive: false });

    drawOverlay();
  }

  /* ---------- 选择交互 ---------- */
  function clampX(v) { return Math.max(0, Math.min(viewW, v)); }
  function clampY(v) { return Math.max(0, Math.min(viewH, v)); }

  function onMaskDown(e) {
    if (e.button !== 0) return;
    if (e.target.closest('.shot-tools')) return;
    e.preventDefault();

    overlay.setPointerCapture(e.pointerId);

    const x = clampX(e.clientX);
    const y = clampY(e.clientY);

    drag = {
      startX: x, startY: y,
      curX: x,   curY: y,
      points: [{ x: x, y: y }]
    };
    drawOverlay();
  }

  function onMaskMove(e) {
    if (!drag) return;

    drag.curX = clampX(e.clientX);
    drag.curY = clampY(e.clientY);

    if (mode === 'free') {
      const pts  = drag.points;
      const last = pts[pts.length - 1];
      const dx = drag.curX - last.x;
      const dy = drag.curY - last.y;
      if (dx * dx + dy * dy > 4) pts.push({ x: drag.curX, y: drag.curY });
    }
    drawOverlay();
  }

  function onMaskUp() {
    if (!drag) return;

    const region = currentRegion();
    drag = null;
    drawOverlay();

    if (!region || region.w < 5 || region.h < 5) return;  // 误点，忽略

    // 裁剪
    const dataURL = cropRegion(region);

    closeOverlay();

    // 生成浮动截图（不自动保存）
    createShot(dataURL, region.x, region.y, region.w, region.h);
  }

  function onMaskCancel() {
    drag = null;
    drawOverlay();
  }

  /* ---------- 计算当前选区 ---------- */
  function currentRegion() {
    if (!drag) return null;
    if (mode === 'free') {
      const pts = drag.points;
      if (pts.length < 2) return null;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
      return {
        shape: 'free',
        x: minX, y: minY,
        w: maxX - minX, h: maxY - minY,
        points: pts.slice()
      };
    }

    const x = Math.min(drag.startX, drag.curX);
    const y = Math.min(drag.startY, drag.curY);
    const w = Math.abs(drag.curX - drag.startX);
    const h = Math.abs(drag.curY - drag.startY);

    return { shape: mode, x: x, y: y, w: w, h: h };
  }

  /* ---------- 绘制遮罩 ---------- */
  function traceShape(ctx) {
    const d = drag;
    if (!d) return;

    if (mode === 'free') {
      const pts = d.points;
      if (!pts.length) return;
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.closePath();
    } else if (mode === 'circle') {
      const cx = (d.startX + d.curX) / 2;
      const cy = (d.startY + d.curY) / 2;
      const rx = Math.max(Math.abs(d.curX - d.startX) / 2, 0.5);
      const ry = Math.max(Math.abs(d.curY - d.startY) / 2, 0.5);
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    } else {
      const x = Math.min(d.startX, d.curX);
      const y = Math.min(d.startY, d.curY);
      ctx.rect(x, y, Math.abs(d.curX - d.startX), Math.abs(d.curY - d.startY));
    }
  }

  function drawOverlay() {
    if (!maskCtx || !overlay) return;

    // 整屏压暗
    maskCtx.clearRect(0, 0, viewW, viewH);
    maskCtx.fillStyle = 'rgba(10, 12, 18, 0.46)';
    maskCtx.fillRect(0, 0, viewW, viewH);

    const sizeEl = overlay.querySelector('.shot-size');

    if (!drag) {
      if (sizeEl) sizeEl.style.display = 'none';
      return;
    }

    // 挖洞
    maskCtx.save();
    maskCtx.globalCompositeOperation = 'destination-out';
    maskCtx.fillStyle = '#000';
    maskCtx.beginPath();
    traceShape(maskCtx);
    maskCtx.fill();
    maskCtx.restore();

    // 描边
    maskCtx.save();
    maskCtx.beginPath();
    traceShape(maskCtx);
    maskCtx.strokeStyle = '#22d3ee';
    maskCtx.lineWidth   = 1.5;
    maskCtx.stroke();
    maskCtx.restore();

    // 尺寸标签
    const region = currentRegion();
    if (sizeEl && region) {
      sizeEl.style.display = 'block';
      sizeEl.textContent = Math.round(region.w) + ' × ' + Math.round(region.h);
      sizeEl.style.left = (region.x + region.w / 2) + 'px';
      sizeEl.style.top  = Math.max(10, region.y - 30) + 'px';
    } else if (sizeEl) {
      sizeEl.style.display = 'none';
    }
  }

  /* ---------- 裁剪 ---------- */
  function cropRegion(region) {
    const s = scalePx;

    const out = document.createElement('canvas');
    out.width  = Math.max(1, Math.round(region.w * s));
    out.height = Math.max(1, Math.round(region.h * s));

    const g = out.getContext('2d');

    // 形状裁剪
    if (region.shape === 'circle') {
      g.beginPath();
      g.ellipse(out.width / 2, out.height / 2, out.width / 2, out.height / 2, 0, 0, Math.PI * 2);
      g.clip();
    } else if (region.shape === 'free') {
      g.beginPath();
      region.points.forEach(function (p, i) {
        const px = (p.x - region.x) * s;
        const py = (p.y - region.y) * s;
        if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
      });
      g.closePath();
      g.clip();
    }

    // 从快照中取像素
    g.drawImage(
      snapCanvas,
      region.x * s, region.y * s, region.w * s, region.h * s,
      0, 0, out.width, out.height
    );

    return out.toDataURL('image/png');
  }

  /* ---------- 关闭选择层 ---------- */
  function closeOverlay() {
    if (!overlay) return;

    overlay.remove();
    overlay    = null;
    maskCtx    = null;
    snapCanvas = null;
    drag       = null;
    mode       = 'rect';

    document.documentElement.style.overflow = prevOverflow;
    busy = false;
  }

  /* =========================================================
   *  5. 加载提示
   * ========================================================= */
  function showLoading(on) {
    if (on) {
      loadingEl = document.createElement('div');
      loadingEl.className = 'shot-loading';
      loadingEl.innerHTML = '<span class="spinner"></span><span>正在准备截图…</span>';
      document.body.appendChild(loadingEl);
    } else if (loadingEl) {
      loadingEl.remove();
      loadingEl = null;
    }
  }

  /* =========================================================
   *  6. 快捷键
   * ========================================================= */
  window.addEventListener('keydown', function (e) {
    // Ctrl + Shift + Z
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'KeyZ') {
      e.preventDefault();
      e.stopPropagation();
      startCapture();
      return;
    }
    // Esc 取消
    if (e.key === 'Escape' && overlay) {
      e.preventDefault();
      e.stopPropagation();
      closeOverlay();
    }
  }, true);

  /* 控制台提示 */
  console.log('%c截图工具已就绪：按 Ctrl + Shift + Z 开始截图', 'color:#22d3ee;font-weight:bold;');

})();