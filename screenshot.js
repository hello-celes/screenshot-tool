
(function () {
  'use strict';

  const Z_BASE = 2147482000;
  let zTop = Z_BASE;
  const shotData = new WeakMap(); // 存储 { pinned, x, y, canvas, ctx, isEditing, tool, color, history }

  let busy = false;
  let overlay = null;
  let maskCtx = null;
  let snapCanvas = null;
  let scalePx = 1;
  let viewW = 0;
  let viewH = 0;
  let mode = 'rect';
  let drag = null;
  let prevOverflow = '';
  let loadingEl = null;

  let autoDetectBoxes = [];
  let isAutoMode = false;
  let btnCancelAi = null;

  // ================= 当前编辑状态 =================
  let currentEditingEl = null; // 当前正在编辑的截图元素

  /* =========================================================
   *  1. 创建截图/贴图元素 (包含画布)
   * ========================================================= */
  function createShot(dataURL, x, y, w, h, isPaste = false) {
    const el = document.createElement('div');
    el.className = 'shot-item';
    el.style.position = 'fixed';
    el.style.width  = Math.round(w) + 'px';
    el.style.height = Math.round(h) + 'px';
    
    if (isPaste) {
      x = Math.max(20, Math.min(x, window.innerWidth - w - 20));
      y = Math.max(80, Math.min(y, window.innerHeight - h - 20));
    }

    el.style.left   = Math.round(x) + 'px';
    el.style.top    = Math.round(y) + 'px';
    el.style.zIndex = String(++zTop);

    // 1. 底层图片
    const img = new Image();
    img.className  = 'shot-img';
    img.draggable  = false;
    img.src        = dataURL;
    el.appendChild(img);

    // 2. 顶层标注画布
    const canvas = document.createElement('canvas');
    canvas.className = 'draw-canvas';
    // 处理高分屏
    const dpr = window.devicePixelRatio || 1;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    el.appendChild(canvas);

    // 3. 画布工具栏
    const drawToolbar = document.createElement('div');
    drawToolbar.className = 'draw-toolbar hidden';
    drawToolbar.innerHTML = `
      <button type="button" data-tool="pen" class="active">✏️ 画笔</button>
      <button type="button" data-tool="text">T 文字</button>
      <button type="button" data-tool="eraser">🧽 橡皮</button>
      <input type="color" value="#ff3b30" title="颜色">
      <button type="button" data-action="undo">↩️ 撤销</button>
      <button type="button" data-action="done" style="background:#34d399;color:#000;font-weight:bold;">✅ 完成</button>
    `;
    el.appendChild(drawToolbar);

    // 4. 普通悬浮操作条
    const bar = document.createElement('div');
    bar.className = 'shot-bar';
    const editBtn = document.createElement('button');
    editBtn.type = 'button'; editBtn.className = 'shot-btn';
    editBtn.innerHTML = '✏️ 标注';
    const pinBtn = document.createElement('button');
    pinBtn.type = 'button'; pinBtn.className = 'shot-btn pin';
    pinBtn.innerHTML = '📌 固定';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button'; closeBtn.className = 'shot-btn close';
    closeBtn.innerHTML = '✕';

    bar.appendChild(editBtn); bar.appendChild(pinBtn); bar.appendChild(closeBtn); el.appendChild(bar);

    // 状态数据
    const state = {
      pinned: false, x: Math.round(x), y: Math.round(y),
      canvas, ctx, isEditing: false, tool: 'pen', color: '#ff3b30',
      history: [] // 保存画布快照用于撤销
    };
    shotData.set(el, state);

    /* ---------------- 拖拽逻辑 ---------------- */
    el.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || e.target.closest('.shot-bar') || e.target.closest('.draw-toolbar')) return;
      if (state.isEditing) return; // 编辑模式下禁止拖拽

      e.preventDefault(); e.stopPropagation();
      const startX = e.clientX, startY = e.clientY, originX = state.x, originY = state.y;

      el.setPointerCapture(e.pointerId); el.classList.add('dragging');
      el.style.zIndex = String(++zTop);

      const onMove = function (ev) {
        state.x = originX + (ev.clientX - startX); state.y = originY + (ev.clientY - startY);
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

    /* ---------------- 标注工具栏逻辑 ---------------- */
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      enterEditMode(el);
    });

    // 切换工具
    drawToolbar.querySelectorAll('button[data-tool]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.tool = btn.dataset.tool;
        drawToolbar.querySelectorAll('button[data-tool]').forEach(b => b.classList.toggle('active', b === btn));
      });
    });

    // 颜色选择
    const colorPicker = drawToolbar.querySelector('input[type="color"]');
    colorPicker.addEventListener('input', (e) => {
      state.color = e.target.value;
    });

    // 撤销
    drawToolbar.querySelector('button[data-action="undo"]').addEventListener('click', (e) => {
      e.stopPropagation();
      undoCanvas(el);
    });

    // 完成编辑
    drawToolbar.querySelector('button[data-action="done"]').addEventListener('click', (e) => {
      e.stopPropagation();
      exitEditMode(el);
    });

    /* ---------------- Canvas 绘制逻辑 ---------------- */
    let isDrawing = false;
    let lastX = 0, lastY = 0;

    canvas.addEventListener('pointerdown', (e) => {
      if (!state.isEditing) return;
      e.stopPropagation();
      
      const rect = canvas.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;

      if (state.tool === 'text') {
        showTextInput(el, cx, cy);
        return;
      }

      saveHistory(el); // 每画一笔保存一次状态
      isDrawing = true;
      lastX = cx; lastY = cy;
      canvas.setPointerCapture(e.pointerId);

      // 画笔或橡皮擦的初始化
      if (state.tool === 'eraser') {
        ctx.globalCompositeOperation = 'destination-out';
        ctx.lineWidth = 20;
      } else {
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = state.color;
        ctx.lineWidth = 3;
      }
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!isDrawing || !state.isEditing) return;
      e.stopPropagation();
      
      const rect = canvas.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;

      ctx.beginPath();
      ctx.moveTo(lastX, lastY);
      ctx.lineTo(cx, cy);
      ctx.stroke();
      
      lastX = cx; lastY = cy;
    });

    canvas.addEventListener('pointerup', (e) => {
      if (!isDrawing) return;
      isDrawing = false;
      ctx.closePath();
      canvas.releasePointerCapture(e.pointerId);
    });

    /* ---------------- 固定 & 关闭 ---------------- */
    pinBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      const rect = el.getBoundingClientRect();
      if (!state.pinned) {
        state.x = rect.left + window.scrollX; state.y = rect.top + window.scrollY; state.pinned = true;
        el.classList.add('pinned'); pinBtn.innerHTML = '📌 已固定';
      } else {
        state.x = rect.left; state.y = rect.top; state.pinned = false;
        el.classList.remove('pinned'); pinBtn.innerHTML = '📌 固定';
      }
      applyPosition(el);
    });

    closeBtn.addEventListener('click', function (e) { e.stopPropagation(); el.remove(); });

    document.body.appendChild(el);
    return el;
  }

  // 进入编辑模式
  function enterEditMode(el) {
    const state = shotData.get(el);
    if (!state || state.isEditing) return;
    
    // 如果别的图在编辑，先退出
    if (currentEditingEl && currentEditingEl !== el) {
      exitEditMode(currentEditingEl);
    }

    state.isEditing = true;
    currentEditingEl = el;
    el.classList.add('editing');
    el.querySelector('.draw-toolbar').classList.remove('hidden');
    
    // 初始化历史记录（空白画布）
    state.history = [state.ctx.getImageData(0, 0, state.canvas.width, state.canvas.height)];
  }

  // 退出编辑模式
  function exitEditMode(el) {
    const state = shotData.get(el);
    if (!state) return;
    state.isEditing = false;
    currentEditingEl = null;
    el.classList.remove('editing');
    el.querySelector('.draw-toolbar').classList.add('hidden');
  }

  // 保存画布快照（用于撤销）
  function saveHistory(el) {
    const state = shotData.get(el);
    // 限制历史记录数量防止内存溢出
    if (state.history.length > 20) state.history.shift();
    state.history.push(state.ctx.getImageData(0, 0, state.canvas.width, state.canvas.height));
  }

  // 撤销
  function undoCanvas(el) {
    const state = shotData.get(el);
    if (state.history.length > 1) {
      state.history.pop(); // 移除当前状态
      const prevData = state.history[state.history.length - 1];
      state.ctx.putImageData(prevData, 0, 0);
    } else if (state.history.length === 1) {
      // 回到初始空白状态
      state.ctx.clearRect(0, 0, state.canvas.width, state.canvas.height);
    }
  }

  // 显示文字输入框
  function showTextInput(el, cx, cy) {
    const state = shotData.get(el);
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'text-input';
    input.style.left = cx + 'px';
    input.style.top = cy + 'px';
    input.style.color = state.color;
    el.appendChild(input);
    input.focus();

    const commitText = () => {
      if (input.value.trim() !== '') {
        saveHistory(el);
        state.ctx.globalCompositeOperation = 'source-over';
        state.ctx.fillStyle = state.color;
        state.ctx.font = 'bold 18px system-ui, sans-serif';
        state.ctx.fillText(input.value, cx, cy + 16); // 调整基线
      }
      input.remove();
    };

    input.addEventListener('blur', commitText);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { input.blur(); }
      if (e.key === 'Escape') { input.value = ''; input.blur(); }
    });
  }

  function applyPosition(el) {
    const state = shotData.get(el); if (!state) return;
    if (state.pinned) {
      el.style.left = (state.x - window.scrollX) + 'px'; el.style.top = (state.y - window.scrollY) + 'px';
    } else {
      el.style.left = state.x + 'px'; el.style.top = state.y + 'px';
    }
  }

  function syncPinned() {
    document.querySelectorAll('.shot-item').forEach(el => {
      const state = shotData.get(el); if (state && state.pinned) applyPosition(el);
    });
  }
  window.addEventListener('scroll', syncPinned, { passive: true });
  window.addEventListener('resize', syncPinned);

  /* =========================================================
   *  2. 监听粘贴
   * ========================================================= */
  window.addEventListener('paste', function (e) {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    const items = (e.clipboardData || e.originalEvent.clipboardData).items;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.indexOf('image') !== -1) {
        const blob = items[i].getAsFile();
        const reader = new FileReader();
        reader.onload = function (event) {
          const dataURL = event.target.result;
          const tempImg = new Image();
          tempImg.onload = function() {
            const w = tempImg.naturalWidth, h = tempImg.naturalHeight;
            const x = (window.innerWidth - w) / 2, y = (window.innerHeight - h) / 2;
            createShot(dataURL, x, y, w, h, true);
          };
          tempImg.src = dataURL;
        };
        reader.readAsDataURL(blob);
        e.preventDefault(); break;
      }
    }
  });

  /* =========================================================
   *  3. 截图流程 (保持不变)
   * ========================================================= */
  async function captureViewport() {
    // ... (与之前完全一样) ...
    const htmlEl = document.documentElement;
    const bg = getComputedStyle(document.body).backgroundColor;
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const docW = Math.max(htmlEl.scrollWidth, window.innerWidth);
    const docH = Math.max(htmlEl.scrollHeight, window.innerHeight);
    const full = await html2canvas(htmlEl, {
      scale, useCORS: true, logging: false,
      backgroundColor: (bg && bg !== 'rgba(0, 0, 0, 0)') ? bg : '#ffffff',
      windowWidth: docW, windowHeight: docH
    });
    const f = full.width / docW;
    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(window.innerWidth * f));
    out.height = Math.max(1, Math.round(window.innerHeight * f));
    out.getContext('2d').drawImage(full, Math.round(window.scrollX * f), Math.round(window.scrollY * f),
      out.width, out.height, 0, 0, out.width, out.height);
    return out;
  }

  async function startCapture() {
    if (busy) return;
    busy = true;
    prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    showLoading(true);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    viewW = window.innerWidth; viewH = window.innerHeight;

    let snap;
    try {
      snap = await captureViewport();
    } catch (err) {
      showLoading(false); document.documentElement.style.overflow = prevOverflow;
      busy = false; alert('截图失败：' + err.message); return;
    }
    showLoading(false);
    snapCanvas = snap; scalePx = snap.width / viewW;
    openOverlay(snap);
  }

  function openOverlay(snap) {
    overlay = document.createElement('div');
    overlay.className = 'shot-overlay';
    overlay.style.width = viewW + 'px'; overlay.style.height = viewH + 'px';

    snap.style.width = viewW + 'px'; snap.style.height = viewH + 'px';
    snap.className = 'shot-snapshot'; overlay.appendChild(snap);

    const mask = document.createElement('canvas');
    mask.className = 'shot-mask';
    mask.width = Math.round(viewW * scalePx); mask.height = Math.round(viewH * scalePx);
    mask.style.width = viewW + 'px'; mask.style.height = viewH + 'px';
    overlay.appendChild(mask);

    maskCtx = mask.getContext('2d');
    maskCtx.setTransform(scalePx, 0, 0, scalePx, 0, 0);

    const tools = document.createElement('div');
    tools.className = 'shot-tools';
    tools.innerHTML = `
      <button type="button" id="btn-cancel-ai" class="hidden">✨ 取消自动识别</button>
      <button type="button" data-mode="rect" class="active">▭ 矩形</button>
      <button type="button" data-mode="circle">◯ 圆形</button>
      <button type="button" data-mode="free">✎ 自由</button>
      <span class="shot-tip">拖拽选择 · Esc 取消</span>
    `;
    overlay.appendChild(tools);

    btnCancelAi = tools.querySelector('#btn-cancel-ai');
    btnCancelAi.addEventListener('click', function(e) {
      e.stopPropagation();
      isAutoMode = false; autoDetectBoxes = []; btnCancelAi.classList.add('hidden');
      drawOverlay();
    });

    tools.querySelectorAll('button[data-mode]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        mode = btn.dataset.mode; drag = null;
        tools.querySelectorAll('button[data-mode]').forEach(b => b.classList.toggle('active', b === btn));
        drawOverlay();
      });
    });

    const sizeEl = document.createElement('div');
    sizeEl.className = 'shot-size'; overlay.appendChild(sizeEl);
    document.body.appendChild(overlay);

    detectPastedImages();

    overlay.addEventListener('pointerdown', onMaskDown);
    overlay.addEventListener('pointermove', onMaskMove);
    overlay.addEventListener('pointerup', onMaskUp);
    overlay.addEventListener('pointercancel', onMaskCancel);
    overlay.addEventListener('wheel', e => e.preventDefault(), { passive: false });

    drawOverlay();
  }

  function detectPastedImages() {
    const existingItems = document.querySelectorAll('.shot-item');
    if (existingItems.length === 0) return;
    autoDetectBoxes = [];
    existingItems.forEach((item) => {
      const rect = item.getBoundingClientRect();
      autoDetectBoxes.push({ x: rect.left, y: rect.top, w: rect.width, h: rect.height });
    });
    if (autoDetectBoxes.length > 0) {
      isAutoMode = true;
      btnCancelAi.classList.remove('hidden');
    }
  }

  function drawOverlay() {
    if (!maskCtx || !overlay) return;
    maskCtx.clearRect(0, 0, viewW, viewH);
    maskCtx.fillStyle = 'rgba(10, 12, 18, 0.46)';
    maskCtx.fillRect(0, 0, viewW, viewH);

    const sizeEl = overlay.querySelector('.shot-size');

    if (isAutoMode && !drag) {
      autoDetectBoxes.forEach(box => {
        maskCtx.save();
        maskCtx.globalCompositeOperation = 'destination-out';
        maskCtx.fillStyle = '#000';
        maskCtx.beginPath();
        if (maskCtx.roundRect) maskCtx.roundRect(box.x, box.y, box.w, box.h, 8);
        else maskCtx.rect(box.x, box.y, box.w, box.h);
        maskCtx.fill(); maskCtx.restore();

        maskCtx.save();
        maskCtx.strokeStyle = '#22d3ee'; maskCtx.lineWidth = 2; maskCtx.setLineDash([6, 4]);
        maskCtx.beginPath();
        if (maskCtx.roundRect) maskCtx.roundRect(box.x, box.y, box.w, box.h, 8);
        else maskCtx.rect(box.x, box.y, box.w, box.h);
        maskCtx.stroke(); maskCtx.restore();

        maskCtx.save();
        const text = '✨ 识别图片';
        maskCtx.font = 'bold 12px system-ui, sans-serif';
        const tw = maskCtx.measureText(text).width;
        maskCtx.fillStyle = '#22d3ee';
        maskCtx.beginPath();
        if (maskCtx.roundRect) maskCtx.roundRect(box.x, box.y - 24, tw + 16, 20, 4);
        else maskCtx.rect(box.x, box.y - 24, tw + 16, 20);
        maskCtx.fill();
        maskCtx.fillStyle = '#062a33';
        maskCtx.fillText(text, box.x + 8, box.y - 10);
        maskCtx.restore();
      });
      if (sizeEl) sizeEl.style.display = 'none';
      return;
    }

    if (!drag) { if (sizeEl) sizeEl.style.display = 'none'; return; }

    maskCtx.save();
    maskCtx.globalCompositeOperation = 'destination-out';
    maskCtx.fillStyle = '#000';
    maskCtx.beginPath(); traceShape(maskCtx); maskCtx.fill();
    maskCtx.restore();

    maskCtx.save();
    maskCtx.beginPath(); traceShape(maskCtx);
    maskCtx.strokeStyle = '#22d3ee'; maskCtx.lineWidth = 1.5; maskCtx.stroke();
    maskCtx.restore();

    const region = currentRegion();
    if (sizeEl && region) {
      sizeEl.style.display = 'block';
      sizeEl.textContent = Math.round(region.w) + ' × ' + Math.round(region.h);
      sizeEl.style.left = (region.x + region.w / 2) + 'px';
      sizeEl.style.top = Math.max(10, region.y - 30) + 'px';
    }
  }

  const clampX = v => Math.max(0, Math.min(viewW, v));
  const clampY = v => Math.max(0, Math.min(viewH, v));

  function onMaskDown(e) {
    if (e.button !== 0 || e.target.closest('.shot-tools')) return;
    e.preventDefault();
    
    if (isAutoMode) {
      isAutoMode = false; autoDetectBoxes = [];
      if (btnCancelAi) btnCancelAi.classList.add('hidden');
    }

    overlay.setPointerCapture(e.pointerId);
    const x = clampX(e.clientX), y = clampY(e.clientY);
    drag = { startX: x, startY: y, curX: x, curY: y, points: [{ x: x, y: y }] };
    drawOverlay();
  }

  function onMaskMove(e) {
    if (!drag) return;
    drag.curX = clampX(e.clientX); drag.curY = clampY(e.clientY);
    if (mode === 'free') {
      const last = drag.points[drag.points.length - 1];
      if (Math.pow(drag.curX - last.x, 2) + Math.pow(drag.curY - last.y, 2) > 4) {
        drag.points.push({ x: drag.curX, y: drag.curY });
      }
    }
    drawOverlay();
  }

  function onMaskUp() {
    if (!drag) return;
    const region = currentRegion(); drag = null; drawOverlay();
    if (!region || region.w < 5 || region.h < 5) return;
    const dataURL = cropRegion(region);
    closeOverlay();
    createShot(dataURL, region.x, region.y, region.w, region.h, false);
  }

  function onMaskCancel() { drag = null; drawOverlay(); }

  function currentRegion() {
    if (!drag) return null;
    if (mode === 'free') {
      const pts = drag.points; if (pts.length < 2) return null;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      pts.forEach(p => {
        minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
      });
      return { shape: 'free', x: minX, y: minY, w: maxX - minX, h: maxY - minY, points: pts.slice() };
    }
    return {
      shape: mode,
      x: Math.min(drag.startX, drag.curX), y: Math.min(drag.startY, drag.curY),
      w: Math.abs(drag.curX - drag.startX), h: Math.abs(drag.curY - drag.startY)
    };
  }

  function traceShape(ctx) {
    const d = drag; if (!d) return;
    if (mode === 'free') {
      const pts = d.points; if (!pts.length) return;
      ctx.moveTo(pts[0].x, pts[0].y);
      pts.forEach(p => ctx.lineTo(p.x, p.y));
      ctx.closePath();
    } else if (mode === 'circle') {
      ctx.ellipse((d.startX + d.curX) / 2, (d.startY + d.curY) / 2,
        Math.max(Math.abs(d.curX - d.startX) / 2, 0.5), Math.max(Math.abs(d.curY - d.startY) / 2, 0.5),
        0, 0, Math.PI * 2);
    } else {
      ctx.rect(Math.min(d.startX, d.curX), Math.min(d.startY, d.curY),
        Math.abs(d.curX - d.startX), Math.abs(d.curY - d.startY));
    }
  }

  function cropRegion(region) {
    const s = scalePx, out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(region.w * s));
    out.height = Math.max(1, Math.round(region.h * s));
    const g = out.getContext('2d');

    if (region.shape === 'circle') {
      g.beginPath(); g.ellipse(out.width / 2, out.height / 2, out.width / 2, out.height / 2, 0, 0, Math.PI * 2); g.clip();
    } else if (region.shape === 'free') {
      g.beginPath(); region.points.forEach((p, i) => {
        const px = (p.x - region.x) * s, py = (p.y - region.y) * s;
        if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
      }); g.closePath(); g.clip();
    }
    g.drawImage(snapCanvas, region.x * s, region.y * s, region.w * s, region.h * s, 0, 0, out.width, out.height);
    return out.toDataURL('image/png');
  }

  function closeOverlay() {
    if (!overlay) return;
    overlay.remove(); overlay = null; maskCtx = null; snapCanvas = null;
    drag = null; mode = 'rect'; isAutoMode = false; autoDetectBoxes = [];
    document.documentElement.style.overflow = prevOverflow; busy = false;
  }

  function showLoading(on) {
    if (on) {
      loadingEl = document.createElement('div');
      loadingEl.className = 'shot-loading';
      loadingEl.innerHTML = '<span class="spinner"></span><span>正在准备截图…</span>';
      document.body.appendChild(loadingEl);
    } else if (loadingEl) { loadingEl.remove(); loadingEl = null; }
  }

  window.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'KeyZ') {
      e.preventDefault(); e.stopPropagation(); startCapture(); return;
    }
    if (e.key === 'Escape' && overlay) {
      e.preventDefault(); e.stopPropagation(); closeOverlay();
    }
    if (e.key === 'Escape' && currentEditingEl) {
      // 编辑模式下按 Esc 退出
      exitEditMode(currentEditingEl);
    }
  }, true);

})();
