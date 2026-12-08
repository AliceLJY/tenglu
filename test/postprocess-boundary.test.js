// 拼接路径输出层（postprocess）与 OCR 结果换算（ocr-utils）的边界测试。
// 输入全部是手搓的 OCR 行（text / x / y / rgb），不依赖真实截图或 ML Kit。
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  dedupeSpatialLines,
  formatPlainMarkdown,
  formatWechatMarkdown,
  groupPlainLines,
  groupWechatMessages,
} = require("../src/postprocess");
const {
  collectRecognizedLines,
  copyRgbaRows,
  sampleBrightMedianRgb,
} = require("../src/ocr-utils");

const WHITE = [255, 255, 255];
const GREEN = [149, 236, 105];
const GRAY = [220, 220, 220];

function ocr(text, x, y, rgb) {
  return { text, x, y, rgb };
}

test("微信模式：撤回提示、「以下为新消息」、各种时间行都在灰底上，按底色丢弃", () => {
  const markdown = formatWechatMarkdown([
    ocr("对方撤回了一条消息", 200, 100, GRAY),
    ocr("以下为新消息", 220, 150, GRAY),
    ocr("昨天 18:12", 230, 200, GRAY),
    ocr("星期三 18:12", 220, 250, GRAY),
    ocr("2026年12月8日 上午9:30", 180, 300, GRAY),
    ocr("你好", 40, 400, WHITE),
    ocr("在的", 600, 500, GREEN),
  ]);

  assert.equal(markdown, "[对方] 你好\n[我] 在的");
});

test("微信模式：灰底上的纯时间行即使底色采样失败（rgb 缺失）也不会混进正文", () => {
  assert.equal(
    formatWechatMarkdown([ocr("18:12", 230, 100), ocr("你好", 40, 200, WHITE)]),
    "[对方] 你好",
  );
});

test("通用模式不做任何字段判断：系统行、时间行原样保留", () => {
  assert.equal(
    formatPlainMarkdown([
      ocr("以下为新消息", 200, 100),
      ocr("18:12", 230, 150),
      ocr("对方撤回了一条消息", 200, 200),
    ]),
    "以下为新消息\n18:12\n对方撤回了一条消息",
  );
});

test("空输入、null、只有空白的行：两种模式都输出空字符串而不是抛错", () => {
  for (const input of [[], null, undefined, [ocr("   ", 0, 0, WHITE), null, { text: 5 }]]) {
    assert.equal(formatPlainMarkdown(input), "");
    assert.equal(formatWechatMarkdown(input), "");
  }
});

test("只有一行时原样输出（两种模式）", () => {
  assert.equal(formatPlainMarkdown([ocr("  只有一行  ", 0, 0)]), "只有一行");
  assert.equal(formatWechatMarkdown([ocr("只有一行", 40, 0, WHITE)]), "[对方] 只有一行");
});

test("坐标不是有限数的行被丢弃，不会排到最前或最后打乱顺序", () => {
  assert.deepEqual(
    groupPlainLines([ocr("第二行", 0, 100), ocr("坏坐标", 0, NaN), ocr("第一行", 0, 10), ocr("也坏", "x", 5)]),
    ["第一行", "第二行"],
  );
});

test("全角与半角不归一：两行各自保留，不会互相当成重复", () => {
  assert.equal(
    formatPlainMarkdown([ocr("ＡＢＣ１２３，全角", 0, 0), ocr("ABC123,全角", 0, 100)]),
    "ＡＢＣ１２３，全角\nABC123,全角",
  );
});

test("同一位置跨段识别成全角/半角两个版本时，按位置去重只留更长的一次", () => {
  assert.deepEqual(
    dedupeSpatialLines([ocr("ABC123", 10, 100), ocr("ＡＢＣ１２３！", 15, 110)]).map(line => line.text),
    ["ＡＢＣ１２３！"],
  );
});

test("超长无空格的一行原样输出，不截断不拆行", () => {
  const long = "啊".repeat(3000) + "x".repeat(3000);
  assert.equal(formatPlainMarkdown([ocr(long, 0, 0)]), long);
  assert.equal(formatWechatMarkdown([ocr(long, 40, 0, WHITE)]), `[对方] ${long}`);
});

test("代理对字符（emoji、扩展区汉字）不被切开", () => {
  const text = "𠮷野家😂👍🏽好吃";
  assert.equal(formatPlainMarkdown([ocr(text, 0, 0)]), text);
  assert.equal(formatWechatMarkdown([ocr(text, 600, 0, GREEN)]), `[我] ${text}`);
});

test("微信模式：同一个人连续三条「好的」是三条消息，不合并也不去重", () => {
  assert.equal(
    formatWechatMarkdown([
      ocr("好的", 600, 100, GREEN),
      ocr("好的", 600, 200, GREEN),
      ocr("好的", 600, 300, GREEN),
    ]),
    "[我] 好的\n[我] 好的\n[我] 好的",
  );
});

test("微信模式：双方说了同一句长话，各自保留", () => {
  assert.equal(
    formatWechatMarkdown([
      ocr("那我们明天早上八点见", 40, 100, WHITE),
      ocr("那我们明天早上八点见", 600, 200, GREEN),
    ]),
    "[对方] 那我们明天早上八点见\n[我] 那我们明天早上八点见",
  );
});

test("微信模式：同一人隔着几条连续发同一句长话，只留第一条（输出层去重的设计取舍）", () => {
  assert.equal(
    formatWechatMarkdown([
      ocr("收到，我马上去处理", 600, 100, GREEN),
      ocr("嗯", 40, 200, WHITE),
      ocr("收到，我马上去处理", 600, 300, GREEN),
    ]),
    "[我] 收到，我马上去处理\n[对方] 嗯",
  );
});

test("微信模式：气泡内续行在阈值内合并，排序按 y 而不是输入顺序", () => {
  const messages = groupWechatMessages([
    ocr("第二行", 40, 140, WHITE),
    ocr("第一行", 40, 100, WHITE),
    ocr("另一个气泡", 40, 300, WHITE),
  ]);

  assert.deepEqual(messages.map(message => message.text), ["第一行第二行", "另一个气泡"]);
});

// ---------------------------------------------------------------------------
// 疑似 bug D（与锚点路径同一个正则）：白底 / 绿底气泡里的正文恰好是时间，被当成时间戳删除
// ---------------------------------------------------------------------------

function timeReplyLines() {
  return [
    ocr("几点在门口见？", 600, 100, GREEN),
    ocr("7:30", 40, 200, WHITE),
    ocr("好", 600, 300, GREEN),
  ];
}

test(
  "白底气泡里的「7:30」是对方的回复，应输出",
  { todo: "疑似 bug D：WECHAT_TIME 过滤在底色判断之后仍对白/绿气泡生效" },
  () => {
    assert.equal(
      formatWechatMarkdown(timeReplyLines()),
      "[我] 几点在门口见？\n[对方] 7:30\n[我] 好",
    );
  },
);

test("钉住疑似 bug D（拼接路径）：白底的「7:30」被删，输出里只剩我方两条", () => {
  assert.equal(formatWechatMarkdown(timeReplyLines()), "[我] 几点在门口见？\n[我] 好");
  // 删掉它的是时间正则，不是底色：同样位置换成「七点半」就会保留。
  assert.equal(
    formatWechatMarkdown([...timeReplyLines().slice(0, 1), ocr("七点半", 40, 200, WHITE), ocr("好", 600, 300, GREEN)]),
    "[我] 几点在门口见？\n[对方] 七点半\n[我] 好",
  );
});

// ---------------------------------------------------------------------------
// 疑似 bug E（输出层）：4 个 emoji 的短消息被当长行去重
// ---------------------------------------------------------------------------

test("钉住疑似 bug E（微信输出）：对方两次发「😂😂😂😂」只留一条，「哈哈哈哈」两条都在", () => {
  const sendTwice = text => formatWechatMarkdown([
    ocr(text, 40, 100, WHITE),
    ocr("嗯", 600, 300, GREEN),
    ocr(text, 40, 500, WHITE),
  ]);

  assert.equal(sendTwice("哈哈哈哈"), "[对方] 哈哈哈哈\n[我] 嗯\n[对方] 哈哈哈哈");
  assert.equal(sendTwice("😂😂😂😂"), "[对方] 😂😂😂😂\n[我] 嗯");
});

// ---------------------------------------------------------------------------
// ocr-utils：分段 OCR 结果换算到长图坐标
// ---------------------------------------------------------------------------

function canvas(width, height, value = 0) {
  const data = new Uint8Array(width * height * 4).fill(value);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return data;
}

test("OCR 结果为 null、没有 blocks、block 里没有 lines 时返回空数组", () => {
  const image = canvas(4, 4);
  for (const result of [null, undefined, {}, { blocks: [] }, { blocks: [{ lines: [] }, null] }]) {
    assert.deepEqual(collectRecognizedLines(result, 0, image, 4, 4), []);
  }
});

test("空白文本、零宽框、缺失框的行被跳过；其余行换算成长图坐标", () => {
  const image = canvas(10, 200, 255);
  const lines = collectRecognizedLines({
    blocks: [{
      frame: { left: 1, top: 2, width: 3, height: 4 },
      lines: [
        { text: "   ", frame: { left: 0, top: 0, width: 5, height: 5 } },
        { text: "零宽", frame: { left: 0, top: 0, width: 0, height: 5 } },
        { text: "保留", frame: { left: 2, top: 10, width: 4, height: 4 } },
        { text: "用块框" },
      ],
    }, {
      lines: [{ text: "块也没框" }],
    }],
  }, 150, image, 10, 200);

  assert.deepEqual(lines.map(line => [line.text, line.x, line.y]), [
    ["保留", 2, 160],
    ["用块框", 1, 152],
  ]);
});

test("框超出长图下边界时取色只取图内像素，整框在图外时 rgb 为 null", () => {
  const image = canvas(4, 10, 255);
  assert.deepEqual(
    sampleBrightMedianRgb(image, 4, 10, { left: 0, top: 8, width: 4, height: 10 }, 150, 1),
    [255, 255, 255],
  );
  assert.equal(
    sampleBrightMedianRgb(image, 4, 10, { left: 0, top: 20, width: 4, height: 4 }),
    null,
  );
});

test("copyRgbaRows：高度 0 返回空数组，越界与负数明确报错", () => {
  const image = canvas(2, 3);
  assert.equal(copyRgbaRows(image, 2, 3, 0).length, 0);
  assert.throws(() => copyRgbaRows(image, 2, 2, 2), /exceed the canvas/);
  assert.throws(() => copyRgbaRows(image, 2, -1, 1), /non-negative integers/);
  assert.throws(() => copyRgbaRows(image.subarray(1), 2, 0, 1), /does not match/);
});
