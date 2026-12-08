// 两条端到端管线（src/pipeline.js 拼接路径、src/anchor-pipeline.js 文本锚点路径）
// 与 src/pipeline-utils.js 的边界测试。
//
// 两个管线文件是给 Metro 打包的 ESM（还混用了 require），并且依赖 expo-file-system、
// expo-video-thumbnails、ML Kit 和本地原生模块。这里用 node:module 的同步钩子：
//   - 把这些原生依赖解析成本文件里的假实现（不联网、不碰设备）；
//   - 加载两个管线文件时在源码前补一行 createRequire，让其中的 require() 在 Node 里可用。
// 钩子只在内存里补那一行，磁盘上 src/ 的文件不动，被测的就是仓里的源码。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { registerHooks } = require("node:module");
const { pathToFileURL } = require("node:url");

const {
  anchorFramePlan,
  fixedFpsTimes,
  ocrSegmentRanges,
  uniformTimes,
} = require("../src/pipeline-utils");

// ---------------------------------------------------------------------------
// 假的原生环境
// ---------------------------------------------------------------------------

const SRC = path.dirname(require.resolve("../src/pipeline-utils"));
const PIPELINE_URLS = new Set(
  ["pipeline.js", "anchor-pipeline.js"].map(name => pathToFileURL(path.join(SRC, name)).href),
);
const FAKE_PREFIX = "tenglu-fake:";
const FAKE_SOURCES = {
  "expo-file-system": {
    format: "module",
    source: "export const File = globalThis.__tengluFakes.File;\n" +
      "export const Paths = globalThis.__tengluFakes.Paths;\n",
  },
  "expo-video-thumbnails": {
    format: "module",
    source: "export function getThumbnailAsync(...args) {\n" +
      "  return globalThis.__tengluFakes.getThumbnailAsync(...args);\n}\n",
  },
  "@react-native-ml-kit/text-recognition": {
    format: "module",
    source: "export default { recognize: (...args) => globalThis.__tengluFakes.recognize(...args) };\n" +
      "export const TextRecognitionScript = { CHINESE: 'CHINESE' };\n",
  },
  "jpeg-js": {
    format: "commonjs",
    source: "module.exports = { decode: (...args) => globalThis.__tengluFakes.decode(...args) };\n",
  },
  "region-sampler": {
    format: "commonjs",
    source: "const fakes = () => globalThis.__tengluFakes;\n" +
      "module.exports = {\n" +
      "  extractFrames: (...args) => fakes().extractFrames(...args),\n" +
      "  cleanupFrames: (...args) => fakes().cleanupFrames(...args),\n" +
      "  sampleRegions: (...args) => fakes().sampleRegions(...args),\n" +
      "};\n",
  },
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(FAKE_SOURCES, specifier) && specifier !== "region-sampler") {
      return { url: FAKE_PREFIX + specifier, shortCircuit: true };
    }
    if (specifier.endsWith("/tenglu-region-sampler/src/TengluRegionSamplerModule")) {
      return { url: `${FAKE_PREFIX}region-sampler`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith(FAKE_PREFIX)) {
      return { ...FAKE_SOURCES[url.slice(FAKE_PREFIX.length)], shortCircuit: true };
    }
    if (PIPELINE_URLS.has(url)) {
      const original = fs.readFileSync(new URL(url), "utf8");
      return {
        format: "module",
        source: 'import { createRequire as __tengluCreateRequire } from "node:module";' +
          "const require = __tengluCreateRequire(import.meta.url);" + original,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

/**
 * 假的 expo-file-system File。被测模块只在第一次 import 时拿到这个类，
 * 所以它每次都去读「当前这个测试」的假环境，而不是闭包住某一份。
 */
class FakeFile {
  constructor(parent, name) {
    this.uri = name === undefined ? String(parent) : `${parent.uri}/${name}`;
  }
  get exists() {
    return globalThis.__tengluFakes.files.has(this.uri);
  }
  delete() {
    globalThis.__tengluFakes.files.delete(this.uri);
  }
  async bytes() {
    const { files } = globalThis.__tengluFakes;
    if (!files.has(this.uri)) throw new Error(`fake file missing: ${this.uri}`);
    return files.get(this.uri);
  }
  create() {
    globalThis.__tengluFakes.files.set(this.uri, null);
  }
  write(bytes) {
    globalThis.__tengluFakes.files.set(this.uri, bytes);
  }
}

/** 每个测试一份新的假环境：文件表、调用记录、可注入的故障。 */
function resetFakes(overrides = {}) {
  const fakes = {
    files: new Map(),
    thumbnailCalls: [],
    ocrCalls: [],
    cleanupFramesCalls: 0,
    extractCalls: [],
    ...overrides,
  };
  fakes.File = FakeFile;
  fakes.Paths = { cache: { uri: "file:///cache" } };
  fakes.decode = payload => ({ data: payload.rgba, width: payload.width, height: payload.height });
  globalThis.__tengluFakes = fakes;
  return fakes;
}

let pipeline;
let anchorPipeline;
test.before(async () => {
  resetFakes();
  pipeline = await import(pathToFileURL(path.join(SRC, "pipeline.js")).href);
  anchorPipeline = await import(pathToFileURL(path.join(SRC, "anchor-pipeline.js")).href);
});

// ---------------------------------------------------------------------------
// 拼接路径用的假录屏：上下各 60px 固定栏，中间 1080px 是匀速滚动的纹理
// ---------------------------------------------------------------------------

const VIDEO_W = 32;
const VIDEO_H = 1200; // 滚动区 1080px；小于 900px 的情况见文件末尾的 F-3
const BAR = 60;
const SPEED = 0.1; // px / ms，即每 250ms 前进 25px

function textureValue(x, y) {
  const value = 128
    + 52 * Math.sin(y * 0.113 + x * 0.037)
    + 39 * Math.sin(y * 0.041 - x * 0.083)
    + 24 * Math.sin((x + y) * 0.071);
  return Math.max(0, Math.min(255, Math.round(value)));
}

function videoFrame(timeMs, { speed = SPEED, width = VIDEO_W, height = VIDEO_H } = {}) {
  const scroll = Math.round(timeMs * speed);
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let value;
      if (y < BAR) value = 30;
      else if (y >= height - BAR) value = 220;
      else value = textureValue(x, y - BAR + scroll);
      const p = (y * width + x) * 4;
      rgba[p] = value;
      rgba[p + 1] = value;
      rgba[p + 2] = value;
      rgba[p + 3] = 255;
    }
  }
  return { rgba, width, height };
}

function installStitchVideo(fakes, frameAt = videoFrame) {
  fakes.getThumbnailAsync = async (videoUri, options) => {
    fakes.thumbnailCalls.push(options);
    if (fakes.failThumbnail) fakes.failThumbnail(options, fakes.thumbnailCalls.length);
    const uri = `file:///thumbs/${fakes.thumbnailCalls.length}.jpg`;
    fakes.files.set(uri, frameAt(options.time, options));
    return { uri };
  };
  // 每个 OCR 分段识别出一行「段N」，位置在分段内 y=10。
  fakes.recognize = async uri => {
    fakes.ocrCalls.push(uri);
    return {
      blocks: [{
        lines: [{
          text: `段${fakes.ocrCalls.length}`,
          frame: { left: 0, top: 10, width: 20, height: 20 },
        }],
      }],
    };
  };
}

// ---------------------------------------------------------------------------
// pipeline-utils：帧数为 0 / 1 / 极多
// ---------------------------------------------------------------------------

test("fixedFpsTimes：0 时长报错，极短录屏至少给 1 帧，时刻不超过最后 1ms", () => {
  assert.throws(() => fixedFpsTimes(0, 4), /durationMs must be positive/);
  assert.throws(() => fixedFpsTimes(Number.NaN, 4), /durationMs must be positive/);
  assert.deepEqual(fixedFpsTimes(1, 4), [0]);
  assert.deepEqual(fixedFpsTimes(124, 4), [0]);
  assert.deepEqual(fixedFpsTimes(375, 4), [0, 250]);
  assert.deepEqual(fixedFpsTimes(260, 4), [0]);
});

test("fixedFpsTimes：一小时录屏 14400 帧，严格递增且都在时长之内", () => {
  const times = fixedFpsTimes(3_600_000, 4);

  assert.equal(times.length, 14400);
  assert.equal(times.at(-1), 3_599_750);
  assert.ok(times.every((time, index) => index === 0 || time > times[index - 1]));
});

test("anchorFramePlan：stride 比总帧数还大时只选 1 帧（由调用方拒绝）", () => {
  assert.deepEqual(anchorFramePlan(500, 4, 3), {
    sourceTimes: [0, 250],
    selectedTimes: [0],
    extractionTimes: [0],
  });
});

test("uniformTimes：1ms 的录屏请求 12 帧预扫，得到 12 个相同时刻", () => {
  assert.deepEqual(uniformTimes(1, 12), Array(12).fill(0));
  assert.deepEqual(uniformTimes(5000, 1), [0]);
});

// 现状记录：多出来的尾段完全被上一段覆盖，是白做的一次 OCR（只影响耗时，不影响内容）。
test("现状记录：ocrSegmentRanges 长图超过 1200px 就会多出一段被上一段完全覆盖的尾段（只多花一次 OCR）", () => {
  assert.deepEqual(ocrSegmentRanges(1400, 1400, 200), [
    { top: 0, height: 1400 },
    { top: 1200, height: 200 },
  ]);
  assert.deepEqual(ocrSegmentRanges(1201, 1400, 200), [
    { top: 0, height: 1201 },
    { top: 1200, height: 1 },
  ]);
  assert.deepEqual(ocrSegmentRanges(1200, 1400, 200), [{ top: 0, height: 1200 }]);
  assert.deepEqual(ocrSegmentRanges(1, 1400, 200), [{ top: 0, height: 1 }]);
  assert.throws(() => ocrSegmentRanges(0, 1400, 200), /invalid OCR segment/);
});

// ---------------------------------------------------------------------------
// src/pipeline.js（拼接路径）
// ---------------------------------------------------------------------------

test("拼接路径：没有文件或时长为 0 时明确报错，一帧都不抽", async () => {
  const fakes = resetFakes();
  installStitchVideo(fakes);

  await assert.rejects(pipeline.processRecording({}, "generic"), /没有拿到录屏文件/);
  await assert.rejects(
    pipeline.processRecording({ uri: "file:///v.mp4", duration: 0 }, "generic"),
    /无法读取录屏时长/,
  );
  assert.equal(fakes.thumbnailCalls.length, 0);
});

/**
 * 进度文案只断言关键字段：阶段的先后、每个阶段回调了几次、计数是不是从 1 数到总数。
 * 「预扫 3/24」→ { stage: "预扫", n: 3, total: 24 }；没有计数的阶段 n/total 为 null。
 * 文案措辞改了不该让这些测试变红。
 */
function parseProgress(message) {
  const match = /^(.*?)\s*(\d+)\/(\d+)$/.exec(message);
  return match
    ? { stage: match[1], n: Number(match[2]), total: Number(match[3]) }
    : { stage: message, n: null, total: null };
}

function progressStages(messages) {
  const stages = [];
  for (const { stage, n, total } of messages.map(parseProgress)) {
    const last = stages.at(-1);
    if (last && last.stage === stage) {
      last.count += 1;
      last.ns.push(n);
    } else {
      stages.push({ stage, count: 1, total, ns: [n] });
    }
  }
  return stages;
}

function assertCountsUp(stage) {
  if (stage.total == null) return;
  assert.deepEqual(stage.ns, Array.from({ length: stage.total }, (_, index) => index + 1), stage.stage);
}

test("拼接路径：3 秒录屏的进度回调次数与顺序", async () => {
  const fakes = resetFakes();
  installStitchVideo(fakes);
  const progress = [];

  const result = await pipeline.processRecording(
    { uri: "file:///v.mp4", duration: 3000 },
    "generic",
    message => progress.push(message),
  );

  const keyframes = result.stats.keyframeCount;
  const stages = progressStages(progress);
  assert.deepEqual(stages.map(stage => [stage.count, stage.total]), [
    [24, 24], // 预扫
    [12, 12], // 取帧与位移
    [keyframes, keyframes], // 准备关键帧
    [1, null], // 拼接长图
    [1, null], // BMP 编码
    // 1355px 本来一段 1400px 就装得下，但分段步长是 1200，所以还会多跑一段被完全覆盖的尾段。
    [2, 2], // OCR
    [1, null], // 整理 Markdown
  ]);
  stages.forEach(assertCountsUp);
  assert.match(stages[0].stage, /预扫/);
  assert.match(stages[5].stage, /OCR/);
  assert.equal(result.stats.scrollTop, BAR);
  assert.equal(result.stats.scrollBottom, VIDEO_H - BAR);
  // 最后一帧 2750ms 滚了 275px：长图 = 滚动区 1080 + 275，一像素不差。
  assert.equal(result.stats.height, 1080 + 275);
  assert.deepEqual(result.warnings, []);
  assert.equal(fakes.ocrCalls.length, 2);
  assert.equal(fakes.files.size, 0, "所有临时 JPEG / BMP 都应删掉");
});

test("拼接路径：只有 1 帧（250ms 以内的录屏）时单帧成图，不崩溃", async () => {
  const fakes = resetFakes();
  installStitchVideo(fakes);

  const result = await pipeline.processRecording(
    { uri: "file:///v.mp4", duration: 200 },
    "generic",
  );

  assert.equal(result.stats.frameCount, 1);
  assert.equal(result.stats.keyframeCount, 1);
  assert.equal(result.stats.height, 1080);
  assert.equal(fakes.files.size, 0);
});

test("拼接路径：60 秒录屏 240 帧，长图高度与真实滚动距离一致且没有告警", async () => {
  const fakes = resetFakes();
  installStitchVideo(fakes);
  const progress = [];

  const result = await pipeline.processRecording(
    { uri: "file:///v.mp4", duration: 60_000 },
    "generic",
    message => progress.push(message),
  );

  assert.equal(result.stats.frameCount, 240);
  assert.equal(progressStages(progress)[1].count, 240);
  assert.equal(result.stats.height, 1080 + Math.round(59_750 * SPEED));
  assert.deepEqual(result.warnings, []);
  assert.equal(fakes.files.size, 0);
});

test("拼接路径：录屏里完全没滚动时滚动区检测失败，明确报错并清理临时文件", async () => {
  const fakes = resetFakes();
  installStitchVideo(fakes, time => videoFrame(time, { speed: 0 }));

  await assert.rejects(
    pipeline.processRecording({ uri: "file:///v.mp4", duration: 3000 }, "generic"),
    /滚动区检测失败/,
  );
  assert.equal(fakes.files.size, 0);
});

test("拼接路径：中途第 6 个位移帧抛错时整次失败、原样抛出，已处理的帧不留结果、临时文件清空", async () => {
  const fakes = resetFakes();
  installStitchVideo(fakes);
  // 前 24 次是预扫，第 30 次是位移阶段的第 6 帧。
  fakes.failThumbnail = (options, callNumber) => {
    if (callNumber === 30) throw new Error("解码器崩了");
  };
  const progress = [];

  await assert.rejects(
    pipeline.processRecording(
      { uri: "file:///v.mp4", duration: 3000 },
      "generic",
      message => progress.push(message),
    ),
    { message: "解码器崩了" },
  );
  // 停在第二个阶段（取帧与位移）的第 6 次，没走到后面的阶段。
  const stages = progressStages(progress);
  assert.equal(stages.length, 2);
  assert.deepEqual([stages[1].ns.at(-1), stages[1].total], [6, 12]);
  assert.equal(fakes.files.size, 0);
});

test("拼接路径：中途帧尺寸变化时明确报出预期与实际尺寸", async () => {
  const fakes = resetFakes();
  installStitchVideo(fakes, (time, options) =>
    videoFrame(time, { width: options.quality === 1 ? VIDEO_W + 4 : VIDEO_W }));

  await assert.rejects(
    pipeline.processRecording({ uri: "file:///v.mp4", duration: 3000 }, "generic"),
    /录屏帧尺寸中途变化：预期 32x1200，实际 36x1200/,
  );
  assert.equal(fakes.files.size, 0);
});

// ---------------------------------------------------------------------------
// src/anchor-pipeline.js（文本锚点路径，安卓默认）
// ---------------------------------------------------------------------------

const LINE_GAP = 55;
const TEXT_SPEED = 0.4; // px / ms；stride 3 时相邻选中帧相隔 750ms = 300px

function docLine(index) {
  return `第${String(index).padStart(4, "0")}条消息内容足够长`;
}

/** time 时刻屏幕上能看到的文字行（ML Kit 结果格式）。 */
function textScreen(timeMs) {
  const top = Math.round(timeMs * TEXT_SPEED);
  const lines = [];
  const first = Math.max(0, Math.floor((top - 100) / LINE_GAP));
  for (let index = first; index < first + 30; index++) {
    const y = 100 + index * LINE_GAP - top;
    if (y >= 80 && y < 1200) {
      lines.push({ text: docLine(index), frame: { left: 40, top: y, width: 400, height: 30 } });
    }
  }
  return { blocks: [{ lines }] };
}

function installAnchorVideo(fakes, screenAt = textScreen) {
  const timeByUri = new Map();
  fakes.extractFrames = async (sourceUri, timesMs) => {
    fakes.extractCalls.push(timesMs);
    const frames = timesMs.map((time, index) => {
      const uri = `file:///m3/${index}.jpg`;
      fakes.files.set(uri, null);
      timeByUri.set(uri, time);
      return { uri, width: 720, height: 1600, requestedTimeMs: time };
    });
    return { frames: fakes.dropLastFrame ? frames.slice(0, -1) : frames, method: "fake", elapsedMs: 1 };
  };
  fakes.cleanupFrames = async () => {
    fakes.cleanupFramesCalls += 1;
    for (const uri of [...fakes.files.keys()]) {
      if (uri.startsWith("file:///m3/")) fakes.files.delete(uri);
    }
    return { remainingCount: 0, foundCount: 0, deletedCount: 0 };
  };
  fakes.sampleRegions = async () => ({ samples: [], decoderCount: 0, elapsedMs: 0 });
  fakes.recognize = async uri => {
    fakes.ocrCalls.push(uri);
    return screenAt(timeByUri.get(uri), fakes.ocrCalls.length);
  };
}

/** 6 秒、stride 3：选中 8 帧，相邻帧前进 300px。 */
function expectedVisibleLines(durationMs) {
  const lastTop = Math.round(fixedFpsTimes(durationMs, 4).filter((_, i) => i % 3 === 0).at(-1) * TEXT_SPEED);
  const last = Math.floor((lastTop + 1199 - 100) / LINE_GAP);
  return Array.from({ length: last + 1 }, (_, index) => docLine(index))
    .filter((_, index) => 100 + index * LINE_GAP >= 80);
}

test("锚点路径：不足 8 帧且没有其他告警时 status 是 ok，帧数提示仍在 warnings 里", async () => {
  const withTitle = time => {
    const screen = textScreen(time);
    screen.blocks[0].lines.unshift({
      text: "固定标题栏文字",
      frame: { left: 40, top: 20, width: 300, height: 30 },
    });
    return screen;
  };
  installAnchorVideo(resetFakes(), withTitle);

  const result = await anchorPipeline.processAnchorRecording(
    { uri: "file:///v.mp4", duration: 3000 },
    "generic",
  );

  assert.ok(result.stats.frameCount < 8);
  assert.equal(result.status, "ok");
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /少于 8 帧/);
  // 合并前小补 3：提示里多一句界面字合并了几行，status 仍然是 ok。
  assert.match(result.warnings[0], /重复的界面字 \d+ 行只留了一份/);
});

test("锚点路径：录屏不足 2 个选中帧时直接报错，不抽帧不 OCR，但仍调用原生清理", async () => {
  const fakes = resetFakes();
  installAnchorVideo(fakes);

  await assert.rejects(
    anchorPipeline.processAnchorRecording({ uri: "file:///v.mp4", duration: 500 }, "generic"),
    /录屏太短，文本锚点路径至少需要 2 帧/,
  );
  assert.equal(fakes.extractCalls.length, 0);
  assert.equal(fakes.ocrCalls.length, 0);
  assert.equal(fakes.cleanupFramesCalls, 1);
});

test("锚点路径：6 秒录屏的进度回调次数与顺序，输出不丢不重", async () => {
  const fakes = resetFakes();
  installAnchorVideo(fakes);
  const progress = [];

  const result = await anchorPipeline.processAnchorRecording(
    { uri: "file:///v.mp4", duration: 6000 },
    "generic",
    message => progress.push(message),
  );

  const stages = progressStages(progress);
  assert.deepEqual(stages.map(stage => [stage.count, stage.total]), [
    [1, null], // 抽帧（文案里带帧数 8）
    [8, 8], // 逐帧 OCR
    [1, null], // 文本锚点
    [1, null], // 整理 Markdown
  ]);
  stages.forEach(assertCountsUp);
  assert.match(stages[0].stage, /8 帧/);
  assert.match(stages[1].stage, /OCR/);
  assert.equal(result.status, "ok");
  assert.deepEqual(result.warnings, []);
  assert.equal(result.stats.cumulativeShift, 7 * 300);
  assert.deepEqual(result.markdown.split("\n"), expectedVisibleLines(6000));
  assert.equal(fakes.files.size, 0);
});

test("锚点路径：60 秒录屏 80 个选中帧，OCR 进度逐帧递增，全文按顺序完整输出", async () => {
  const fakes = resetFakes();
  installAnchorVideo(fakes);
  const progress = [];

  const result = await anchorPipeline.processAnchorRecording(
    { uri: "file:///v.mp4", duration: 60_000 },
    "generic",
    message => progress.push(message),
  );

  const ocrStage = progressStages(progress).find(stage => /OCR/.test(stage.stage));
  assert.equal(ocrStage.total, 80);
  assertCountsUp(ocrStage);
  assert.equal(result.status, "ok");
  assert.deepEqual(result.markdown.split("\n"), expectedVisibleLines(60_000));
});

test("锚点路径：第 3 帧 OCR 抛错时整次失败，错误信息保留原文并附清理统计", async () => {
  const fakes = resetFakes();
  installAnchorVideo(fakes, (time, call) => {
    if (call === 3) throw new Error("ML Kit 崩了");
    return textScreen(time);
  });
  const progress = [];

  await assert.rejects(
    anchorPipeline.processAnchorRecording(
      { uri: "file:///v.mp4", duration: 6000 },
      "generic",
      message => progress.push(message),
    ),
    error => {
      assert.equal(error.message, "ML Kit 崩了");
      assert.equal(error.m3FailureStats.jsRemainingTempFileCount, 0);
      return true;
    },
  );
  const last = parseProgress(progress.at(-1));
  assert.match(last.stage, /OCR/);
  assert.deepEqual([last.n, last.total], [3, 8]);
  assert.equal(fakes.cleanupFramesCalls, 1);
  assert.equal(fakes.files.size, 0);
});

test("锚点路径：原生抽帧少返回一帧时明确报数量不符", async () => {
  const fakes = resetFakes({ dropLastFrame: true });
  installAnchorVideo(fakes);

  await assert.rejects(
    anchorPipeline.processAnchorRecording({ uri: "file:///v.mp4", duration: 6000 }, "generic"),
    /M3 抽帧数量不符：请求 8，实际 7/,
  );
  assert.equal(fakes.ocrCalls.length, 0);
});

test("锚点路径：所有帧都识别不到字时明确报错，而不是输出空结果", async () => {
  const fakes = resetFakes();
  installAnchorVideo(fakes, () => ({ blocks: [] }));

  await assert.rejects(
    anchorPipeline.processAnchorRecording({ uri: "file:///v.mp4", duration: 6000 }, "generic"),
    /OCR 没有识别到任何文字/,
  );
});

test("锚点路径：中间一帧识别全空时跳过它、前后两帧互算，结果标成 warning 并说明跳过了几帧", async () => {
  installAnchorVideo(resetFakes(), time => textScreen(time));
  const clean = await anchorPipeline.processAnchorRecording(
    { uri: "file:///v.mp4", duration: 6000 },
    "generic",
  );

  installAnchorVideo(resetFakes(), (time, call) => (call === 4 ? { blocks: [] } : textScreen(time)));

  const result = await anchorPipeline.processAnchorRecording(
    { uri: "file:///v.mp4", duration: 6000 },
    "generic",
  );

  assert.equal(result.status, "warning");
  assert.equal(result.warnings.length, 1);
  // 一条告警、指向跨过空帧的那一对，写明跳过的帧数；不再说「明确无重叠」。
  assert.match(result.warnings[0], /f_0007\.jpg→f_0013\.jpg/);
  assert.match(result.warnings[0], /中间有 1 帧没识别到内容/);
  assert.match(result.warnings[0], /已跳过/);
  assert.doesNotMatch(result.warnings[0], /明确无重叠/);
  assert.equal(result.stats.skippedFrameCount, 1);
  // 跨过空帧的那一次互算本身是可信的，所以测过的每一对都通过。
  assert.equal(result.stats.anchorPassedCount, result.stats.anchorPairCount - 1);
  // 空帧之外的内容都在，输出与没有空帧的同一段录屏一致。
  assert.equal(result.markdown, clean.markdown);
});

// ---------------------------------------------------------------------------
// bug F-3（已修）：滚动区矮于约 900px 时，关键帧间距 0.6×视高 超过了一次性匹配的
// 可测范围（视高 − 360），每一对关键帧都测不准，长图大段缺失且没有告警。
// 现在 pickKeyframes 把间距收紧到可测范围之内（够高的滚动区不受影响），
// 进管线时滚动区矮于 900px 另外告警一次。
// ---------------------------------------------------------------------------

async function runStitchVideo({ regionHeight, speed = SPEED, durationMs = 6000, frameAt } = {}) {
  const fakes = resetFakes();
  const height = regionHeight + 2 * BAR;
  installStitchVideo(fakes, frameAt ?? (time => videoFrame(time, { height, speed })));
  return pipeline.processRecording({ uri: "file:///v.mp4", duration: durationMs }, "generic");
}

function expectedStitchHeight(regionHeight, speed, durationMs = 6000) {
  const lastFrame = fixedFpsTimes(durationMs, 4).at(-1);
  return regionHeight + Math.round(lastFrame * speed);
}

test("F-3：滚动区 880px 时 6 秒的滚动完整拼出，并告警滚动区偏矮", async () => {
  const result = await runStitchVideo({ regionHeight: 880 });

  assert.equal(result.stats.height, expectedStitchHeight(880, SPEED));
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /滚动区只有 880px/);
  assert.match(result.warnings[0], /建议录屏时滑慢一点/);
  assert.match(result.warnings[0], /（排查用：单步滑动超过约 520px 就测不准）$/);
});

test("F-3 回归样例：滚动区 912 / 885 / 800px、不同滚速下长图高度都与真实滚动距离一致", async () => {
  // 这些速度里 885px 的 0.10、0.18 和 800px 的全部，在修之前都会拼错（少几百到几千像素）。
  const cases = [
    [912, [0.1, 0.5, 0.9]],
    [885, [0.1, 0.18, 0.6]],
    [800, [0.08, 0.18, 0.3, 0.48, 0.64, 0.92]],
  ];
  for (const [regionHeight, speeds] of cases) {
    for (const speed of speeds) {
      const result = await runStitchVideo({ regionHeight, speed });
      assert.equal(
        result.stats.height,
        expectedStitchHeight(regionHeight, speed),
        `滚动区 ${regionHeight}px、速度 ${speed}px/ms`,
      );
      // 矮于 900px 的两档每次都告警一次（只告警滚动区偏矮，没有别的告警）。
      assert.equal(result.warnings.length, regionHeight < 900 ? 1 : 0, `滚动区 ${regionHeight}px`);
    }
  }
});

function runFlingVideo(jump) {
  // 滚动区 1080px（可测范围 720px），3 秒处一下子多滑 jump px。
  return runStitchVideo({
    regionHeight: 1080,
    frameAt: time => {
      const scroll = time * SPEED + (time >= 3000 ? jump : 0);
      return videoFrame(time, { speed: time > 0 ? scroll / time : 0 });
    },
  });
}

test("F：单步猛滑超出可测范围、匹配置信度跌破 0.85 时会告警（内容丢失本身补不回来）", async () => {
  const result = await runFlingVideo(1600);

  assert.ok(result.warnings.length > 0, "猛滑之后应有告警");
  assert.ok(result.warnings.some(warning => /滑动过快/.test(warning)), JSON.stringify(result.warnings));
  assert.ok(
    result.warnings.some(warning => /^长图从上往下约 \d+% 处（第 \d+ 屏附近）.*慢一点重录/.test(warning)),
    JSON.stringify(result.warnings),
  );
});

test("现状记录：多滑 1300px 时合成纹理混叠出置信度约 0.88 的错配，高于 0.87 的只告警线，不告警", async () => {
  // 第三轮把「只告警、位置照用」一档加回来，线放 0.87（CC 实测：线放 0.88 以上就开始误报正常帧对）。
  // 这张合成纹理的周期混叠在 1300px 处置信度约 0.88，在线之上，所以这一例仍静默；
  // 1300px 在第一轮能告警，是因为那时线在 0.90。CC 的真实帧猛滑数据见 PLAN.md 残留。
  const result = await runFlingVideo(1300);

  assert.deepEqual(result.warnings, []);
});
