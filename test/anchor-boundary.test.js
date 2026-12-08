// 文本锚点路径（M3，安卓默认）的拼接边界测试：输入全部是手搓的 OCR 文字行，
// 不依赖真实截图或 ML Kit。关注三类悄悄发生的错误：拼丢、拼重、顺序错。
//
// PR #1 钉住的疑似 bug 里 A、C、D 已修，对应测试改成断言正确行为；
// B 有意不修（只告警），期望行为仍是 todo，现状用标了「现状记录」的测试断言。
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  ANCHOR_CONFIG,
  analyzeAnchorFrames,
  estimateShift,
  findFixedBands,
  prepareWechatMessages,
  renderPlain,
} = require("../src/anchor-utils");

function line(text, y, x = 40, w = 400, h = 30) {
  return { text, x, y, w, h };
}

/** 把每帧的行数组变成 analyzeAnchorFrames 的输入，frameIndex 按帧序号填。 */
function framesOf(...frameLines) {
  return frameLines.map((lines, frameIndex) => ({
    name: `f${frameIndex}`,
    lines: lines.map(item => ({ ...item, frameIndex })),
  }));
}

// 一份 30 行的「聊天记录」，行距 55px，可视区 y∈[80,1200)。每行文本唯一且够长，可做锚点。
const DOC = Array.from(
  { length: 30 },
  (_, index) => `第${String(index).padStart(2, "0")}条消息内容足够长`,
);

/** 屏幕顶部滚到全局 top 时，这一帧能看到的行（局部 y）。 */
function screenAt(top) {
  const lines = [];
  DOC.forEach((text, index) => {
    const y = 100 + index * 55 - top;
    if (y >= 80 && y < 1200) lines.push(line(text, y));
  });
  return lines;
}

function texts(result) {
  return result.uniqueLines.map(item => item.text);
}

test("锚点主线：连续三帧正常滚动拼出全文，不丢不重、顺序正确", () => {
  const result = analyzeAnchorFrames(framesOf(screenAt(0), screenAt(400), screenAt(800)));

  assert.deepEqual(texts(result), DOC);
  assert.deepEqual(result.shifts.map(shift => shift.shift), [400, 400]);
  assert.deepEqual(result.anchorWarnings, []);
});

test("完全重叠（用户停住没滚）：位移为 0 且可靠，同一屏只输出一次", () => {
  const result = analyzeAnchorFrames(
    framesOf(screenAt(0), screenAt(0), screenAt(400), screenAt(800)),
  );

  assert.equal(result.shifts[0].shift, 0);
  assert.ok(result.shifts[0].total >= ANCHOR_CONFIG.minAnchor);
  assert.deepEqual(result.anchorWarnings, []);
  assert.deepEqual(texts(result), DOC);
});

test("往回滚（后一帧比前一帧靠上）：负位移照样定位，内容不重复、顺序不乱", () => {
  const result = analyzeAnchorFrames(
    framesOf(screenAt(0), screenAt(500), screenAt(300), screenAt(800)),
  );

  assert.deepEqual(result.shifts.map(shift => shift.shift), [500, -200, 500]);
  assert.deepEqual(result.anchorWarnings, []);
  assert.deepEqual(texts(result), DOC);
});

test("只重叠一行：单个锚点不可采信，必须带告警，而且重叠行不会被当成可靠去重", () => {
  const frames = framesOf(
    [line("第一句话说得很长很长", 100), line("第二句话说得很长很长", 215), line("第三句话说得很长很长", 337)],
    [line("第三句话说得很长很长", 124), line("第四句话说得很长很长", 251), line("第五句话说得很长很长", 368)],
    [line("第五句话说得很长很长", 146), line("第六句话说得很长很长", 273), line("第七句话说得很长很长", 391)],
  );
  const result = analyzeAnchorFrames(frames);

  assert.equal(result.fixedBands.size, 0);
  assert.equal(result.anchorWarnings.length, 2);
  for (const warning of result.anchorWarnings) {
    assert.match(warning.reasons.join(""), /精确锚点仅 1 个/);
  }
  // 位移取自那一个锚点（213 / 222），所以顺序是对的；
  // 但路径不可靠时不做跨帧去重，那一行会出现两次（拼重），只靠告警提醒用户。
  assert.deepEqual(result.shifts.map(shift => shift.shift), [213, 222]);
  assert.deepEqual(texts(result), [
    "第一句话说得很长很长",
    "第二句话说得很长很长",
    "第三句话说得很长很长",
    "第三句话说得很长很长",
    "第四句话说得很长很长",
    "第五句话说得很长很长",
    "第五句话说得很长很长",
    "第六句话说得很长很长",
    "第七句话说得很长很长",
  ]);
});

test("零重叠且文本互不相似：位移按 0 处理但明确告警「无共同文本」", () => {
  const frames = framesOf(
    [line("今天下午三点开会讨论", 100), line("记得带上上周的报表", 213), line("会议室在八楼东侧", 330)],
    [line("晚上一起去吃火锅吧", 140), line("我订了七点的位子", 252), line("不见不散啊朋友们", 371)],
  );
  const result = analyzeAnchorFrames(frames);

  assert.equal(result.shifts[0].shift, 0);
  assert.equal(result.shifts[0].total, 0);
  assert.deepEqual(result.anchorWarnings.map(warning => warning.reasons), [
    ["无共同文本（锚点 0，明确无重叠）"],
  ]);
});

test("连续三条一模一样的短消息「好的」：既不合并也不重复", () => {
  const screen = [
    line("我们明天几点出发呢", 100),
    line("好的", 200, 40, 60),
    line("好的", 260, 40, 60),
    line("好的", 320, 40, 60),
    line("那就八点在门口见吧", 400),
    line("记得带上雨伞和水壶", 500),
  ];
  const scrolled = screen.map(item => ({ ...item, y: item.y - 50 }));
  const result = analyzeAnchorFrames(framesOf(screen, scrolled));

  assert.deepEqual(result.anchorWarnings, []);
  assert.deepEqual(texts(result), [
    "我们明天几点出发呢",
    "好的",
    "好的",
    "好的",
    "那就八点在门口见吧",
    "记得带上雨伞和水壶",
  ]);
});

test("连续三条一模一样的长消息：不当锚点（不唯一），也不被跨帧去重合并成一条", () => {
  const screen = [
    line("收到收到我马上处理", 100),
    line("收到收到我马上处理", 180),
    line("收到收到我马上处理", 260),
    line("这是另外一条消息甲", 340),
    line("这是另外一条消息乙", 420),
    line("这是另外一条消息丙", 500),
  ];
  const scrolled = screen.map(item => ({ ...item, y: item.y - 60 }));
  const result = analyzeAnchorFrames(framesOf(screen, scrolled));

  // 只有三条不重复的消息能做锚点。
  assert.equal(result.shifts[0].exactTotal, 3);
  assert.equal(result.shifts[0].shift, 60);
  assert.deepEqual(texts(result), [
    "收到收到我马上处理",
    "收到收到我马上处理",
    "收到收到我马上处理",
    "这是另外一条消息甲",
    "这是另外一条消息乙",
    "这是另外一条消息丙",
  ]);
});

test("重叠区一字识别不一致（已/己）：长行靠模糊锚点认出同一行，位移不被带偏", () => {
  const previous = [
    line("我已经到了你家楼下门口", 100),
    line("你先上来坐一下喝杯茶", 220),
    line("门没有锁直接推开就行", 340),
    line("顺便帮我带一包烟上来", 460),
  ];
  const current = [
    line("我己经到了你家楼下门口", 40),
    line("你先上来坐一下喝杯茶", 160),
    line("门没有锁直接推开就行", 280),
    line("顺便帮我带一包烟上来", 400),
  ];
  const estimate = estimateShift(previous, current, new Set());

  assert.equal(estimate.shift, 60);
  assert.equal(estimate.exactTotal, 3);
  assert.equal(estimate.fuzzyAccepted, 1);
  assert.equal(estimate.votes, 4);
});

test("短行（7 字）一字不一致达不到模糊阈值，但有精确锚点时仍按位置去重成一行", () => {
  const frames = framesOf(
    [line("我已经到楼下了", 100), line("你先上来坐一下", 200), line("门没有锁的哦", 300), line("顺便带包烟来", 400)],
    [line("我己经到楼下了", 40), line("你先上来坐一下", 140), line("门没有锁的哦", 240), line("顺便带包烟来", 340)],
  );
  const result = analyzeAnchorFrames(frames);

  assert.equal(result.shifts[0].fuzzyCandidates, 0);
  assert.equal(result.shifts[0].shift, 60);
  assert.deepEqual(texts(result), ["我已经到楼下了", "你先上来坐一下", "门没有锁的哦", "顺便带包烟来"]);
});

test("整屏刷同一句话：找不到唯一锚点时不锚到错误位置，而是告警", () => {
  const flood = top => Array.from(
    { length: 8 },
    (_, index) => line("哈哈哈哈哈哈哈哈", top + index * 80),
  );
  const result = analyzeAnchorFrames(framesOf(flood(100), flood(60)));

  assert.equal(result.shifts[0].shift, 0);
  assert.equal(result.shifts[0].total, 0);
  assert.equal(result.anchorWarnings.length, 1);
  // 位移按 0 处理、又不做跨帧去重，所以 8 行变 16 行（拼重）；靠上面的告警让用户改走拼接重试。
  assert.equal(result.uniqueLines.length, 16);
});

test("刷屏中夹着三条唯一的行：靠唯一行定位，重复行不参与投票", () => {
  const screen = top => [
    ...Array.from({ length: 5 }, (_, index) => line("哈哈哈哈哈哈哈哈", top + index * 80)),
    line("这一句是唯一的甲", top + 420),
    line("这一句是唯一的乙", top + 510),
    line("这一句是唯一的丙", top + 600),
  ];
  const estimate = estimateShift(screen(100), screen(60), new Set());

  assert.equal(estimate.shift, 40);
  assert.equal(estimate.exactTotal, 3);
  assert.equal(estimate.votes, 3);
});

test("同一锚点文本在新帧出现多次（新刷屏滚进来）时，投票分散必须告警而不是悄悄采信", () => {
  const previous = [line("刷屏刷屏刷屏刷屏", 1000)];
  const current = [
    line("刷屏刷屏刷屏刷屏", 600),
    line("刷屏刷屏刷屏刷屏", 700),
    line("刷屏刷屏刷屏刷屏", 800),
    line("刷屏刷屏刷屏刷屏", 900),
  ];
  const result = analyzeAnchorFrames(framesOf(previous, current));

  assert.equal(result.shifts[0].total, 4);
  assert.equal(result.shifts[0].votes, 1);
  assert.match(result.anchorWarnings[0].reasons.join(""), /位移投票分散/);
});

test("帧数少于 2 时明确报错，不静默返回空结果", () => {
  assert.throws(() => analyzeAnchorFrames([]), /至少需要 2 帧/);
  assert.throws(() => analyzeAnchorFrames(framesOf(screenAt(0))), /至少需要 2 帧/);
});

test("固定 UI 判定：5 帧里 4 帧同一 20px 带有字才算固定，3 帧不算", () => {
  const withBand = count => Array.from({ length: 5 }, (_, index) => ({
    lines: index < count ? [line("任意", 100 + index * 3)] : [],
  }));

  assert.equal(findFixedBands(withBand(4)).has(5), true);
  assert.equal(findFixedBands(withBand(3)).has(5), false);
});

// ---------------------------------------------------------------------------
// bug A：中间夹一帧 OCR 全空（或只有极短碎字），以前按位移 0 叠回前一帧（顺序错 + 拼重）。
// 现在跳过它，让前后两帧直接互算，并告警「中间有 N 帧没识别到内容，已跳过」。
// ---------------------------------------------------------------------------

function emptyMiddleFrames() {
  return framesOf(screenAt(0), [], screenAt(800));
}

test("中间一帧识别全空时，应跳过它、用前后两帧互相定位，输出与原文一致", () => {
  const result = analyzeAnchorFrames(emptyMiddleFrames());
  assert.deepEqual(texts(result), DOC);
  assert.equal(result.cumulativeShift, 800);
  assert.equal(result.skippedFrameCount, 1);
});

test("跳过空帧时只给一条告警，写明跳过了几帧，不再说「明确无重叠」", () => {
  const result = analyzeAnchorFrames(emptyMiddleFrames());

  assert.equal(result.anchorWarnings.length, 1);
  const [warning] = result.anchorWarnings;
  assert.equal(warning.pair, "f0→f2");
  assert.match(warning.reasons.join(""), /中间有 1 帧没识别到内容/);
  assert.match(warning.reasons.join(""), /已跳过/);
  assert.doesNotMatch(warning.reasons.join(""), /明确无重叠/);
  assert.equal(result.anchorPassedCount, 1);
});

test("连续两帧只有极短碎字也算没内容，一并跳过", () => {
  const noise = [line("嗯", 300), line("1/2", 600)];
  const result = analyzeAnchorFrames(framesOf(screenAt(0), noise, noise, screenAt(700)));

  // 第二轮 3 起跳过帧里的短文字按估计位置留下（宁可多不可少），正文顺序不变。
  assert.deepEqual(texts(result).filter(text => DOC.includes(text)), DOC);
  assert.deepEqual(texts(result).filter(text => !DOC.includes(text)), ["嗯", "嗯", "1/2", "1/2"]);
  assert.equal(result.cumulativeShift, 700);
  assert.match(result.anchorWarnings[0].reasons.join(""), /中间有 2 帧没识别到内容/);
});

// ---------------------------------------------------------------------------
// 第二轮 4：「画面没动」和「没识别到文字」分开判断。停着不动的帧以前被统计成固定界面
// （每条正文都「每帧同一位置」），于是整屏正文被当成标题栏：要么删掉，要么报成「没识别到内容」。
// ---------------------------------------------------------------------------

test("10 帧里 8 帧停着不动：不报「没识别到内容」，正文一行不少", () => {
  const tops = [0, 0, 0, 0, 0, 0, 0, 0, 400, 800];
  const result = analyzeAnchorFrames(framesOf(...tops.map(screenAt)));

  assert.deepEqual(texts(result), DOC);
  assert.equal(result.skippedFrameCount, 0);
  assert.equal(result.stillFrameCount, 7);
  assert.deepEqual(result.anchorWarnings, []);
});

// 第三轮 2：同一画面两次识别会差一两个字、框抖一两个像素，也要认成「画面没动」。
function jittered(lines, seed) {
  return lines.map((item, index) => {
    const wobble = ((index + seed) % 3) - 1;          // -1、0、1 像素轮换
    const text = index % 7 === seed % 7               // 每帧挑几行，错一两个字
      ? item.text.replace("消息", "消忌").replace("足够", "是够")
      : item.text;
    return { ...item, text, x: item.x + wobble, y: item.y + 2 * wobble };
  });
}

test("同一画面两次识别有一两个字不同、坐标差一两个像素时，仍判为画面没动", () => {
  const still = Array.from({ length: 7 }, (_, seed) => jittered(screenAt(0), seed));
  const result = analyzeAnchorFrames(framesOf(screenAt(0), ...still, screenAt(400), screenAt(800)));

  assert.equal(result.stillFrameCount, 7);
  assert.equal(result.skippedFrameCount, 0);
  // 停着的几帧位移按 0 记，抖动不累积成漂移；一两个字的识别差异由多帧共识去掉。
  assert.deepEqual(texts(result), DOC);
  assert.doesNotMatch(result.anchorWarnings.map(warning => warning.reasons.join("")).join(""), /没识别到内容/);
});

test("慢慢滑（每帧 15px）不算画面没动；只有标题栏对得上的滚动帧也不算", () => {
  const title = line("聊天标题栏文字", 20);
  const slow = analyzeAnchorFrames(framesOf(...[0, 15, 30, 45].map(screenAt)));
  const withTitle = analyzeAnchorFrames(framesOf(...[0, 300, 600].map(top => [title, ...screenAt(top)])));

  assert.equal(slow.stillFrameCount, 0);
  assert.equal(withTitle.stillFrameCount, 0);
});

test("整段录屏都停着不动：输出这一屏的全部正文，不当成固定界面", () => {
  const result = analyzeAnchorFrames(framesOf(screenAt(0), screenAt(0), screenAt(0)));

  assert.deepEqual(texts(result), DOC.slice(0, 20));
  assert.deepEqual(result.anchorWarnings, []);
});

test("帧数不足的提示把「画面没动」的帧单独说出来", () => {
  const title = line("聊天标题栏文字", 20);
  const tops = [0, 0, 0, 200, 400, 600, 800, 1000];
  const result = analyzeAnchorFrames(framesOf(...tops.map(top => [title, ...screenAt(top)])));

  assert.match(result.layoutWarnings[0], /画面不同的只有 6 帧（共 8 帧，其余 2 帧画面没动）/);
  assert.doesNotMatch(result.anchorWarnings.map(warning => warning.reasons.join("")).join(""), /没识别到内容/);
});

test("全部帧都没识别到文字时，告警里的帧名从第一帧到最后一帧", () => {
  const result = analyzeAnchorFrames(framesOf([], [], []));

  assert.equal(result.anchorWarnings.length, 1);
  assert.equal(result.anchorWarnings[0].pair, "f0…f2");
  assert.match(result.anchorWarnings[0].reasons.join(""), /全部有 3 帧没识别到内容/);
});

// ---------------------------------------------------------------------------
// 第二轮 3：被跳过的空帧或碎字帧里，它自己带的短消息（「好的」「嗯嗯」）不能整帧丢掉。
// 前后互算可信时按位移中点（多帧等分）放；放不准（开头、末尾、互算不可信）就放在跳过处并写明位置是估的。
// ---------------------------------------------------------------------------

function short(text, y) {
  return line(text, y, 40, 80);
}

test("中间跳过的一帧里的短消息按前后两帧位移的中点放入，并在告警里说明", () => {
  // 前后两帧互算位移 800，中点 400：局部 y=500 的「好的」落到全局 900，在第 14、15 条之间。
  const result = analyzeAnchorFrames(framesOf(screenAt(0), [short("好的", 500)], screenAt(800)));

  const output = texts(result);
  assert.deepEqual(output.filter(text => DOC.includes(text)), DOC);
  assert.equal(output.indexOf("好的"), output.indexOf(DOC[14]) + 1);
  assert.match(result.anchorWarnings[0].reasons.join(""), /1 行短文字按前后两帧位移的中点放入/);
});

test("开头跳过的帧里的短消息放在跳过处，告警写明这几行位置是估的", () => {
  const result = analyzeAnchorFrames(framesOf([short("嗯嗯", 90)], screenAt(0), screenAt(400)));

  assert.deepEqual(texts(result), ["嗯嗯", ...DOC.slice(0, 28)]);
  assert.match(result.anchorWarnings[0].reasons.join(""), /开头有 1 帧/);
  assert.match(result.anchorWarnings[0].reasons.join(""), /这 1 行位置是估的/);
});

test("末尾跳过的帧里的短消息也留下，位置按最后一帧估", () => {
  const result = analyzeAnchorFrames(framesOf(screenAt(0), screenAt(400), [short("好的", 1190)]));

  assert.equal(texts(result).at(-1), "好的");
  assert.match(result.anchorWarnings[0].reasons.join(""), /末尾有 1 帧.*这 1 行位置是估的/);
});

test("跨过空帧的互算不可信时，短消息放在跳过处并写明位置是估的", () => {
  const result = analyzeAnchorFrames(framesOf(screenAt(0), [short("好的", 500)], screenAt(1300)));

  assert.ok(texts(result).includes("好的"));
  assert.match(result.anchorWarnings[0].reasons.join(""), /这 1 行位置是估的/);
});

test("帧数不足 8 帧时，跳过帧里落在疑似固定带上的短消息也照常留住（第三轮 3）", () => {
  // 三帧都有标题栏（y=20），所以 y≈20 那条横带是疑似固定带；帧数不足 8 帧，固定界面本来就不删。
  const title = line("聊天标题栏文字", 20);
  const result = analyzeAnchorFrames(framesOf(
    [title, ...screenAt(0)],
    [title, short("嗯嗯", 25)],
    [title, ...screenAt(800)],
  ));

  assert.ok(result.layoutWarnings.length > 0);
  assert.ok(texts(result).includes("嗯嗯"), JSON.stringify(texts(result)));
});

test("帧数够 8 帧时，跳过帧里落在固定带上的字照常当固定界面删掉", () => {
  const title = line("聊天标题栏文字", 20);
  const frames = [0, 100, 200, 300].map(top => [title, ...screenAt(top)]);
  const result = analyzeAnchorFrames(framesOf(
    ...frames,
    [title, short("嗯嗯", 25)],
    ...[500, 600, 700].map(top => [title, ...screenAt(top)]),
  ));

  assert.deepEqual(result.layoutWarnings, []);
  assert.ok(!texts(result).includes("嗯嗯"));
  assert.ok(!texts(result).includes("聊天标题栏文字"));
});

test("跳过帧里的短消息和前后帧已有的同一条消息重合时只出现一次", () => {
  // 「好的」在全局 900：第一帧局部 900、最后一帧局部 100 都看得到，中间那帧只识别出它。
  const result = analyzeAnchorFrames(framesOf(
    [...screenAt(0), short("好的", 900)],
    [short("好的", 500)],
    [...screenAt(800), short("好的", 100)],
  ));

  assert.equal(texts(result).filter(text => text === "好的").length, 1);
  assert.deepEqual(texts(result).filter(text => DOC.includes(text)), DOC);
});

test("估计位置放入的短消息不会因为框碰巧重叠被别的正文行吞掉", () => {
  // 和正文同宽的框：估出的位置正好压在第 08 条上，也必须留下。
  const result = analyzeAnchorFrames(framesOf(screenAt(0), [line("嗯", 133)], screenAt(800)));

  assert.ok(texts(result).includes("嗯"));
  assert.deepEqual(texts(result).filter(text => DOC.includes(text)), DOC);
});

test("开头或末尾的空帧也跳过并告警，正文不受影响", () => {
  const result = analyzeAnchorFrames(framesOf([], screenAt(0), screenAt(400), screenAt(800), []));

  assert.deepEqual(texts(result), DOC);
  assert.deepEqual(result.shifts.map(shift => shift.shift), [0, 400, 400, 0]);
  const reasons = result.anchorWarnings.map(warning => warning.reasons.join(""));
  assert.equal(reasons.length, 2);
  assert.match(reasons[0], /开头有 1 帧没识别到内容/);
  assert.match(reasons[1], /末尾有 1 帧没识别到内容/);
  assert.equal(result.anchorPassedCount, 2);
});

test("跨过空帧的互算测不出共同文本时，仍报无重叠，并带上跳过的帧数", () => {
  const result = analyzeAnchorFrames(framesOf(screenAt(0), [], screenAt(1300)));

  const reasons = result.anchorWarnings[0].reasons.join("");
  assert.match(reasons, /中间有 1 帧没识别到内容/);
  assert.match(reasons, /无共同文本/);
  assert.equal(result.anchorPassedCount, 0);
});

// ---------------------------------------------------------------------------
// 疑似 bug B：两帧零重叠，但行是「同模板只差一个字」时，模糊锚点独立救援出一个假位移，
// 第二帧的行被当成同一位置的重影去重掉（拼丢）。
// 不修：触发面很窄（CC 按评论区形状随机跑 2 万次 0 次），而收紧救援门禁会让真实重叠
// 但 OCR 有错字的帧对失去定位。改为：走了救援路径并按它删了行时，告警一次。
// 下面的 todo 保留，记录「理想上六行都该保留」。
// ---------------------------------------------------------------------------

function templatedZeroOverlapFrames() {
  return framesOf(
    [
      line("用户甲回复了你的评论一", 100),
      line("用户乙回复了你的评论二", 210),
      line("用户丙回复了你的评论三", 320),
    ],
    [
      line("用户丁回复了你的评论一", 130),
      line("用户戊回复了你的评论二", 240),
      line("用户己回复了你的评论三", 350),
    ],
  );
}

test(
  "零重叠的两帧即使文本很像，也应告警且六行全部保留",
  { todo: "疑似 bug B（有意不修，只告警）：fuzzy-only 救援在零重叠时接受了模板化文本的假锚点" },
  () => {
    const result = analyzeAnchorFrames(templatedZeroOverlapFrames());
    assert.ok(result.dedupeWarnings.length > 0);
    assert.equal(result.uniqueLines.length, 6);
  },
);

test("现状记录（疑似 bug B，不修）：模糊救援给出 -30 的假位移，第二帧三行被去重吞掉，但会告警", () => {
  const result = analyzeAnchorFrames(templatedZeroOverlapFrames());
  const [shift] = result.shifts;

  assert.equal(shift.exactTotal, 0);
  assert.equal(shift.fuzzyRescue, true);
  assert.equal(shift.fuzzyAccepted, 3);
  assert.equal(shift.shift, -30);
  assert.deepEqual(result.anchorWarnings, []);
  assert.equal(result.dedupeWarnings.length, 1);
  assert.match(result.dedupeWarnings[0], /^f0→f1: /);
  assert.match(result.dedupeWarnings[0], /模糊锚点/);
  assert.match(result.dedupeWarnings[0], /去掉了 3 行/);
  assert.equal(result.dedupeStats.candidateGroups, 3);
  assert.deepEqual(texts(result), [
    "用户甲回复了你的评论一",
    "用户乙回复了你的评论二",
    "用户丙回复了你的评论三",
  ]);
});

test("正常重叠（精确锚点够用）时去重不触发救援告警", () => {
  const result = analyzeAnchorFrames(framesOf(screenAt(0), screenAt(400), screenAt(800)));
  assert.deepEqual(result.dedupeWarnings, []);
});

// ---------------------------------------------------------------------------
// bug C：帧数很少时（2 帧最容易），不同的两行碰巧落在同一个 20px 带，会被当成固定 UI。
// 修法：少于 ANCHOR_CONFIG.fixedMinFrames 帧时不删疑似固定带，只告警。
// ---------------------------------------------------------------------------

function twoFramesSharingOneBand() {
  const names = ["甲", "乙", "丙", "丁", "戊", "己"];
  const say = (index, y) => line(`第${names[index]}条消息的内容足够长`, y);
  const ys = [100, 200, 260, 330, 400];
  return framesOf(
    ys.map((y, index) => say(index, y)),
    // 往上滚 100px：乙移到 y=100，正好是甲原来所在的带；末尾滚进来一条己。
    [...ys.slice(1).map((y, index) => say(index + 1, y - 100)), say(5, 370)],
  );
}

test("两帧录屏里不同内容碰巧落在同一高度，不应被当成固定 UI 删掉", () => {
  const result = analyzeAnchorFrames(twoFramesSharingOneBand());
  assert.equal(result.uniqueLines[0].text, "第甲条消息的内容足够长");
  assert.equal(result.uniqueLines.length, 6);
});

test("帧数不够时疑似固定带不删，但给出告警（带帧数和带数）", () => {
  const result = analyzeAnchorFrames(twoFramesSharingOneBand());

  assert.equal(result.fixedBands.size, 0);
  assert.deepEqual([...result.candidateFixedBands], [5]);
  assert.equal(result.layoutWarnings.length, 1);
  assert.match(result.layoutWarnings[0], /只有 2 帧/);
  assert.match(result.layoutWarnings[0], new RegExp(`少于 ${ANCHOR_CONFIG.fixedMinFrames} 帧`));
  assert.equal(result.shifts[0].shift, 100);
});

function scrollingWithFixedTitle(frameCount) {
  const title = line("固定标题栏文字", 20);
  return framesOf(...Array.from({ length: frameCount }, (_, index) =>
    [title, ...screenAt(index * 200)]));
}

test("帧数够了照常删固定界面；少一帧就保留并告警", () => {
  const enough = analyzeAnchorFrames(scrollingWithFixedTitle(ANCHOR_CONFIG.fixedMinFrames));
  assert.deepEqual(enough.layoutWarnings, []);
  assert.ok(!texts(enough).includes("固定标题栏文字"));
  assert.ok(DOC.every(text => texts(enough).includes(text)));

  const tooFew = analyzeAnchorFrames(scrollingWithFixedTitle(ANCHOR_CONFIG.fixedMinFrames - 1));
  assert.equal(tooFew.layoutWarnings.length, 1);
  assert.ok(texts(tooFew).includes("固定标题栏文字"));
  // 疑似固定带仍不参与位移投票，位移照样测对。
  assert.ok(tooFew.shifts.every(shift => shift.shift === 200));
  assert.ok(DOC.slice(0, 20).every(text => texts(tooFew).includes(text)));
});

// ---------------------------------------------------------------------------
// bug D：时间戳只按居中位置判断，不按词面猜；左右对齐的气泡里正文是「7:30」要保留
// ---------------------------------------------------------------------------

function wechatLinesWithTimeReply() {
  const at = (text, x, y, w) => ({ text, x, y, w, h: 30, gy: y, frameIndex: 0 });
  return [
    at("几点在门口见呢", 40, 100, 300),
    at("7:30", 40, 200, 80),
    at("好的那就这样", 40, 300, 250),
    at("我先出门了啊", 600, 400, 200),
  ];
}

test("左右对齐的气泡里正文是「7:30」时应作为一条消息保留", () => {
  const prepared = prepareWechatMessages(wechatLinesWithTimeReply());
  assert.ok(prepared.groups.some(group => group.text === "7:30"));
});

test("居中的时间戳仍然去掉（既不左对齐也不右对齐）", () => {
  const at = (text, x, y, w) => ({ text, x, y, w, h: 30, gy: y, frameIndex: 0 });
  const prepared = prepareWechatMessages([
    at("昨天 12:34", 310, 50, 100),
    ...wechatLinesWithTimeReply(),
    at("马上到", 680, 500, 120),
  ]);
  assert.ok(!prepared.groups.some(group => group.text.includes("12:34")));
  assert.ok(prepared.groups.some(group => group.text === "7:30"));
});

test("锚点路径纯文本输出：空输入与单行输入不报错", () => {
  assert.equal(renderPlain([]), "");
  assert.equal(renderPlain([{ text: "只有一行", x: 0, gy: 0 }]), "只有一行");
});

// ---------------------------------------------------------------------------
// 第二轮 7：把「少于 8 帧不删固定界面」的门槛钉在字面数字上（不引用 ANCHOR_CONFIG），
// 改成 9 或 7 这两条都会红。
// ---------------------------------------------------------------------------

function framesWithTitle(count) {
  const title = line("聊天标题栏文字", 20);
  return framesOf(...Array.from({ length: count }, (_, index) => [title, ...screenAt(index * 100)]));
}

test("恰好 7 帧：疑似固定界面不删，给出「只有 7 帧，少于 8 帧」的提示", () => {
  const result = analyzeAnchorFrames(framesWithTitle(7));

  assert.ok(texts(result).includes("聊天标题栏文字"));
  assert.equal(result.layoutWarnings.length, 1);
  assert.match(result.layoutWarnings[0], /^只有 7 帧，少于 8 帧时分不清固定界面和正文/);
});

test("恰好 8 帧：固定界面照常删掉，不再提示帧数不足", () => {
  const result = analyzeAnchorFrames(framesWithTitle(8));

  assert.ok(!texts(result).includes("聊天标题栏文字"));
  assert.deepEqual(result.layoutWarnings, []);
  assert.deepEqual(texts(result), DOC);
});

// ---------------------------------------------------------------------------
// 第三轮 4：画面不同的帧不足 8 帧但总帧数很多（6 个位置各停 4 帧共 24 帧）时，
// 固定界面不删，标题栏、状态栏、输入框的字在每个滚动位置各出现一次。
// 屏幕纵坐标和文字都相同、在多个滚动位置重复出现的行只留一份；真重复发的消息纵坐标不同，不合并。
// ---------------------------------------------------------------------------

const UI_LINES = [
  line("聊天标题栏文字", 20),
  line("12:30", 2, 40, 60, 16),
  line("发送消息输入框", 1170),
];

/** 和 screenAt 一样，但可视区到 1150 为止，给底部输入框留位置；doc 可换。 */
function chatScreenAt(top, doc = DOC) {
  const lines = [];
  doc.forEach((text, index) => {
    const y = 100 + index * 55 - top;
    if (y >= 80 && y < 1150) lines.push(line(text, y));
  });
  return lines;
}

function sixPositionsHeldFourFrames(doc = DOC) {
  const tops = [0, 150, 300, 450, 600, 750].flatMap(top => [top, top, top, top]);
  return framesOf(...tops.map(top => [...UI_LINES, ...chatScreenAt(top, doc)]));
}

test("6 个位置各停 4 帧共 24 帧：界面字各只留一份，正文完整、顺序不变（第三轮 4）", () => {
  const result = analyzeAnchorFrames(sixPositionsHeldFourFrames());
  const out = texts(result);

  assert.equal(result.stillFrameCount, 18);
  assert.equal(result.layoutWarnings.length, 1);
  assert.match(result.layoutWarnings[0], /^画面不同的只有 6 帧（共 24 帧/);
  for (const text of UI_LINES.map(item => item.text)) {
    assert.equal(out.filter(item => item === text).length, 1, text);
  }
  assert.deepEqual(out.filter(text => DOC.includes(text)), DOC);
});

test("聊天里真的重复发的同一句话不会被当成界面字合并（第三轮 4）", () => {
  const doc = DOC.map((text, index) => (index === 3 || index === 9 ? "好的收到了谢谢" : text));
  const result = analyzeAnchorFrames(sixPositionsHeldFourFrames(doc));
  const out = texts(result);

  assert.equal(out.filter(text => text === "好的收到了谢谢").length, 2);
  assert.deepEqual(out.filter(text => doc.includes(text)), doc);
  assert.equal(out.filter(text => text === "聊天标题栏文字").length, 1);
});

test("逐帧滚动的 7 帧：标题栏在 7 个位置各出现一次，只留一份，正文不变（第三轮 4）", () => {
  const result = analyzeAnchorFrames(framesWithTitle(7));
  assert.equal(result.collapsedInterfaceLines, 6);
  assert.equal(texts(result).filter(text => text === "聊天标题栏文字").length, 1);
  assert.deepEqual(texts(result).filter(text => DOC.includes(text)), DOC);
});

// ---------------------------------------------------------------------------
// 合并前小补 1：界面字去重收紧。只看「纵坐标和文字相同、出现在两个以上滚动位置」会把
// 滚动后恰好落在同一屏幕高度的几条相同短消息（「好的」）合并掉，连左右不同发言人的也一样。
// 界面字的特征是每个滚动位置都在、横坐标也不变：加上这两个条件。
// ---------------------------------------------------------------------------

/**
 * 三帧，每帧滚 560px。三条不同的「好的」各只被拍到一次，且都落在屏幕 y=600：
 * 第一、三条在左（对方），第二条在右（我）。正文行距不等，帧间有足够的长句定位。
 */
function sameHeightShortReplies(replyXs = [40, 560, 40]) {
  const step = 560;
  const replyY = 600;
  const gaps = [70, 90, 110, 80, 100];
  const body = [];
  for (let index = 0, gy = 100; gy < 2 * step + 1150; gy += gaps[index % gaps.length], index++) {
    const nearReply = [0, 1, 2].some(frame => Math.abs(gy - (replyY + frame * step)) < 45);
    if (!nearReply) body.push({ text: `第${String(index).padStart(2, "0")}条正文内容写得足够长`, gy });
  }
  const replies = replyXs.map((x, frame) => ({ text: "好的", gy: replyY + frame * step, x }));
  const screen = top => [
    line("聊天标题栏文字", 20),
    line("12:30", 2, 40, 60, 16),
    ...body.filter(item => item.gy - top >= 80 && item.gy - top < 1150)
      .map(item => line(item.text, item.gy - top)),
    ...replies.filter(item => item.gy - top >= 80 && item.gy - top < 1150)
      .map(item => line(item.text, item.gy - top, item.x, 60)),
  ];
  return { frames: framesOf(...[0, step, 2 * step].map(screen)), body: body.map(item => item.text) };
}

test("三帧里三条相同的短消息落在同一屏幕高度、一左一右不同发言人：三条都保留，界面字照常只留一份", () => {
  const { frames, body } = sameHeightShortReplies();
  // 前提：每条「好的」只被拍到一次，且三帧里都在 y=600。
  for (const frame of frames) {
    assert.deepEqual(frame.lines.filter(item => item.text === "好的").map(item => item.y), [600]);
  }
  const result = analyzeAnchorFrames(frames);
  const out = texts(result);

  assert.deepEqual(result.anchorWarnings, []);
  assert.equal(out.filter(text => text === "好的").length, 3);
  assert.deepEqual(out.filter(text => body.includes(text)), body);
  // 真正的界面字每个滚动位置都在、横坐标不变，照常只留一份。
  assert.equal(out.filter(text => text === "聊天标题栏文字").length, 1);
  assert.equal(out.filter(text => text === "12:30").length, 1);
  assert.equal(result.collapsedInterfaceLines, 4);
});

// ---------------------------------------------------------------------------
// 合并前小补 2：钉住「画面没动」判据里的「八成」阈值。两帧都只有短字（不足 4 字，做不了锚点），
// 测不出位移，这时判没判成没动只看对得上的行占几成。
// ---------------------------------------------------------------------------

/** 十行互不相同的短字；changed 指定第二帧里有几行换成了别的字（位置不变）。 */
function shortOnlyFramePair(changed) {
  const words = ["好的", "嗯嗯", "哈哈", "收到", "可以", "行吧", "谢谢", "晚安", "在吗", "走了"];
  const other = ["甲乙", "丙丁", "戊己", "庚辛", "壬癸"];
  const first = words.map((text, index) => line(text, 100 + index * 90, 40, 60));
  const second = first.map((item, index) => (index < changed ? { ...item, text: other[index] } : item));
  return framesOf(first, second);
}

test("测不出位移时，十行里对得上九行、八行算画面没动，只对得上七行不算（八成阈值）", () => {
  // 前提：这两帧之间没有任何可用的锚点，位移那一关挡不住，只剩行数比例这一关。
  const [first, second] = shortOnlyFramePair(3);
  assert.equal(estimateShift(first.lines, second.lines, new Set()).total, 0);

  assert.equal(analyzeAnchorFrames(shortOnlyFramePair(0)).stillFrameCount, 1);
  assert.equal(analyzeAnchorFrames(shortOnlyFramePair(1)).stillFrameCount, 1);
  assert.equal(analyzeAnchorFrames(shortOnlyFramePair(2)).stillFrameCount, 1);
  assert.equal(analyzeAnchorFrames(shortOnlyFramePair(3)).stillFrameCount, 0);
  assert.equal(analyzeAnchorFrames(shortOnlyFramePair(5)).stillFrameCount, 0);
});

// ---------------------------------------------------------------------------
// 合并前小补 3：帧数提示里顺带说明「重复的界面字 N 行只留了一份」；一行没合并时不写。
// ---------------------------------------------------------------------------

test("帧数提示写明重复的界面字有几行只留了一份；没有合并时不写这一句", () => {
  const collapsed = analyzeAnchorFrames(framesWithTitle(7));
  assert.equal(collapsed.collapsedInterfaceLines, 6);
  assert.equal(collapsed.layoutWarnings.length, 1);
  assert.match(collapsed.layoutWarnings[0], /^只有 7 帧，少于 8 帧时分不清固定界面和正文/);
  assert.match(collapsed.layoutWarnings[0], /重复的界面字 6 行只留了一份/);

  const none = analyzeAnchorFrames(twoFramesSharingOneBand());
  assert.equal(none.collapsedInterfaceLines, 0);
  assert.equal(none.layoutWarnings.length, 1);
  assert.doesNotMatch(none.layoutWarnings[0], /只留了一份/);
});
