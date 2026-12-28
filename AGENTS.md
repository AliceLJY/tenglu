# 誊录（tenglu）：给 AI 的入口

誊录是一个安卓 App：选一段手机滚动录屏，在手机本地识别成有顺序、能复制的文字记录（微信模式带发言人），全程不联网。它只还原、不解读。iPhone 版还在计划中。

## 先读哪份

- `README.md`：做什么、怎么用、实测过的范围。
- `docs/product-principles.md`：做不做的判据，加功能、改界面或文案、改默认值之前读。和 `PLAN.md` 冲突时以它为准。
- `PLAN.md`：怎么做、为什么这么做。改算法前先看「已验证的事实」「已证伪」和末尾的「已知残留」。
- `verify/README.md`：验收基准，以及哪些文件故意不在仓库里。

## 安装和检查

需要 Node 22.15 以上（`package.json` 的 `engines`，CI 用 22）。在仓库根目录跑，顺序和 `.github/workflows/ci.yml` 一致：

```bash
npm ci
npm test
npm run doc:check
npm run lint
```

- `npm ci` 装完会自动跑 `scripts/patch-mlkit-confidence.mjs`，给 `node_modules` 里的 ML Kit 打补丁。它只认 2.0.0 版，升级这个依赖要连补丁一起改。
- `npm test` 和 `npm run doc:check` 不装依赖也能跑，`npm run lint` 必须先装。
- `npm test` 里有 1 项 todo（疑似 bug B），是有意留着的，不算失败，见 `test/anchor-boundary.test.js`。
- `npm run doc:check` 查文档里有没有留着已作废的说法，本文件也在检查范围内。仓库所在路径带空格或中文会直接报错；路径里含 `.git` 字样会跳过全部术语检查、照样显示通过。
- `npm run lint` 只查 `App.js`、`src`、`test`，不查 `verify/` 和 `modules/`。

## 云端做不了的验证

测试全绿只说明纯 JS 部分没坏。`test/pipeline-boundary.test.js` 里的原生依赖都是假实现，CI 也不出安装包。

- **要安卓真机**：ML Kit 识别、`modules/tenglu-region-sampler` 的 Kotlin 抽帧和取色、耗时、界面。步骤和通过线见 `verify/M3-DEVICE-ACCEPTANCE.md`。
- **要 Mac**：`verify/anchor-ocr-frames.sh`，它现场编译 `verify/anchor-ocr.swift`，用的是 macOS Vision。
- **要维护者手里的私人素材**：`verify/run-node.js` 要录屏抽出的帧，`verify/score.py` 要 `groundtruth.json`，都不在仓库里（`verify/README.md`）。
- **要维护者的 Expo 账号**：安装包走 EAS 云构建，凭证不入仓（`PLAN.md`「技术选型」）。

改了这些部分，在 PR 里写明「没有真机验证」，不要写成已通过。

## 不能动的边界

- 不加任何联网能力，`app.json` 里禁用 `INTERNET` 权限那一项不能删（`docs/product-principles.md` 第 3 节）。
- 不从文字内容猜语义：不判断谁回复谁、点赞数；不做总结，不接模型（同上，第 2、4 节）。
- 宁可多不可少，拿不准就告警，不静默猜（同上，第 3 节）。`stitch()` 返回的 `warnings` 必须让用户看到（`PLAN.md` 4.5 节）。
- 除了微信，不为单个 app 写专用解析规则（`docs/product-principles.md` 第 4 节）。
- 图片、视频、真实聊天记录一律不入仓；忽略规则按类型写，不按文件名写。唯一例外是 `docs/media/`，入仓前逐张人工看过（`.gitignore`、`verify/README.md`）。
- 长图用 `encodeBMP()` 输出，不要换成 JPEG 编码（`src/stitcher.js` 开头）。
- `walkKeyframes` 已废弃，只留作反例，不要接回主路径（`src/stitcher.js`、`PLAN.md`「取帧策略」）。
- `stitch()` 里低置信度的分支必须排在 `dy <= 0` 判断之前，是有意的顺序（`src/stitcher.js` 里有注释）。
- 决策反转时，先在 `verify/doc-consistency.mjs` 加一条规则，再改文档（该文件开头）。
- 中英文 README 的「实际测过的范围」一段被哈希锁住，版本号要四处一致，都由 `verify/doc-consistency.mjs` 检查。
