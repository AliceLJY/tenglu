/**
 * 滚动录屏拼接核心 —— 纯 JS，无原生依赖，可直接搬进 React Native。
 *
 * 输入：一组按时间顺序抽出的帧（RGBA 像素数组）
 * 输出：拼好的长图（RGBA 像素数组）
 *
 * 所有函数都不碰文件系统、不依赖 Node API，只接受和返回像素数组。
 * 宿主负责取帧与落盘：
 *   Node — jpeg-js 读帧；RN — expo-video-thumbnails 抽帧 + jpeg-js **只用 decode**。
 * 长图落盘一律走本文件的 encodeBMP()，**不要用 jpeg-js 编码** —— JPEG 有损，OCR 会少认块。
 */

/** RGBA → 灰度（整数近似，避免浮点） */
function toGray(rgba, w, h) {
  const g = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < g.length; i++, p += 4) {
    g[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
  }
  return g;
}

/**
 * 分离固定 UI 与滚动区：逐行跨帧标准差 + 滞后阈值（hysteresis）。
 *
 * ⚠️ 这里试过两个更简单的做法，两个各错一半，别改回去：
 *
 *   A. 取"最大连续超阈值段" —— 上边界对，**下边界会被截断**。
 *      内容区中部的 row_std 会局部走低（大段留白、纯色图片、行距），
 *      最大连续段在那里断开。实测小红书把 y183~1508 判成 y1081~1195，只剩 114px。
 *   B. 从两端向内收缩 —— 下边界对，**上边界会吃进状态栏**。
 *      时钟/电量/录屏计时胶囊也在逐帧变化，从上往下扫第一行就超阈值。
 *      实测两段素材都判成 y6~，把状态栏当成了内容。
 *
 * 正解是滞后阈值：**高阈值找种子，低阈值向外扩**。
 *   - 中部局部走低（小红书实测降到 15，两侧 22）高于低阈值，扩展时能跨过去 → 修好 A
 *   - 状态栏与内容区之间隔着导航栏（std 接近 0，远低于低阈值），扩展到那里会停 → 修好 B
 *
 * 阈值全部自适应（取本段自己的 85 分位），不写死数字——
 * 固定 12.0 在滚动慢或对比度低的素材上会把内容区判成固定 UI。
 *
 * 取样只用后 60% 的帧：顶部导航栏在有些 app 里是滚动后才浮现的，
 * 用整段视频会把它误判成滚动区（小红书实测）。
 *
 * ⚠️ **预扫帧数按 PRESETS[app].preScan 走（微信 12 / 其它 24），并检查返回的 ok 字段。**
 * 下限因 app 而异：微信 12 帧实测稳定；小红书在 12/16 帧时种子会落进状态栏
 * （帧太少时内容区的变化还没体现出来，而时钟和录屏计时胶囊每帧都在变），
 * 返回 y6~68 = 屏高的 3.8%，24 帧起稳定。
 *
 * （坑 A 由 Minis 在 iSH 侧先撞到，本实现独立复现后连坑 B 一起解决。）
 */
function detectScrollRegion(grays, w, h, opts = {}) {
  const use = grays.slice(Math.floor(grays.length * 0.4));
  const n = use.length;
  const std = new Float64Array(h);
  for (let y = 0; y < h; y++) {
    let acc = 0, cols = 0;
    for (let x = 0; x < w; x += 4) {
      let s = 0, s2 = 0;
      for (let k = 0; k < n; k++) {
        const v = use[k][y * w + x];
        s += v; s2 += v * v;
      }
      acc += Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2));
      cols++;
    }
    std[y] = acc / cols;
  }
  const sorted = Array.from(std).sort((a, b) => a - b);
  const p85 = sorted[Math.floor(sorted.length * 0.85)];
  const hi = Math.max(10, p85 * (opts.hiRatio ?? 0.70));   // 种子阈值
  const lo = Math.max(4, p85 * (opts.loRatio ?? 0.28));    // 扩展阈值

  // 1) 用高阈值找最长的连续段作为种子
  let bs = 0, be = 0, cs = -1;
  for (let y = 0; y <= h; y++) {
    if (y < h && std[y] >= hi) { if (cs < 0) cs = y; }
    else if (cs >= 0) { if (y - cs > be - bs) { bs = cs; be = y; } cs = -1; }
  }
  // 无种子 = 没有任何行超过 hi = 画面几乎没滚动，这是检测失败不是"全屏都是内容"
  if (be === bs) return { top: 0, bottom: h, threshold: hi, seed: [0, h], ok: false };

  // 2) 用低阈值从种子向两端扩展，允许跨过短缺口
  const GAP = opts.gap ?? 40;
  let top = bs;
  for (let y = bs - 1; y >= 0; y--) {
    if (std[y] >= lo) { top = y; continue; }
    let j = y, run = 0;
    while (j >= 0 && std[j] < lo && run < GAP) { j--; run++; }
    if (run >= GAP || j < 0) break;      // 缺口太长 = 真的到边界了（导航栏）
    top = j; y = j;
  }
  let bottom = be;
  for (let y = be; y < h; y++) {
    if (std[y] >= lo) { bottom = y + 1; continue; }
    let j = y, run = 0;
    while (j < h && std[j] < lo && run < GAP) { j++; run++; }
    if (run >= GAP || j >= h) break;
    bottom = j + 1; y = j;
  }
  // 自检：内容区不可能只占屏幕的一小条。低于 30% 基本是种子落错了地方
  // （实测小红书预扫只给 12/16 帧时，种子落进状态栏，返回 y6~68 = 屏高的 3.8%）。
  // 这是这个函数唯一能自己发现失败的信号，调用方必须处理，不要静默接受。
  const ok = (bottom - top) >= h * 0.3;
  return { top, bottom, threshold: hi, seed: [bs, be], ok };
}

const DS = 4, OFF = 60, BAND = 300, REFINE = 24;

/**
 * 一次性匹配能测到的最大前进量：模板取新帧 OFF..OFF+BAND 行，必须整段落在旧帧里，
 * 所以 dy 最大只到 视高 − OFF − BAND（视高 1368 时约 1008px，880 时只有 520px）。
 * 真实前进量超过它时，搜索范围内根本没有正确答案，返回的是垃圾位移。
 */
function maxMeasurableAdvance(viewH) {
  return viewH - OFF - BAND;
}

/**
 * 关键帧间距在「可测范围」之下再留的余量：逐帧粗搜每步有 ±4px 量化误差，
 * 累积到关键帧间距上要留出空间，不能贴着可测上限选帧。取两个精搜半径。
 */
const KEYFRAME_MARGIN = 2 * REFINE;

/**
 * 一次性匹配的置信度门槛（关键帧对关键帧，全分辨率精搜后的 conf）。
 *
 *   conf < PAGE_JUMP_CONF   疑似页面跳转：保守推进 0.95 屏并告警（原有行为）
 *   conf < MATCH_CONF_MIN   位移测错：同样保守推进 0.95 屏并告警
 *   conf < MATCH_CONF_WARN  只告警、位置照用：这一档和真实匹配分不开，改位置风险更大
 *
 * MATCH_CONF_MIN = 0.85 是 PLAN.md 原文的数（「conf 在翻车时会掉到 0.85 以下」，
 * 那张表里翻车是 0.69–0.78）。
 * MATCH_CONF_WARN = 0.87 来自 CC 在两段真实基线上的实测：2539 个测对的真实帧对里，
 * 线放 0.87、0.88 误报都是 0，0.89 误报 6 个，0.90 误报 13 个；正常帧对最低 0.886，
 * 降画质后见过 0.883，0.87 还有余量。真实单步猛滑上，这一档让小红书静默从 40 例压到 21 例、
 * 微信从 9 例压回 5 例（第二轮去掉它是错的，第三轮加回来，线从 0.90 降到 0.87）。
 */
const PAGE_JUMP_CONF = 0.5;
const MATCH_CONF_MIN = 0.85;
const MATCH_CONF_WARN = 0.87;

function downsample(g, w, h) {
  const width = (w / DS) | 0;
  const height = (h / DS) | 0;
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) data[y * width + x] = g[y * DS * w + x * DS];
  return { data, width, height, scale: DS };
}

/**
 * L3：把已经裁到滚动区的 RGBA 一次性变成 DS=4 小灰图。
 *
 * 必须先 cropRows、再调用本函数。不能从整帧 y=0 开始降采样后再裁：
 * 微信 top=154、小红书 top=182，都不是 4 的倍数；先降再裁会让采样行
 * 相对 L1 的「top + 4k」整体错开 2px，破坏逐字节等价。
 */
function prepareCoarseGray(rgba, w, h) {
  if (!(rgba instanceof Uint8Array)) {
    throw new TypeError("rgba must be a Uint8Array");
  }
  if (!Number.isInteger(w) || w <= 0 || !Number.isInteger(h) || h <= 0) {
    throw new RangeError("width and height must be positive integers");
  }
  if (rgba.length !== w * h * 4) {
    throw new RangeError("rgba length does not match its dimensions");
  }

  const width = (w / DS) | 0;
  const height = (h / DS) | 0;
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const p = (y * DS * w + x * DS) * 4;
      data[y * width + x] = (
        rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29
      ) >> 8;
    }
  return { data, width, height, scale: DS };
}

/**
 * L3 生产入口：从完整帧先零复制裁出滚动区，再生成小灰图。
 * 把顺序封在一个函数里，避免调用方误写成从 y=0 降采样后再裁。
 */
function prepareFrameCoarseGray(rgba, w, h, top, bottom) {
  if (!(rgba instanceof Uint8Array)) {
    throw new TypeError("rgba must be a Uint8Array");
  }
  if (!Number.isInteger(w) || w <= 0 || !Number.isInteger(h) || h <= 0 ||
      rgba.length !== w * h * 4) {
    throw new RangeError("full-frame rgba does not match its dimensions");
  }
  if (!Number.isInteger(top) || !Number.isInteger(bottom) ||
      top < 0 || bottom > h || top >= bottom) {
    throw new RangeError("invalid scroll-region rows");
  }
  return prepareCoarseGray(cropRows(rgba, w, top, bottom), w, bottom - top);
}

function sad(a, aw, ay, b, bw, by, tw, th, stride = 1) {
  let s = 0;
  for (let y = 0; y < th; y += stride) {
    const ia = (ay + y) * aw, ib = (by + y) * bw;
    for (let x = 0; x < tw; x++) s += Math.abs(a[ia + x] - b[ib + x]);
  }
  return s;
}

function assertPreparedImage(image, name) {
  if (!image || !(image.data instanceof Uint8Array)) {
    throw new TypeError(`${name} prepared gray must contain Uint8Array data`);
  }
  if (!Number.isInteger(image.width) || image.width <= 0 ||
      !Number.isInteger(image.height) || image.height <= 0 ||
      image.scale !== DS || image.data.length !== image.width * image.height) {
    throw new RangeError(`${name} prepared gray has invalid dimensions or scale`);
  }
}

function assertPreparedPair(A, B) {
  assertPreparedImage(A, "old");
  assertPreparedImage(B, "new");
  if (A.width !== B.width || A.height !== B.height) {
    throw new RangeError("prepared gray dimensions must match");
  }
}

function searchCoarsePrepared(A, B) {
  assertPreparedPair(A, B);
  const dOFF = (OFF / DS) | 0, dBAND = (BAND / DS) | 0;
  if (A.height < dBAND || B.height < dOFF + dBAND) {
    throw new RangeError("prepared gray is too short for the coarse-search template");
  }
  let best = Infinity, bestY = 0;
  for (let y = 0; y + dBAND <= A.height; y++) {
    const s = sad(A.data, A.width, y, B.data, B.width, dOFF, A.width, dBAND);
    if (s < best) { best = s; bestY = y; }
  }
  return {
    coarse: bestY * DS,
    conf: 1 - Math.min(1, best / (A.width * dBAND * 64)),
  };
}

function searchCoarse(oldG, newG, w, h) {
  return searchCoarsePrepared(
    downsample(oldG, w, h),
    downsample(newG, w, h),
  );
}

/**
 * 只做 DS=4 粗搜，精度为 ±4px。
 * 用于固定 4fps 相邻帧的关键帧选择；不要用于最终拼接定位。
 * |dy| 小于 4px 的轻微回弹可能量化成 0，因此 dropped 只作近似统计；
 * 关键帧在 stitch 阶段会重新做两级精搜。
 */
function estimateShiftCoarse(oldG, newG, w, h) {
  const { coarse, conf } = searchCoarse(oldG, newG, w, h);
  return { dy: coarse - OFF, conf };
}

/**
 * L3 逐帧入口：直接在 prepareCoarseGray() 的小灰图上粗搜。
 * 不再调用 downsample；返回的 dy 仍是全分辨率像素，供 pickKeyframes 使用。
 */
function estimateShiftCoarsePrepared(oldPrepared, newPrepared) {
  const { coarse, conf } = searchCoarsePrepared(oldPrepared, newPrepared);
  return { dy: coarse - OFF, conf };
}

/**
 * 估计 newG 相对 oldG 向上滚动了多少像素。
 * 两级搜索：降采样 4 倍全范围粗搜 → 全分辨率 ±24px 精搜。
 * 判据用 SAD 而非归一化互相关：同一段视频的帧同源、无亮度差，SAD 更快且精度相同。
 * 返回 dy<0 表示回弹（滑到底的橡皮筋），调用方应丢弃该帧。
 */
function estimateShift(oldG, newG, w, h) {
  const { coarse } = searchCoarse(oldG, newG, w, h);
  let fb = Infinity, fy = coarse;
  const lo = Math.max(0, coarse - REFINE), hi = Math.min(h - BAND, coarse + REFINE);
  for (let y = lo; y <= hi; y++) {
    const s = sad(oldG, w, y, newG, w, OFF, w, BAND);
    if (s < fb) { fb = s; fy = y; }
  }
  // 归一化一个粗糙的置信度：SAD 越小越像
  const conf = 1 - Math.min(1, fb / (w * BAND * 64));
  return { dy: fy - OFF, conf };
}

/**
 * 选关键帧。相邻关键帧的间隔必须小于一次性匹配的可测范围（视高 − 360），否则
 * 后面的一次性匹配会失败并静默少算位移（丢内容）。所以一旦某帧跨过上限
 * 就回退选它的前一帧，而不是"选第一个超过 60% 的帧"。
 */
function pickKeyframes(shifts, viewH, overlap = 0.6) {
  // 关键帧间距不能超过 stitch 一次性匹配的可测范围（视高 − 360），否则这一对必然测错。
  // 视高 ≥ 约 1020px 时 0.6×视高 本来就在范围内，这里不起作用（两段已验收基线都在此列）；
  // 视高更矮（480P 录屏、半屏评论弹层、分屏）时按可测范围收紧。
  // 视高小到可测范围 ≤ 余量时（只出现在抽象单元测试里），保持原来的 0.6×视高。
  const measurable = maxMeasurableAdvance(viewH);
  const spacing = measurable > KEYFRAME_MARGIN
    ? Math.min(viewH * overlap, measurable - KEYFRAME_MARGIN)
    : viewH * overlap;
  const unreachable = measurable > KEYFRAME_MARGIN ? measurable : viewH;
  // 回弹帧（相对前一帧位移为负的帧）从候选里真实排除。
  // 早期版本只数了个 dropped 计数、什么都没排除——微信素材上结果碰巧正确
  // （回弹帧的 cum 与前帧相同、不触发选帧），但那是巧合不是保证：
  // cand = k-1 恰落在回弹帧上、或末尾强制帧是回弹帧时，一张"正在回弹中"的
  // 过渡画面就会进 keep。Codex 冷读时指出计数与行为不符。
  const rebound = new Set();
  const cum = [0];
  let acc = 0;
  shifts.forEach((s, i) => {
    if (s.dy < 0) rebound.add(i + 1);          // 帧 i+1 相对帧 i 在回弹
    acc += Math.max(0, s.dy);
    cum.push(acc);
  });
  const prevSolid = k => { while (k > 0 && rebound.has(k)) k--; return k; };

  const keep = [0];
  let last = 0, tooFar = 0;
  const tooFarAt = [];                          // 超出可测范围的那几处，按逐帧累积位移记位置
  for (let k = 1; k < cum.length; k++) {
    if (cum[k] - cum[last] > spacing) {
      let cand = k - 1 > last ? k - 1 : k;
      cand = prevSolid(cand);                   // 候选是回弹帧 → 往前找实帧
      if (cand <= last) cand = rebound.has(k) ? prevSolid(k) : k;
      if (cand <= last) continue;               // 附近全是回弹，等下一个
      // 超出可测范围（不只是「没有重叠」）就测不准，如实计数。
      if (cum[cand] - cum[last] > unreachable) {
        tooFar++;
        tooFarAt.push(cum[cand]);
      }
      keep.push(cand);
      last = cand;
    }
  }
  const tail = prevSolid(cum.length - 1);       // 末尾也取最后一个非回弹帧
  if (tail > keep[keep.length - 1]) keep.push(tail);
  return { keep, dropped: rebound.size, tooFar, tooFarAt, totalAdvance: acc };
}

/**
 * 长图里大约哪一段：从上往下的百分比，加上按滚动区高度数的第几屏。
 * 给用户找位置用，不追求精确。
 */
function longImageSpot(y, totalHeight, viewH) {
  const percent = Math.min(100, Math.max(0, Math.round((y / Math.max(totalHeight, 1)) * 100)));
  const screen = Math.floor(Math.max(0, y) / Math.max(viewH, 1)) + 1;
  return `长图从上往下约 ${percent}% 处（第 ${screen} 屏附近）`;
}

/** 拼接路径低置信度接缝的告警：先说哪一段、可能怎样、怎么办，数字放括号里留给排查。 */
function lowConfidenceWarning({ keyframe, conf, seam }, totalHeight, viewH) {
  if (conf >= MATCH_CONF_MIN) {
    return `${longImageSpot(seam, totalHeight, viewH)}，这里可能滑动过快，前后两帧对得不太准，` +
      "这一段可能缺内容，也可能有一小段重复。建议这一段慢一点重录。" +
      `（排查用：关键帧 ${keyframe} 与前帧匹配置信度 ${conf.toFixed(2)}，` +
      `在 ${MATCH_CONF_MIN}–${MATCH_CONF_WARN} 之间，位置照用）`;
  }
  const pageJump = conf < PAGE_JUMP_CONF;
  const what = pageJump
    ? "，画面整个换了（像是切到了另一页），前后两段接不上，可能缺了一段，也可能重复了一段。" +
      "如果录屏时没有切换页面，建议这一段慢一点重录。"
    : "，这里滑动过快，前后两帧对不上，可能缺了一段，也可能重复了一段。建议这一段慢一点重录。";
  return `${longImageSpot(seam, totalHeight, viewH)}${what}` +
    `（排查用：关键帧 ${keyframe} 与前帧匹配置信度仅 ${conf.toFixed(2)}` +
    `${pageJump ? "，疑似页面跳转" : `，低于 ${MATCH_CONF_MIN}`}，已按 0.95 屏保守推进）`;
}

/**
 * 选关键帧时发现的「相邻关键帧间距超出可测范围」：说清在长图的哪几处、可能缺了什么、怎么办。
 * 位置用逐帧累积位移估，和长图实际高度只差几个像素到几十像素，够用户找到那一段。
 */
function tooFarWarning(keyframes, viewH) {
  if (!keyframes.tooFar) return "";
  const total = (keyframes.totalAdvance ?? 0) + viewH;
  const spots = (keyframes.tooFarAt ?? []).map(y => {
    const percent = Math.min(100, Math.max(0, Math.round((y / Math.max(total, 1)) * 100)));
    return `约 ${percent}%（第 ${Math.floor(Math.max(0, y) / Math.max(viewH, 1)) + 1} 屏附近）`;
  });
  return `长图从上往下${spots.length ? spots.join("、") : "有几"}处滑动过快，` +
    "前后两帧隔得太远、对不齐，这几处可能缺了一段。建议这几段慢一点重录。" +
    `（排查用：相邻关键帧间距超出位移可测范围，共 ${keyframes.tooFar} 处）`;
}

/**
 * 拼接。关键帧之间重新做一次性匹配，不沿用逐帧累积值 ——
 * 累积每帧半个像素，跨 20 帧就漂 3-4px。
 */
function stitch(frames, keep, w, viewH) {
  // 关键帧之间做一次性匹配定位。位移 <= 0 的帧【跳过不贴】——
  // 它相对上一个已贴帧没有带来新内容（用户往回滚了）。
  // 早期版本把负位移夹成 0 仍然贴上去，两帧落在同一位置、后帧覆盖前帧，
  // 正是规格禁止的同位置覆盖（"真真假假"重影事故就是这个形状）。
  // 跳过的帧继续以上一个已贴帧为参照去匹配下一帧，链不断。
  const grays = keep.map(k => toGray(frames[k], w, viewH));
  const placedIdx = [0];                        // keep 内下标
  const off = [0];
  let skipped = 0;
  const lowConfidence = [];
  for (let i = 1; i < grays.length; i++) {
    const ref = placedIdx[placedIdx.length - 1];
    const { dy, conf } = estimateShift(grays[ref], grays[i], w, viewH);
    if (conf < MATCH_CONF_MIN) {
      // ⚠️ 本分支必须在 dy<=0 判断【之前】，这是有意的顺序，不是 bug：
      // conf 低于门槛说明匹配本身不可信，此时 dy 是垃圾值——它的正负都不携带信息，
      // 一个"低置信的负 dy"不能当回弹处理（走跳过分支会让 anchor 卡死）。
      // 回弹是真实滚动、匹配得上，其 conf 正常在 0.9+，不会落进本分支。
      //
      // 页面跳转（内容整体切换，不是滚动）：两侧帧之间不存在真实位移，
      // 匹配结果是垃圾值——直接采用会贴出错位内容，跳过不贴又会让 anchor
      // 卡死在跳转前、后面全丢（Minis 在 iSH 侧实测：卡死让长图 13861 只剩 7657）。
      // 按它验证过的方案：保守推进 0.95×视口（宁可多不可少，重叠交给去重），
      // 把跳转后的帧当新 anchor 贴上，链继续。
      //
      // conf 在 0.5–0.85 之间：不像页面跳转那样整屏换掉，但位移已经测错——典型是两关键帧之间
      // 的前进量超出了可测范围（单步猛滑、滚动区太矮），搜索范围里没有正确答案。
      // 以前这一档被当成正常匹配直接用（或当回弹跳过），零告警；现在走同一条保守退路。
      placedIdx.push(i);
      off.push(off[off.length - 1] + Math.round(viewH * 0.95));
      // 长图总高要等全部贴完才知道，告警先记下接缝位置，最后再写成人话。
      lowConfidence.push({ keyframe: i, conf, seam: off[off.length - 1] });
      continue;
    }
    if (conf < MATCH_CONF_WARN) {
      // 0.85–0.87：可能测错（猛滑时搜索范围外的混叠），但也可能是对的；不改位置，只告警。
      // 接缝记在这一帧会贴的位置；回弹（dy <= 0）跳过不贴时记在上一帧的位置。
      lowConfidence.push({ keyframe: i, conf, seam: off[off.length - 1] + Math.max(0, dy) });
    }
    if (dy <= 0) { skipped++; continue; }
    placedIdx.push(i);
    off.push(off[off.length - 1] + dy);
  }
  const H = off[off.length - 1] + viewH;
  const warnings = lowConfidence.map(item => lowConfidenceWarning(item, H, viewH));
  const canvas = new Uint8Array(w * H * 4);
  placedIdx.forEach((pi, j) => canvas.set(frames[keep[pi]], off[j] * w * 4));
  return { canvas, width: w, height: H, offsets: off, skipped, warnings };
}

/** 从整帧 RGBA 里裁出滚动区 */
function cropRows(rgba, w, top, bottom) {
  return rgba.subarray(top * w * 4, bottom * w * 4);
}

/**
 * RGBA → 24 位 BMP。给 RN 用：中间盘绝对不能用 JPEG。
 *
 * 实测同一张长图送同一个 OCR：PNG 71 块 661 字符、BMP 71 块 661 字符（完全一致），
 * 而 JPEG q92 只有 69 块 655 字符 —— 有损压缩会吃掉文字边缘，OCR 少认两块。
 * Minis 在 iSH 侧独立测到同样现象（JPEG 比 BMP 少认一块）。
 *
 * 选 BMP 而不是 PNG 的理由是编码成本：BMP 就是拼个 54 字节头再倒着写像素，
 * PNG 要走 zlib，在模拟层/低端机上慢几十倍（Minis 实测 PNG 2431ms vs BMP 46ms）。
 */
function encodeBMP(rgba, w, h) {
  const rowSize = Math.floor((24 * w + 31) / 32) * 4;   // 每行 4 字节对齐
  const pixSize = rowSize * h;
  const out = new Uint8Array(54 + pixSize);
  const dv = new DataView(out.buffer);
  out[0] = 0x42; out[1] = 0x4d;                          // "BM"
  dv.setUint32(2, 54 + pixSize, true);
  dv.setUint32(10, 54, true);
  dv.setUint32(14, 40, true);                            // DIB 头长度
  dv.setInt32(18, w, true);
  dv.setInt32(22, h, true);                              // 正数 = 行序自下而上
  dv.setUint16(26, 1, true);
  dv.setUint16(28, 24, true);                            // 24 bpp
  dv.setUint32(34, pixSize, true);
  for (let y = 0; y < h; y++) {
    let dst = 54 + (h - 1 - y) * rowSize;                // BMP 最后一行在最前
    let src = y * w * 4;
    for (let x = 0; x < w; x++, src += 4) {
      out[dst++] = rgba[src + 2];                        // B
      out[dst++] = rgba[src + 1];                        // G
      out[dst++] = rgba[src];                            // R
    }
  }
  return out;
}

/**
 * 各 app 的预设。预扫帧数不做通用值 —— app 类型是用户一秒能回答的事，
 * 问一句比让算法去猜可靠得多，也省掉一半抽帧成本。
 *
 * preScan 的下限由"种子会不会落进状态栏"决定：帧太少时内容区的跨帧变化
 * 还没体现出来，而时钟/电量/录屏计时胶囊每帧都在变，种子就会落到顶部那一条。
 * 实测微信 12 帧已稳定正确，小红书要 24 帧（12/16 帧时返回 y6~68 = 屏高 3.8%）。
 */
const PRESETS = {
  // anchorStride 来自同一台真机的完整 ML Kit 缓存横扫：微信只有 5 达到 91.4% 字符级，
  // 通用评论只有 3 做到 0 告警且累计位移 10415px（Vision 基准 10414px）。它只控制
  // 文本锚点路径的取帧密度，不参与现有拼接路径的预扫、SAD 或去重。
  wechat:      { preScan: 12, mode: "wechat", anchorStride: 5 },
  xiaohongshu: { preScan: 24, mode: "plain",  anchorStride: 3 },
  generic:     { preScan: 24, mode: "plain",  anchorStride: 3 },
};

/** 附着在前一个字符上、不单独成字的码点：组合附加符号、变体选择符、肤色、标签、键帽。 */
function isGraphemeExtend(cp) {
  return (cp >= 0x0300 && cp <= 0x036F) ||
    (cp >= 0x1AB0 && cp <= 0x1AFF) ||
    (cp >= 0x1DC0 && cp <= 0x1DFF) ||
    (cp >= 0x20D0 && cp <= 0x20FF) ||
    (cp >= 0xFE00 && cp <= 0xFE0F) ||
    (cp >= 0xFE20 && cp <= 0xFE2F) ||
    (cp >= 0x1F3FB && cp <= 0x1F3FF) ||
    (cp >= 0xE0020 && cp <= 0xE007F) ||
    (cp >= 0xE0100 && cp <= 0xE01EF);
}

/**
 * 按「看上去是几个字」计长度（字素簇的近似），不按 UTF-16 码元：emoji 和扩展区汉字
 * 在 JS 字符串里占 2 个码元，以前 4 个 emoji 会被当成 8 字长行去重。
 * 不用 Intl.Segmenter：Hermes 未必带，且两端结果要一致。覆盖的合并规则：
 * 组合附加符号 / 变体选择符 / 肤色 / 标签序列、ZWJ 连起来的 emoji、成对的国旗区域指示符。
 */
function graphemeLength(text) {
  let count = 0;
  let joinNext = false;
  let openRegional = false;
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    if (cp === 0x200D) {
      joinNext = count > 0;
      continue;
    }
    if (count > 0 && isGraphemeExtend(cp)) continue;
    if (joinNext) {
      joinNext = false;
      continue;
    }
    const regional = cp >= 0x1F1E6 && cp <= 0x1F1FF;
    if (regional && openRegional) {
      openRegional = false;
      continue;
    }
    openRegional = regional;
    count += 1;
  }
  return count;
}

/**
 * 输出层去重：拼接产生的重影会让同一段内容出现两次。
 *
 * 设计原则（Alice 定的）：**拼接层宁可多不可少 —— 重复能去掉，丢失补不回来。**
 * 所以位移估计偏保守、宁可多贴一帧，重叠部分交给这里收拾。
 *
 * 只去"长行 + 近距离"的重复：
 *   - 短行不动（"哈哈哈""真的""是的"在真实对话里本来就会重复出现）；长短按 graphemeLength 数
 *   - 窗口限定在最近 WINDOW 行内（重影总是近距离的；隔了几百行的相同长句更可能是真内容）
 *
 * 这是第二道防线：第一道在拼接层（stitch 跳过负位移帧，回弹修复后小红书 OCR
 * 重复组从 12 降到 2）。本函数兜住剩下的——实测微信一行没删、准确率不变。
 */
function dedupeLines(lines, opts = {}) {
  const MINLEN = opts.minLen ?? 8;
  const WINDOW = opts.window ?? 40;
  const out = [];
  for (const line of lines) {
    const t = line.trim();
    if (graphemeLength(t) >= MINLEN) {
      const from = Math.max(0, out.length - WINDOW);
      if (out.slice(from).some(x => x.trim() === t)) continue;
    }
    out.push(line);
  }
  return out;
}

module.exports = {
  MATCH_CONF_MIN,
  MATCH_CONF_WARN,
  PRESETS,
  cropRows,
  dedupeLines,
  detectScrollRegion,
  encodeBMP,
  estimateShift,
  estimateShiftCoarse,
  estimateShiftCoarsePrepared,
  graphemeLength,
  longImageSpot,
  maxMeasurableAdvance,
  pickKeyframes,
  prepareCoarseGray,
  prepareFrameCoarseGray,
  stitch,
  toGray,
  tooFarWarning,
};

/**
 * 边抽边验取帧 —— ⚠️ 【已废弃，不要用，也不要在 M2 里复活它】
 *
 * 它优化的是"抽帧次数"（108 → 13）。而 2026-08-28 真机实测宣判了它：
 * 抽帧在真机上只占 10.7s / 247s = 4.3%，**即使抽帧降到 0 也只省 4%**；
 * 而它带来的是一个三次修复失败的已知缺陷——"前段静止后段猛滑"的素材找不到落点
 * （小红书实测 60 次探测只收下 1 帧）。收益 4%、风险高、缺陷未解，账算不过来。
 *
 * 保留代码仅作历史记录与反例参考，任何批次都不要把它接回主路径。
 *
 * 不要"均匀抽 N 帧再算位移"——稀疏帧之间可能跨过回弹或快速滑动段，
 * 匹配会静默错位并高估总位移（实测均匀抽 12 帧把 3739 高估成 4224，长图多出 485px 重影）。
 *
 * 这里改成每抽一帧就跟「上一个已确认的关键帧」直接匹配：
 *   位移过大 → 时间点往回收，重抽；过小 → 往前推，重抽；落在目标区间才收下。
 * 每次匹配都是关键帧对关键帧，无累积误差，也不需要密集帧。
 *
 * @param grabFrame  async (timeMs) => RGBA（已裁到滚动区），由宿主实现
 * @param durationMs 视频时长
 * @param w, viewH   滚动区宽高
 */
async function walkKeyframes(grabFrame, durationMs, w, viewH, opts = {}) {
  const lo = (opts.minAdvance ?? 0.45) * viewH;
  const target = (opts.targetAdvance ?? 0.58) * viewH;
  const hi = (opts.maxAdvance ?? 0.65) * viewH;
  const MIN_STEP = opts.minStepMs ?? 80;
  const maxProbes = opts.maxProbes ?? 60;

  const first = await grabFrame(0);
  const frames = [first], times = [0];
  let prevGray = toGray(first, w, viewH);
  let t = 0, probes = 1;
  const warnings = [];

  // 起步先用小步测滚动速度，不要拿"时长/12"猜。
  // 猜出来的步长在滚得快的素材上会一路超上限、反复回退空转：
  // 实测小红书（10412px/32s，比微信快 3 倍）用猜的起步会耗尽 60 次探测才走到 7.4s。
  // Minis 在 iSH 侧撞到同一问题（空转 135 次 / 100 秒），解法一致。
  let step = opts.probeStepMs ?? 500;
  let pxPerMs = 0;

  while (t < durationMs - 60 && probes < maxProbes) {
    const nt = Math.min(durationMs - 1, t + Math.max(MIN_STEP, Math.round(step)));
    const f = await grabFrame(nt);
    probes++;
    const g = toGray(f, w, viewH);
    const { dy, conf } = estimateShift(prevGray, g, w, viewH);
    const dt = nt - t;

    // 测到速度就用速度直接反推步长，避免靠试错收敛
    if (dy > 0 && conf >= 0.85 && dt > 0) pxPerMs = dy / dt;

    if (dy > hi || conf < 0.85) {
      if (step > MIN_STEP) {
        step = pxPerMs > 0
          ? Math.max(MIN_STEP, (target / pxPerMs) * 0.95)      // 有速度：一步到位
          : Math.max(MIN_STEP, step * (dy > hi ? Math.max(0.3, (hi / dy) * 0.85) : 0.5));
        continue;
      }
      warnings.push(`t=${(nt / 1000).toFixed(1)}s 处滑动过快（单步 ${dy}px / 屏高 ${viewH}px，置信度 ${conf.toFixed(2)}），该段内容可能已丢失`);
    } else if (dy < 0) {
      step = step * 1.6;
      continue;
    } else if (dy < lo && nt < durationMs - 1) {
      // 试过把这里放宽成"只要 dy>2 就收下"，想着多几个关键帧无所谓、能少几次探测。
      // 结果反而更糟：微信从 13 次探测涨到 60 次耗尽、只覆盖到 9.0s。
      // 原因是收下小位移会把 pxPerMs 估偏，后面每一步的反推都跟着错。
      // **别再往这个方向改了**，这是第三次在同一个地方翻车。
      step = pxPerMs > 0
        ? Math.min(durationMs, (target / pxPerMs) * 1.05)
        : step * 2.5;
      continue;
    }

    frames.push(f); times.push(nt); prevGray = g; t = nt;
    if (nt >= durationMs - 1) break;
    // 按刚测到的真实速度定下一步，跟得上加速/减速
    step = pxPerMs > 0 ? Math.max(MIN_STEP, target / pxPerMs) : step * 1.15;
  }
  if (probes >= maxProbes) warnings.push(`取帧探测达到上限 ${maxProbes} 次，只覆盖到 ${(t / 1000).toFixed(1)}s / ${(durationMs / 1000).toFixed(1)}s`);
  return { frames, times, probes, warnings };
}

module.exports.walkKeyframes = walkKeyframes;
