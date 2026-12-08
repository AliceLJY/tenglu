// 像素拼接路径（stitch，iOS 默认、安卓回退）的边界测试。
// 输入是手搓的灰度「长文档」按不同起点截出的窗口，不依赖真实录屏。
// 可视区高 400px 时，模板搜索能测到的最大前进量是 400 - OFF(60) - BAND(300) = 40px；
// 真机可视区约 1368px，对应约 1008px。下面的数字都按这个比例缩小。
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  MATCH_CONF_MIN,
  dedupeLines,
  estimateShift,
  graphemeLength,
  maxMeasurableAdvance,
  pickKeyframes,
  stitch,
  toGray,
  tooFarWarning,
} = require("../src/stitcher");

const WIDTH = 32;
const VIEW = 400;

/** 一份足够长、处处不同的灰度「文档」，用来截出各帧。 */
function documentGray(height) {
  const gray = new Uint8Array(WIDTH * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const value = 128
        + 52 * Math.sin(y * 0.113 + x * 0.037)
        + 39 * Math.sin(y * 0.041 - x * 0.083)
        + 24 * Math.sin((x + y) * 0.071);
      gray[y * WIDTH + x] = Math.max(0, Math.min(255, Math.round(value)));
    }
  }
  return gray;
}

const DOC = documentGray(3000);

/** 文档从全局第 top 行开始的一屏，转成 RGBA。 */
function screenAt(top, height = VIEW) {
  const rgba = new Uint8Array(WIDTH * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const value = DOC[(top + y) * WIDTH + x];
      const p = (y * WIDTH + x) * 4;
      rgba[p] = value;
      rgba[p + 1] = value;
      rgba[p + 2] = value;
      rgba[p + 3] = 255;
    }
  }
  return rgba;
}

function stitchTops(tops, height = VIEW) {
  const frames = tops.map(top => screenAt(top, height));
  return stitch(frames, frames.map((_, index) => index), WIDTH, height);
}

test("搜索范围内的最大前进量（视口 - 360）仍按像素精确定位", () => {
  const result = stitchTops([0, 40]);

  assert.deepEqual(result.offsets, [0, 40]);
  assert.equal(result.skipped, 0);
  assert.deepEqual(result.warnings, []);
});

test("长图像素与原文档逐行一致：正常前进时既不丢行也不重影", () => {
  const result = stitchTops([0, 30, 60, 95]);

  assert.deepEqual(result.offsets, [0, 30, 60, 95]);
  assert.equal(result.height, 95 + VIEW);
  assert.deepEqual(result.canvas, screenAt(0, 95 + VIEW));
});

test("完全重叠（停住没滚）的帧被跳过，下一帧仍以上一个已贴帧为参照", () => {
  const result = stitchTops([0, 0, 0, 25]);

  assert.deepEqual(result.offsets, [0, 25]);
  assert.equal(result.skipped, 2);
  assert.deepEqual(result.canvas, screenAt(0, 25 + VIEW));
});

test("往回滚的帧不贴（不同位置覆盖），之后的帧照常接上", () => {
  const result = stitchTops([0, 35, 10, 70]);

  assert.deepEqual(result.offsets, [0, 35, 70]);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.canvas, screenAt(0, 70 + VIEW));
});

// 现状记录：拼接路径对空帧没有跳过逻辑（锚点路径的 bug A 修法不适用于像素匹配），
// 结果是第三帧与第一帧重叠的部分在长图里出现两次、交给输出层去重；不丢，但不理想。
test("现状记录：中间夹一帧全白（加载中 / 空帧）时两次按 0.95 屏保守推进并逐次告警，后面的内容不丢", () => {
  const blank = new Uint8Array(WIDTH * VIEW * 4).fill(255);
  const frames = [screenAt(0), blank, screenAt(20)];
  const result = stitch(frames, [0, 1, 2], WIDTH, VIEW);

  assert.deepEqual(result.offsets, [0, 380, 760]);
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings[0], /关键帧 1 .*疑似页面跳转/);
  assert.match(result.warnings[1], /关键帧 2 .*疑似页面跳转/);
  // 「宁可多不可少」：第三帧完整保留在长图末尾（与第一帧重叠的 380 行会重复出现，交给去重）。
  assert.deepEqual(result.canvas.subarray(760 * WIDTH * 4), frames[2]);
});

test("只有一帧关键帧时原样输出，不报错也不告警", () => {
  const frame = screenAt(0);
  const result = stitch([frame], [0], WIDTH, VIEW);

  assert.deepEqual(result.offsets, [0]);
  assert.equal(result.height, VIEW);
  assert.deepEqual(result.canvas, frame);
});

test("pickKeyframes：空位移、全零位移、单步超过一屏三种边界", () => {
  assert.deepEqual(pickKeyframes([], 100), { keep: [0], dropped: 0, tooFar: 0, tooFarAt: [], totalAdvance: 0 });

  // 一直没滚：只留首尾两帧，不会因为没位移而一帧不选。
  const still = Array.from({ length: 5 }, () => ({ dy: 0, conf: 1 }));
  assert.deepEqual(
    pickKeyframes(still, 100),
    { keep: [0, 5], dropped: 0, tooFar: 0, tooFarAt: [], totalAdvance: 0 },
  );

  // 每一步都超过一屏：每个关键帧之间都没有重叠，必须如实计数。
  const fling = [{ dy: 150, conf: 1 }, { dy: 150, conf: 1 }];
  assert.deepEqual(
    pickKeyframes(fling, 100),
    { keep: [0, 1, 2], dropped: 0, tooFar: 2, tooFarAt: [150, 300], totalAdvance: 300 },
  );
});

// 现状记录：粗搜置信度受 DS=4 量化影响，正常小步也只有 0.7–0.9，当不了门槛（见 bug F 说明），
// 所以选关键帧仍不看 conf；测错的那一对由 stitch 的全分辨率重配兜底告警。
test("现状记录：pickKeyframes 不看 conf，低置信的位移和高置信的一样计入累积位移", () => {
  const confident = pickKeyframes([{ dy: 50, conf: 1 }, { dy: 50, conf: 1 }], 100);
  const garbage = pickKeyframes([{ dy: 50, conf: 0.1 }, { dy: 50, conf: 0.1 }], 100);

  assert.deepEqual(garbage, confident);
});

test("pickKeyframes：只有回弹的录屏只保留第一帧", () => {
  assert.deepEqual(
    pickKeyframes([{ dy: -5, conf: 1 }, { dy: -3, conf: 1 }], 100),
    { keep: [0], dropped: 2, tooFar: 0, tooFarAt: [], totalAdvance: 0 },
  );
});

test("输出去重：连续三条一模一样的长消息只留一条（设计取舍：重影与真重复分不开）", () => {
  const same = "收到，我马上去处理这件事";
  assert.deepEqual(dedupeLines([same, same, same, "好"]), [same, "好"]);
});

test("输出去重：只比较 trim 后的文本，前后空白不同仍算重复", () => {
  assert.deepEqual(
    dedupeLines(["  这是一条足够长的重复内容", "这是一条足够长的重复内容  "]),
    ["  这是一条足够长的重复内容"],
  );
});

test("输出去重：超出窗口（40 行）的长句重复保留", () => {
  const long = "这是一条足够长的重复内容";
  const filler = Array.from({ length: 40 }, (_, index) => `填充${index}`);
  assert.deepEqual(dedupeLines([long, ...filler, long]), [long, ...filler, long]);
  assert.deepEqual(dedupeLines([long, ...filler.slice(1), long]), [long, ...filler.slice(1)]);
});

// ---------------------------------------------------------------------------
// bug E：去重长度以前按 UTF-16 码元数，emoji / 扩展区汉字（代理对）按 2 计，
// 4 个 emoji 的短消息被当成长行去掉。现在按字素（看上去几个字）计。
// ---------------------------------------------------------------------------

test("四个字符的短消息无论是汉字还是 emoji 都应按短行保留", () => {
  assert.deepEqual(dedupeLines(["😂😂😂😂", "😂😂😂😂"]), ["😂😂😂😂", "😂😂😂😂"]);
  assert.deepEqual(dedupeLines(["哈哈哈哈", "哈哈哈哈"]), ["哈哈哈哈", "哈哈哈哈"]);
  // 扩展区汉字（𠀀 U+20000、𪚥 U+2A6A5）同样是代理对。
  assert.deepEqual(dedupeLines(["𠀀𪚥𠀀𪚥", "𠀀𪚥𠀀𪚥"]), ["𠀀𪚥𠀀𪚥", "𠀀𪚥𠀀𪚥"]);
});

test("八个字素以上的重复行照常去重，emoji 也按字素数门槛", () => {
  const eightEmoji = "😂".repeat(8);
  assert.deepEqual(dedupeLines([eightEmoji, eightEmoji]), [eightEmoji]);
  const sevenEmoji = "😂".repeat(7);
  assert.deepEqual(dedupeLines([sevenEmoji, sevenEmoji]), [sevenEmoji, sevenEmoji]);
});

test("字素计数：组合成一个字的 emoji 序列只算 1", () => {
  assert.equal(graphemeLength("哈哈哈哈"), 4);
  assert.equal(graphemeLength("😂😂😂😂"), 4);
  assert.equal(graphemeLength("𠀀𪚥"), 2);
  assert.equal(graphemeLength("👍🏽"), 1); // 肤色
  assert.equal(graphemeLength("👨‍👩‍👧"), 1); // ZWJ 家庭
  assert.equal(graphemeLength("❤️"), 1); // 变体选择符
  assert.equal(graphemeLength("🇨🇳🇺🇸"), 2); // 两面国旗
  assert.equal(graphemeLength("1️⃣"), 1); // 键帽
  assert.equal(graphemeLength("é"), 1); // e + 组合重音
});

// ---------------------------------------------------------------------------
// bug F（已修）：两关键帧之间的前进量超过模板搜索范围（视口 − 360）时，estimateShift
// 返回的是垃圾位移。以前只有 conf < 0.5 才拦，0.5–0.93 的垃圾值被当成正常滚动或回弹，零告警。
// 现在 conf < MATCH_CONF_MIN（0.85，PLAN.md 原文的数）走 0.95 屏保守推进并告警；
// 0.85–0.90 只告警、位置照用（这一档和真实匹配分不开，见 src/stitcher.js 的注释）。
// ---------------------------------------------------------------------------

test("前进量超出搜索范围时，stitch 告警并走 0.95 屏保守推进，不静默跳过或错贴", () => {
  // 视口 400 时可测范围只有 40px：前进 100（还有 300 行重叠）、前进 800（零重叠）都测不了。
  for (const tops of [[0, 100], [0, 800]]) {
    const result = stitchTops(tops);
    assert.equal(result.warnings.length, 1, `tops=${tops}`);
    assert.match(result.warnings[0], /关键帧 1 .*保守推进/);
    assert.deepEqual(result.offsets, [0, Math.round(VIEW * 0.95)], `tops=${tops}`);
    assert.equal(result.skipped, 0);
  }
});

test("搜索范围外的垃圾匹配置信度低于 MATCH_CONF_MIN，且位移不等于真实前进量", () => {
  for (const advance of [100, 800]) {
    const estimate = estimateShift(
      toGray(screenAt(0), WIDTH, VIEW),
      toGray(screenAt(advance), WIDTH, VIEW),
      WIDTH,
      VIEW,
    );
    assert.notEqual(estimate.dy, advance);
    assert.ok(estimate.conf < MATCH_CONF_MIN, `advance=${advance} conf=${estimate.conf}`);
  }
});

test("现状记录：置信度落在 0.87 以上的错配不告警、位置照用（周期纹理混叠，和真实匹配分不开）", () => {
  // 视口 1080 时可测范围 720px；真实前进 800 超出范围，这张合成纹理约每 613px 近似重复一次，
  // 匹配落在 187px 处、conf 约 0.877。只告警的线是 0.87（CC 实测：正常帧对最低 0.886，
  // 降画质后见过 0.883，线放 0.88 以上就开始误报），所以这一例静默。已知残留，记在 PLAN.md。
  const view = 1080;
  const result = stitchTops([0, 800], view);
  assert.deepEqual(result.warnings, []);
  assert.ok(result.offsets[1] !== 800 && result.offsets[1] > 0, `offsets=${result.offsets}`);
});

test("低于 0.85 那一档照旧：保守推进 0.95 屏并告警", () => {
  // 视口 1080、真实前进 1400：混叠落在 175px，conf 约 0.76，低于 0.85。
  const view = 1080;
  const result = stitchTops([0, 1400], view);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /保守推进/);
  assert.deepEqual(result.offsets, [0, Math.round(view * 0.95)]);
});

test("搜索范围内的真实匹配置信度不受新门槛影响：前进 0~可测上限全部精确且零告警", () => {
  const view = 1080;
  for (const advance of [0, 25, 300, maxMeasurableAdvance(view)]) {
    const result = stitchTops([0, advance], view);
    assert.deepEqual(result.warnings, [], `advance=${advance}`);
    assert.deepEqual(result.offsets, advance > 0 ? [0, advance] : [0], `advance=${advance}`);
  }
});

test("pickKeyframes：滚动区矮于约 1020px 时关键帧间距收紧到可测范围之内", () => {
  const steps = Array.from({ length: 60 }, () => ({ dy: 25, conf: 1 }));
  for (const view of [800, 880, 912]) {
    const { keep, tooFar } = pickKeyframes(steps, view);
    const gaps = keep.slice(1).map((frame, index) => (frame - keep[index]) * 25);
    assert.equal(tooFar, 0);
    assert.ok(
      gaps.every(gap => gap <= maxMeasurableAdvance(view)),
      `view=${view} gaps=${gaps} 上限=${maxMeasurableAdvance(view)}`,
    );
  }
});

test("pickKeyframes：滚动区够高时（已验收基线 1368px）选帧与原来的 0.6×视高 完全一样", () => {
  const steps = Array.from({ length: 108 }, (_, index) => ({ dy: 20 + (index % 7) * 9, conf: 1 }));
  const view = 1368;
  const { keep } = pickKeyframes(steps, view);
  // 原规则：累积位移一超过 0.6×视高 就选它的前一帧。
  const expected = [0];
  let cum = 0;
  const cums = [0, ...steps.map(step => (cum += step.dy))];
  let last = 0;
  for (let k = 1; k < cums.length; k++) {
    if (cums[k] - cums[last] > view * 0.6) {
      expected.push(k - 1);
      last = k - 1;
    }
  }
  if (cums.length - 1 > expected.at(-1)) expected.push(cums.length - 1);
  assert.deepEqual(keep, expected);
});

test("pickKeyframes：单步超出可测范围（视高 − 360）即计入 tooFar，不必等到超过一整屏", () => {
  const view = 1368;
  const steps = [{ dy: 30, conf: 1 }, { dy: maxMeasurableAdvance(view) + 50, conf: 1 }, { dy: 30, conf: 1 }];
  assert.equal(pickKeyframes(steps, view).tooFar, 1);
});

// ---------------------------------------------------------------------------
// 第二轮 5：拼接路径的告警写成人能看懂的话：长图大约哪一段、可能缺了还是重了、建议怎么办，
// 置信度数字放在括号里留给排查。
// ---------------------------------------------------------------------------

test("低置信度接缝的告警说清长图哪一段、可能缺或重、建议慢一点重录，数字放括号里", () => {
  // 视口 1080、真实前进 1400：接缝贴在 1026px，长图共 2106px，约 49%，第 1 屏附近。
  const [warning] = stitchTops([0, 1400], 1080).warnings;

  assert.match(warning, /^长图从上往下约 49% 处（第 1 屏附近），这里滑动过快/);
  assert.match(warning, /可能缺了一段，也可能重复了一段/);
  assert.match(warning, /建议这一段慢一点重录/);
  assert.match(warning, /（排查用：关键帧 1 与前帧匹配置信度仅 0\.76，低于 0\.85，已按 0\.95 屏保守推进）$/);
});

test("疑似页面跳转的告警单独说「画面整个换了」，并提示没切页面就慢一点重录", () => {
  const blank = new Uint8Array(WIDTH * VIEW * 4).fill(255);
  const result = stitch([screenAt(0), blank], [0, 1], WIDTH, VIEW);

  assert.match(result.warnings[0], /画面整个换了/);
  assert.match(result.warnings[0], /如果录屏时没有切换页面，建议这一段慢一点重录/);
  assert.match(result.warnings[0], /疑似页面跳转/);
});

test("关键帧间距超出可测范围的告警列出长图里的几处位置", () => {
  const keyframes = pickKeyframes([{ dy: 150, conf: 1 }, { dy: 150, conf: 1 }], 100);
  const warning = tooFarWarning(keyframes, 100);

  assert.equal(
    warning,
    "长图从上往下约 38%（第 2 屏附近）、约 75%（第 4 屏附近）处滑动过快，" +
      "前后两帧隔得太远、对不齐，这几处可能缺了一段。建议这几段慢一点重录。" +
      "（排查用：相邻关键帧间距超出位移可测范围，共 2 处）",
  );
  assert.equal(tooFarWarning(pickKeyframes([], 100), 100), "");
});

// ---------------------------------------------------------------------------
// 第二轮 7：F 的测试原来全是无噪声的合成纹理。这一组给每帧叠一层逐帧独立的噪声
// （三个均匀分布相加，近似正态；amplitude 16 时标准差约 8 个灰度级），固定种子，结果可复现。
// ---------------------------------------------------------------------------

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function noisyScreenAt(top, height, amplitude, seed) {
  const random = seededRandom(seed);
  const rgba = screenAt(top, height);
  for (let p = 0; p < rgba.length; p += 4) {
    const noise = Math.round((random() + random() + random() - 1.5) * amplitude);
    const value = Math.max(0, Math.min(255, rgba[p] + noise));
    rgba[p] = value;
    rgba[p + 1] = value;
    rgba[p + 2] = value;
  }
  return rgba;
}

function stitchNoisy(tops, height, amplitude) {
  const frames = tops.map((top, index) => noisyScreenAt(top, height, amplitude, index + 1));
  return stitch(frames, frames.map((_, index) => index), WIDTH, height);
}

test("带噪声（标准差约 4、6 个灰度级，测对时置信度约 0.93、0.89）：前进 0~可测上限照旧逐像素精确、零告警", () => {
  // 这两档的置信度落在 CC 实测的正常真实帧对范围里（0.886–0.994）。
  for (const amplitude of [8, 12]) {
    for (const [view, advances] of [[VIEW, [0, 25, 40]], [1080, [0, 25, 300, 720]]]) {
      for (const advance of advances) {
        const result = stitchNoisy([0, advance], view, amplitude);
        const label = `amplitude=${amplitude} view=${view} advance=${advance}`;
        assert.deepEqual(result.warnings, [], label);
        assert.deepEqual(result.offsets, advance > 0 ? [0, advance] : [0], label);
      }
    }
  }
});

test("带噪声时超出可测范围的猛滑仍跌破 0.85、保守推进并告警", () => {
  const result = stitchNoisy([0, 1400], 1080, 16);

  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /慢一点重录/);
  assert.deepEqual(result.offsets, [0, Math.round(1080 * 0.95)]);
});

test("现状记录：噪声标准差约 8 个灰度级时，测对的位移置信度约 0.86，落进 0.85–0.87 只告警一档（位置照用）", () => {
  // 比真实正常帧对最低的 0.886 还低，是合成噪声比真实录屏狠；位置没被改，只是多一条告警。
  const result = stitchNoisy([0, 300], 1080, 16);

  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /位置照用/);
  assert.deepEqual(result.offsets, [0, 300]);
});

test("现状记录：噪声大到标准差约 12 个灰度级时，测对的位移置信度也只有约 0.79，被当成测错", () => {
  // 置信度 = 1 − SAD /（64 × 面积）：两帧各自独立的噪声本身就贡献 SAD，噪声越大 conf 越低。
  // 这一档会把本来对的位移换成 0.95 屏保守推进（误报 + 位置错）。CC 实测真实帧对最低 0.886，
  // 抽帧画质降一档出现 0.883，离这里还有距离；记为残留（PLAN.md）。
  const result = stitchNoisy([0, 300], 1080, 24);

  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /匹配置信度仅 0\.7\d/);
  assert.deepEqual(result.offsets, [0, Math.round(1080 * 0.95)]);
});

test("0.85–0.87 只告警、位置照用：带轻噪声的混叠错配（conf 约 0.86）位置不改，但会告警", () => {
  // 前进 800 超出可测范围，无噪声时混叠错配 conf 约 0.877；叠一层标准差约 4 的噪声后约 0.86，
  // 正好落进只告警的一档。位移照用测得的 188px（错的），只多一条告警。
  const result = stitchNoisy([0, 800], 1080, 8);

  assert.deepEqual(result.offsets, [0, 188]);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /这里可能滑动过快.*这一段可能缺内容.*慢一点重录/);
  assert.match(result.warnings[0], /（排查用：关键帧 1 与前帧匹配置信度 0\.86，在 0\.85–0\.87 之间，位置照用）$/);
});
