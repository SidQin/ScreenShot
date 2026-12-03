// ══════════════════════════════════════════════════════════════
// 分块输出（P0）：把任意高度的长图切成安全尺寸的多张图片，
// 避免撞上 Chrome 单画布上限（单边 ~32767px / 面积 ~2.68 亿像素）。
//
// 设计要点：
// 1. 只保留「当前正在绘制」的条带画布；已经画完的条带立即编码为
//    dataUrl 并释放像素，内存不随输出高度线性增长。
// 2. 保留最后 OUTPUT_TILE_CARRY 行作为 carry 带，供接缝校验 / 缺口
//    背景判定读取已绘制像素（接缝靶带 72 行、缺口邻域 6 行）。
// 3. 宽度方向不分块：区域截图宽度来自视口，实际不会超过单边上限；
//    超过时明确报错，而不是静默降质。
//
// 本模块被 importScripts 加载进 Service Worker 全局作用域；纯计算部分
// （planOutputTiles）无浏览器 API 依赖，可在 Node 中单测。
// ══════════════════════════════════════════════════════════════

const OUTPUT_MAX_SIDE = 32767;        // Chrome 画布单边安全上限
const OUTPUT_MAX_AREA = 268000000;    // 单块面积安全上限（约 16384²）
const OUTPUT_TILE_HEIGHT = 8192;      // 每条带高度（物理像素）
const OUTPUT_TILE_CARRY = 160;        // 已编码条带保留的尾部行数

// 划分数块。高度不超过单边且面积安全时返回单块，行为与旧单画布一致。
function planOutputTiles(width, height) {
  const w = Math.round(width);
  const h = Math.round(height);
  if (!(w > 0) || !(h > 0)) throw new Error('输出尺寸无效');
  if (w > OUTPUT_MAX_SIDE) {
    throw new Error(`输出宽度 ${w}px 超过画布单边上限 ${OUTPUT_MAX_SIDE}px，请缩小区域或降低分辨率`);
  }
  if (h <= OUTPUT_MAX_SIDE && w * h <= OUTPUT_MAX_AREA) {
    return {
      width: w, height: h, tileHeight: h, tiled: false,
      tileHeights: [h], tiles: [{ top: 0, height: h }]
    };
  }
  const tileHeight = Math.min(
    OUTPUT_TILE_HEIGHT,
    OUTPUT_MAX_SIDE,
    Math.floor(OUTPUT_MAX_AREA / w)
  );
  if (tileHeight < 256) {
    throw new Error(`输出宽度 ${w}px 过大，无法安全分块`);
  }
  const tiles = [];
  for (let top = 0; top < h; top += tileHeight) {
    tiles.push({ top, height: Math.min(tileHeight, h - top) });
  }
  return {
    width: w, height: h, tileHeight, tiled: true,
    tileHeights: tiles.map(t => t.height), tiles
  };
}

/**
 * 创建分块绘制表面。
 *
 * @param {number} width  输出宽度（物理像素）
 * @param {number} height 输出高度（物理像素）
 * @param {{format?:'png'|'jpeg', quality?:number, background?:string}} options
 * @returns {Object} 表面对象：
 *   - drawImageSlice(source, srcY, dstY, h) 把 source 的一段绘到输出绝对坐标
 *   - readRows(top, rows) 读取已绘制区域（跨条带自动拼接）
 *   - releaseExpired(frontY) 编码并释放已经远离绘制前沿的条带
 *   - finish() → { dataUrls, plan }
 */
function createTiledSurface(width, height, options = {}) {
  const plan = planOutputTiles(width, height);
  const format = options.format === 'jpeg' ? 'jpeg' : 'png';
  const blobOptions = format === 'jpeg'
    ? { type: 'image/jpeg', quality: (typeof options.quality === 'number' ? options.quality : 92) / 100 }
    : { type: 'image/png' };
  const background = typeof options.background === 'string' ? options.background : null;

  const tiles = plan.tiles.map(t => ({
    top: t.top, height: t.height, canvas: null, ctx: null, dataUrl: null, released: false
  }));
  let carry = null;       // { canvas, top, height }
  let nextRelease = 0;
  let drawnBottom = 0;

  function ensureTile(idx) {
    const t = tiles[idx];
    if (!t) throw new Error('输出条带索引越界');
    if (t.canvas) return t.ctx;
    if (t.released) throw new Error('内部错误：试图向已释放的输出条带绘制');
    const canvas = new OffscreenCanvas(plan.width, t.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (background) {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, plan.width, t.height);
    }
    t.canvas = canvas;
    t.ctx = ctx;
    return ctx;
  }

  // 把 source 的 [srcY, srcY+h) 绘到输出的 [dstY, dstY+h)，跨条带自动拆分。
  function drawImageSlice(source, srcY, dstY, h) {
    if (!source || !(h > 0)) return;
    const srcW = Math.min(source.width || plan.width, plan.width);
    let y = 0;
    while (y < h) {
      const absY = dstY + y;
      if (absY < 0) { y += -absY; continue; }
      if (absY >= plan.height) break;
      const idx = Math.floor(absY / plan.tileHeight);
      const tile = tiles[idx];
      if (!tile) break;
      const inside = absY - tile.top;
      const seg = Math.min(h - y, tile.height - inside, plan.height - absY);
      if (seg <= 0) break;
      ensureTile(idx).drawImage(source, 0, srcY + y, srcW, seg, 0, inside, srcW, seg);
      y += seg;
    }
    drawnBottom = Math.max(drawnBottom, dstY + h);
  }

  // 读取输出绝对坐标 [top, top+rows) 的像素，跨条带自动拼接。
  // 返回 { data: Uint8ClampedArray, width, rows }；区域无效返回 null。
  function readRows(top, rows) {
    top = Math.max(0, Math.floor(top));
    rows = Math.min(Math.floor(rows), plan.height - top);
    if (rows <= 0) return null;
    const out = new Uint8ClampedArray(plan.width * rows * 4);
    let y = 0;
    while (y < rows) {
      const absY = top + y;
      let canvas = null;
      let localTop = 0;
      let count = 0;
      if (carry && absY >= carry.top && absY < carry.top + carry.height) {
        localTop = absY - carry.top;
        count = Math.min(rows - y, carry.height - localTop);
        canvas = carry.canvas;
      } else {
        const idx = Math.floor(absY / plan.tileHeight);
        const tile = tiles[idx];
        if (tile && tile.canvas) {
          localTop = absY - tile.top;
          count = Math.min(rows - y, tile.height - localTop);
          canvas = tile.canvas;
        }
      }
      if (!canvas) { y += 1; continue; } // 未绘制区域保持全零
      try {
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const data = ctx.getImageData(0, localTop, plan.width, count).data;
        out.set(data, y * plan.width * 4);
      } catch (_) { /* 读取失败保持零值 */ }
      y += count;
    }
    return { data: out, width: plan.width, rows };
  }

  // cropHeight：只编码该条带的前 N 行（收尾时按实际绘制高度裁剪）。
  async function finalizeTile(idx, cropHeight) {
    const t = tiles[idx];
    if (!t || t.dataUrl || !t.canvas) return;
    const outH = Math.max(1, Math.min(t.height,
      Number.isFinite(cropHeight) ? Math.round(cropHeight) : t.height));
    // 先保留尾部行，供后续接缝 / 缺口判定读取。
    const carryH = Math.min(OUTPUT_TILE_CARRY, t.height);
    const carryCanvas = new OffscreenCanvas(plan.width, carryH);
    carryCanvas.getContext('2d').drawImage(
      t.canvas, 0, t.height - carryH, plan.width, carryH, 0, 0, plan.width, carryH
    );
    carry = { canvas: carryCanvas, top: t.top + t.height - carryH, height: carryH };
    let encodeCanvas = t.canvas;
    if (outH < t.height) {
      encodeCanvas = new OffscreenCanvas(plan.width, outH);
      encodeCanvas.getContext('2d').drawImage(
        t.canvas, 0, 0, plan.width, outH, 0, 0, plan.width, outH
      );
    }
    const blob = await encodeCanvas.convertToBlob(blobOptions);
    t.dataUrl = await blobToDataUrl(blob);
    if (encodeCanvas !== t.canvas) {
      encodeCanvas.width = 0;
      encodeCanvas.height = 0;
    }
    t.encodedHeight = outH;
    t.released = true;
    t.canvas.width = 0;
    t.canvas.height = 0;
    t.canvas = null;
    t.ctx = null;
  }

  // 绘制前沿推进后，编码并释放离前沿足够远的条带，保持内存有界。
  async function releaseExpired(frontY) {
    const limit = frontY - OUTPUT_TILE_CARRY;
    for (let idx = nextRelease; idx < tiles.length; idx++) {
      const t = tiles[idx];
      if (!t || !t.canvas) break;
      if (t.top + t.height > limit) break;
      await finalizeTile(idx);
      nextRelease = idx + 1;
    }
  }

  // limitHeight：实际绘制高度。宽锚定校正可能让后续帧整体上移/下移，
  // 预分配高度只是上界，收尾时按真实底边裁剪最后一条带。
  async function finish(limitHeight) {
    const limit = Math.max(1, Math.min(plan.height,
      Number.isFinite(limitHeight) ? Math.round(limitHeight) : plan.height));
    const dataUrls = [];
    const tileHeights = [];
    for (let idx = 0; idx < tiles.length; idx++) {
      const t = tiles[idx];
      if (t.top >= limit) break;
      const visible = Math.min(t.height, limit - t.top);
      if (!t.dataUrl) {
        if (!t.canvas) ensureTile(idx);
        await finalizeTile(idx, visible);
      }
      dataUrls.push(t.dataUrl);
      tileHeights.push(t.encodedHeight || visible);
    }
    return {
      dataUrls,
      plan: {
        width: plan.width, height: limit, tileHeight: plan.tileHeight,
        tileHeights, tiled: dataUrls.length > 1, count: dataUrls.length
      }
    };
  }

  return {
    plan, tiles,
    get tiled() { return plan.tiled; },
    get drawnBottom() { return drawnBottom; },
    drawImageSlice, readRows, releaseExpired, finish
  };
}

// 统一的分块结果判定 / 拆分（background、popup、预览层共用的字段约定）。
function isTiledResult(value) {
  return !!(value && typeof value === 'object' && value.__ssTiled === true &&
    Array.isArray(value.tiles) && value.tiles.length > 0);
}

function tileResultMeta(value) {
  if (!isTiledResult(value)) return null;
  return {
    width: Number(value.width) || 0,
    height: Number(value.height) || 0,
    tileHeights: Array.isArray(value.tileHeights) ? value.tileHeights.slice() : [],
    format: value.format || 'png'
  };
}
