const ANCHOR_CONFIG = Object.freeze({
  shiftTolerance: 3,
  fixedBand: 20,
  fixedRatio: 0.8,
  // 帧太少时统计不出什么是固定界面：2 帧里两条不同的行碰巧落在同一条 20px 带，
  // 就够 100% 命中。CC 实测（按评论区形状随机生成）静默丢行比例：2 帧约 13%、
  // 3 帧约 2%、5 帧约 1.3%、8 帧以上基本为 0。少于这个帧数时不删、只告警。
  fixedMinFrames: 8,
  dedupWindow: 90,
  sameBoxOverlap: 0.6,
  alignTolerance: 30,
  mergeDy: 62,
  mergeDx: 60,
  minAnchor: 3,
  minVote: 0.4,
  fuzzySimilarity: 0.9,
  fuzzyRescueVote: 0.6,
  dedupeVariantSimilarity: 0.8,
});

function normalizeText(text) {
  return text.replace(/[\s，。、,.…"']/g, "");
}

function charLength(text) {
  return Array.from(text).length;
}

function levenshteinDistance(leftText, rightText) {
  const left = Array.from(leftText);
  const right = Array.from(rightText);
  if (!left.length) return right.length;
  if (!right.length) return left.length;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row++) {
    const current = [row];
    for (let column = 1; column <= right.length; column++) {
      current[column] = Math.min(
        current[column - 1] + 1,
        previous[column] + 1,
        previous[column - 1] +
          (left[row - 1] === right[column - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length];
}

function textSimilarity(left, right) {
  const longest = Math.max(charLength(left), charLength(right));
  return longest
    ? 1 - levenshteinDistance(left, right) / longest
    : 1;
}

function validFrame(frame) {
  return frame &&
    [frame.left, frame.top, frame.width, frame.height].every(Number.isFinite) &&
    frame.width > 0 && frame.height > 0;
}

/** Convert one ML Kit result into the line geometry used by the M3 reference. */
function collectFrameLines(result, frameIndex) {
  if (!Number.isInteger(frameIndex) || frameIndex < 0) {
    throw new RangeError("frameIndex must be a non-negative integer");
  }

  const lines = [];
  for (const block of result?.blocks ?? []) {
    for (const line of block?.lines ?? []) {
      if (typeof line?.text !== "string") continue;
      const text = line.text.trim();
      if (!text) continue;
      const frame = line.frame == null ? block.frame : line.frame;
      if (!validFrame(frame)) continue;
      lines.push({
        text,
        x: frame.left,
        y: frame.top,
        w: frame.width,
        h: frame.height,
        conf: Number.isFinite(line.confidence) ? line.confidence : null,
        frameIndex,
      });
    }
  }
  return lines;
}

function bandForY(y) {
  return Math.round(y / ANCHOR_CONFIG.fixedBand);
}

function findFixedBands(frames) {
  const hits = new Map();
  for (const frame of frames) {
    for (const band of new Set(frame.lines.map(line => bandForY(line.y)))) {
      hits.set(band, (hits.get(band) ?? 0) + 1);
    }
  }
  const fixed = new Set();
  for (const [band, count] of hits) {
    if (count / frames.length >= ANCHOR_CONFIG.fixedRatio) fixed.add(band);
  }
  return fixed;
}

/*
 * 「画面没动」的判据（第三轮 2）。第二轮要求相邻两帧每行文字和坐标全等，真实识别结果上几乎不触发：
 * CC 在两段基线里数过，像素上没动的 79 对相邻帧只认出 4 对（同一画面两次识别会差一两个字、
 * 框会抖一两个像素）。现在改成：测得位移为 0，且两帧里大多数行能一一对上。
 *   STILL_LINE_RATIO        对上的行占两帧里行数较多那一帧的比例下限。八成：留出一两行识别抖动
 *                           （漏一行、多一行碎字）的余地，又不会把只有标题栏、状态栏对得上的滚动帧算成没动
 *                           （滚动时对得上的只有固定界面那几行，远不到八成）。
 *   STILL_POSITION_TOLERANCE 对上的两行纵、横坐标最多差几个像素。4px：OCR 框在同一画面上的抖动是一两个像素，
 *                           真滚动哪怕最慢一帧也有十几像素以上；和锚点聚类的 shiftTolerance（3px）同一量级。
 *   STILL_TEXT_SIMILARITY   两行文字算「对得上」的相似度下限。0.8：十个字差两个字仍算同一行，
 *                           和去重里认同一文本变体的 dedupeVariantSimilarity 一致。
 */
const STILL_LINE_RATIO = 0.8;
const STILL_POSITION_TOLERANCE = 4;
const STILL_TEXT_SIMILARITY = 0.8;

/**
 * 画面没动的帧：和前一帧测得位移为 0，且大多数行文字对得上、坐标差在几个像素内。
 * 停着不动的帧会让每一条正文都「每帧同一位置」，统计固定界面时会被当成标题栏删掉，
 * 所以统计固定带只看画面不同的帧。没有字的帧不算没动，它归「没识别到内容」。
 */
function stillFrameFlags(frames) {
  const textLines = frame => frame.lines
    .map(line => ({ ...line, key: normalizeText(line.text) }))
    .filter(line => line.key);
  const lines = frames.map(textLines);
  return lines.map((current, index) => {
    if (index === 0 || !current.length) return false;
    const previous = lines[index - 1];
    if (!previous.length) return false;
    const measured = estimateShift(frames[index - 1].lines, frames[index].lines, new Set());
    if (measured.total > 0 && Math.abs(measured.shift) > STILL_POSITION_TOLERANCE) return false;
    const used = new Set();
    let matched = 0;
    for (const line of current) {
      const partner = previous.findIndex((other, at) =>
        !used.has(at) &&
        Math.abs(other.y - line.y) <= STILL_POSITION_TOLERANCE &&
        Math.abs(other.x - line.x) <= STILL_POSITION_TOLERANCE &&
        (other.key === line.key || textSimilarity(other.key, line.key) >= STILL_TEXT_SIMILARITY)
      );
      if (partner < 0) continue;
      used.add(partner);
      matched += 1;
    }
    return matched / Math.max(current.length, previous.length) >= STILL_LINE_RATIO;
  });
}

function clusterDiffs(diffs) {
  const sorted = [...diffs].sort((a, b) => a - b);
  const clusters = [];
  for (const diff of sorted) {
    const last = clusters.at(-1);
    if (last && diff - last.at(-1) <= ANCHOR_CONFIG.shiftTolerance) {
      last.push(diff);
    } else {
      clusters.push([diff]);
    }
  }
  clusters.sort((a, b) => b.length - a.length || a[0] - b[0]);
  return clusters;
}

function clusterVote(diffs) {
  if (!diffs.length) return { shift: 0, votes: 0, total: 0 };
  const clusters = clusterDiffs(diffs);
  const top = clusters[0];
  return {
    shift: top[Math.floor(top.length / 2)],
    votes: top.length,
    total: diffs.length,
  };
}

function anchorLines(lines, fixedBands) {
  const isFixed = line => fixedBands.has(bandForY(line.y));
  return lines.map(line => ({ ...line, anchorKey: normalizeText(line.text) }))
    .filter(line => !isFixed(line) && charLength(line.anchorKey) >= 4);
}

function uniqueBest(candidates, side) {
  const grouped = new Map();
  for (const candidate of candidates) {
    const line = candidate[side];
    if (!grouped.has(line)) grouped.set(line, []);
    grouped.get(line).push(candidate);
  }
  const best = new Map();
  for (const [line, values] of grouped) {
    values.sort((a, b) => b.similarity - a.similarity);
    if (values.length === 1 || values[0].similarity > values[1].similarity) {
      best.set(line, values[0]);
    }
  }
  return best;
}

function anchorPairs(
  previous,
  current,
  fixedBands,
  fuzzySimilarity = ANCHOR_CONFIG.fuzzySimilarity,
) {
  const previousLines = anchorLines(previous, fixedBands);
  const currentLines = anchorLines(current, fixedBands);
  const previousByText = new Map();
  const currentByText = new Map();
  for (const line of previousLines) {
    if (!previousByText.has(line.anchorKey)) previousByText.set(line.anchorKey, []);
    previousByText.get(line.anchorKey).push(line);
  }
  for (const line of currentLines) {
    if (!currentByText.has(line.anchorKey)) currentByText.set(line.anchorKey, []);
    currentByText.get(line.anchorKey).push(line);
  }

  const exact = [];
  const usedPrevious = new Set();
  const usedCurrent = new Set();
  // Preserve the verified exact behavior: one unique previous line can anchor
  // multiple identical current observations. Fuzzy additions alone are 1:1.
  for (const [key, previousMatches] of previousByText) {
    const currentMatches = currentByText.get(key);
    if (previousMatches.length !== 1 || !currentMatches?.length) continue;
    for (const currentLine of currentMatches) {
      exact.push({
        previous: previousMatches[0],
        current: currentLine,
        similarity: 1,
      });
      usedCurrent.add(currentLine);
    }
    usedPrevious.add(previousMatches[0]);
  }

  const candidates = [];
  for (const previousLine of previousLines) {
    if (usedPrevious.has(previousLine)) continue;
    for (const currentLine of currentLines) {
      if (usedCurrent.has(currentLine)) continue;
      const similarity = textSimilarity(
        previousLine.anchorKey,
        currentLine.anchorKey,
      );
      if (similarity >= fuzzySimilarity) {
        candidates.push({
          previous: previousLine,
          current: currentLine,
          similarity,
        });
      }
    }
  }
  const bestPrevious = uniqueBest(candidates, "previous");
  const bestCurrent = uniqueBest(candidates, "current");
  const fuzzy = candidates.filter(candidate =>
    bestPrevious.get(candidate.previous) === candidate &&
    bestCurrent.get(candidate.current) === candidate
  );
  return { exact, fuzzy };
}

function estimateShift(previous, current, fixedBands, options = {}) {
  const useFuzzy = options.fuzzy !== false;
  const fuzzySimilarity = options.fuzzySimilarity ?? ANCHOR_CONFIG.fuzzySimilarity;
  if (!Number.isFinite(fuzzySimilarity) || fuzzySimilarity < 0 ||
      fuzzySimilarity > 1) {
    throw new RangeError("fuzzySimilarity must be between 0 and 1");
  }
  const { exact, fuzzy: fuzzyMatches } = anchorPairs(
    previous,
    current,
    fixedBands,
    fuzzySimilarity,
  );
  const fuzzy = useFuzzy ? fuzzyMatches : [];
  const diff = pair => pair.previous.y - pair.current.y;
  const exactDiffs = exact.map(diff);
  const exactVote = clusterVote(exactDiffs);
  const exactClusters = clusterDiffs(exactDiffs);
  const exactReliable = exactVote.total >= ANCHOR_CONFIG.minAnchor &&
    exactVote.votes / (exactVote.total || 1) >= ANCHOR_CONFIG.minVote;

  if (exactReliable) {
    const top = exactClusters[0];
    const accepted = fuzzy.filter(pair =>
      top.some(value => Math.abs(value - diff(pair)) <= ANCHOR_CONFIG.shiftTolerance)
    );
    const vote = clusterVote([...exactDiffs, ...accepted.map(diff)]);
    return {
      ...vote,
      // Fuzzy evidence may increase the vote count but cannot move a shift that
      // the exact anchors already established on both independent Mac datasets.
      shift: exactVote.shift,
      exactTotal: exact.length,
      fuzzyCandidates: fuzzy.length,
      fuzzyAccepted: accepted.length,
      fuzzyRejected: fuzzy.length - accepted.length,
      fuzzyRescue: false,
    };
  }

  const allDiffs = [...exactDiffs, ...fuzzy.map(diff)];
  const candidateVote = clusterVote(allDiffs);
  const candidateClusters = clusterDiffs(allDiffs);
  const top = candidateClusters[0] ?? [];
  const hasUniqueTop = !candidateClusters[1] ||
    top.length > candidateClusters[1].length;
  const canRescue = top.length >= ANCHOR_CONFIG.minAnchor &&
    top.length / (allDiffs.length || 1) >= ANCHOR_CONFIG.fuzzyRescueVote &&
    hasUniqueTop;
  if (!canRescue) {
    return {
      ...exactVote,
      exactTotal: exact.length,
      fuzzyCandidates: fuzzy.length,
      fuzzyAccepted: 0,
      fuzzyRejected: fuzzy.length,
      fuzzyRescue: false,
      fuzzyCandidateVotes: candidateVote.votes,
      fuzzyCandidateTotal: candidateVote.total,
    };
  }

  const acceptedFuzzy = fuzzy.filter(pair =>
    top.some(value => Math.abs(value - diff(pair)) <= ANCHOR_CONFIG.shiftTolerance)
  );
  return {
    ...candidateVote,
    exactTotal: exact.length,
    fuzzyCandidates: fuzzy.length,
    fuzzyAccepted: acceptedFuzzy.length,
    fuzzyRejected: fuzzy.length - acceptedFuzzy.length,
    fuzzyRescue: true,
    fuzzyCandidateVotes: candidateVote.votes,
    fuzzyCandidateTotal: candidateVote.total,
  };
}

function skippedFrameWarnings(shifts) {
  const warnings = [];
  for (const edge of ["leading", "trailing", "all"]) {
    const entries = shifts
      .map((shift, index) => ({ shift, index }))
      .filter(({ shift }) => shift.skippedEmpty && shift.edge === edge);
    if (!entries.length) continue;
    const count = edge === "all" ? entries.length + 1 : entries.length;
    const where = { leading: "开头", trailing: "末尾", all: "全部" }[edge];
    const names = {
      leading: `${entries[0].shift.from}…${entries.at(-1).shift.from}`,
      trailing: `${entries[0].shift.to}…${entries.at(-1).shift.to}`,
      all: `${entries[0].shift.from}…${entries.at(-1).shift.to}`,
    }[edge];
    const estimatedLines = entries.reduce((sum, { shift }) => sum + (shift.estimatedLines ?? 0), 0);
    warnings.push({
      pair: names,
      index: entries[0].index,
      reasons: [
        `${where}有 ${count} 帧没识别到内容（空白或只有极短文字），已跳过` +
        (estimatedLines ? `；这几帧里的 ${estimatedLines} 行短文字已放在跳过处，这 ${estimatedLines} 行位置是估的` : ""),
      ],
      skipped: count,
    });
  }
  return warnings;
}

function checkAnchors(shifts) {
  const measured = shifts.map((shift, index) => {
    if (shift.skippedEmpty) return null;
    const ratio = shift.total ? shift.votes / shift.total : 0;
    const fuzzyCandidateTotal = shift.fuzzyCandidateTotal ?? 0;
    const fuzzyCandidateVotes = shift.fuzzyCandidateVotes ?? 0;
    const reasons = [];
    if (shift.total === 0) {
      reasons.push(
        fuzzyCandidateTotal
          ? `有模糊候选 ${fuzzyCandidateTotal} 个（最大簇 ${fuzzyCandidateVotes}），` +
            "但未达独立救援门禁；无可采信锚点"
          : "无共同文本（锚点 0，明确无重叠）",
      );
    } else if (shift.total < ANCHOR_CONFIG.minAnchor) {
      reasons.push(
        `精确锚点仅 ${shift.total} 个（1–2，不可单独采信）` +
        (fuzzyCandidateTotal
          ? `；另有模糊候选 ${fuzzyCandidateTotal} 个未达独立救援门禁`
          : ""),
      );
    } else if (ratio < ANCHOR_CONFIG.minVote) {
      reasons.push(
        `位移投票分散（最大簇 ${(ratio * 100).toFixed(0)}% < ` +
        `${ANCHOR_CONFIG.minVote * 100}%）`,
      );
    }
    if (shift.skippedBefore) {
      const lines = shift.skippedLines ?? 0;
      reasons.unshift(
        `中间有 ${shift.skippedBefore} 帧没识别到内容（空白或只有极短文字），已跳过，` +
        "前后两帧直接互算位移" +
        (!lines
          ? ""
          : shift.skippedLinesPlacement === "interpolated"
            ? `；这几帧里的 ${lines} 行短文字按前后两帧位移` +
              `${shift.skippedBefore === 1 ? "的中点" : "等分"}放入`
            : `；这几帧里的 ${lines} 行短文字已放在跳过处，这 ${lines} 行位置是估的`),
      );
    }
    return reasons.length
      ? {
          pair: `${shift.bridgeFrom ?? shift.from}→${shift.to}`,
          index,
          reasons,
          ...(shift.skippedBefore ? { skipped: shift.skippedBefore } : {}),
        }
      : null;
  }).filter(Boolean);
  return [...measured, ...skippedFrameWarnings(shifts)].sort((a, b) => a.index - b.index);
}

/** 实际测过位移（没被跳过）且没有锚点问题的相邻对数量。 */
function countPassedAnchorPairs(shifts, warnings) {
  const warned = new Set(
    warnings.filter(warning => !warning.reasons.every(reason => /已跳过/.test(reason)))
      .map(warning => warning.index),
  );
  return shifts.filter((shift, index) => !shift.skippedEmpty && !warned.has(index)).length;
}

/**
 * 一帧里有没有可以拿来定位的字：去掉疑似固定带之后，至少一行归一化后 ≥ 4 字。
 * 空帧（转场、加载、OCR 全空）或只剩极短碎字的帧没有这种行，和任何帧都测不出位移。
 */
function hasAnchorableContent(frame, fixedBands) {
  return anchorLines(frame.lines, fixedBands).length > 0;
}

function skippedShiftEntry(frames, index, cumulativeShift, extra) {
  return {
    from: frames[index - 1].name,
    to: frames[index].name,
    shift: 0,
    votes: 0,
    total: 0,
    exactTotal: 0,
    fuzzyCandidates: 0,
    fuzzyAccepted: 0,
    fuzzyRejected: 0,
    fuzzyRescue: false,
    cumulativeShift,
    skippedEmpty: true,
    ...extra,
  };
}

function isReliableEstimate(estimate) {
  return estimate.total >= ANCHOR_CONFIG.minAnchor &&
    estimate.votes / (estimate.total || 1) >= ANCHOR_CONFIG.minVote;
}

/**
 * 被跳过的帧自己带的短文字（「好的」「嗯嗯」这类，不在疑似固定带里），按估计的位置放进长图。
 * 誊录宁可多不可少：修 A 之前这些行是留下的。同一位置附近已经放过同样文字的就不再放，
 * 免得同一条短消息在停着的几帧里重复出现。返回实际放进去的行数。
 */
function placeEstimatedLines(placed, frame, gyShift, fixedBands) {
  let kept = 0;
  for (const line of frame.lines) {
    const key = normalizeText(line.text);
    if (!key || fixedBands.has(bandForY(line.y))) continue;
    const gy = line.y + gyShift;
    if (placed.some(other =>
      normalizeText(other.text) === key &&
      Math.abs(other.gy - gy) <= ANCHOR_CONFIG.dedupWindow
    )) continue;
    placed.push({ ...line, gy, estimatedPosition: true });
    kept += 1;
  }
  return kept;
}

function placeFrames(frames, fixedBands, options = {}) {
  // shifts 与相邻帧一一对应（shifts[k] 是第 k 帧→第 k+1 帧），去重按 frameIndex 切片取路径。
  // 没有可定位内容的帧不记成位移 0 参与拼接：跳过它，让它前后两帧直接互算。
  // 跳过的那几对记 skippedEmpty，并抄写跨过它们那一次互算的票数，保证路径可信度一致。
  // 跳过的帧里自己带的短文字照样放进长图：前后互算可信时按位移比例（一帧就是中点）插值，
  // 不可信或在开头、末尾、全部跳过时放在跳过处，并记 estimatedLines 供告警写明「位置是估的」。
  const shifts = Array(Math.max(frames.length - 1, 0)).fill(null);
  // 定位只用疑似固定带之外的行；跳过帧里的短文字只在「真的会删」的固定带上才不放：
  // 帧数不足 8 帧时固定界面本来就不删，落在疑似固定带上的短消息也照常留住（第三轮 3）。
  const dropBands = options.dropBands ?? fixedBands;
  const anchorable = frames.map(frame => hasAnchorableContent(frame, fixedBands));
  const first = anchorable.indexOf(true);
  if (first < 0) {
    const placed = [];
    let estimatedLines = 0;
    for (const frame of frames) {
      estimatedLines += placeEstimatedLines(placed, frame, 0, dropBands);
    }
    for (let index = 1; index < frames.length; index++) {
      shifts[index - 1] = skippedShiftEntry(frames, index, 0, { edge: "all" });
    }
    if (shifts.length) shifts[0].estimatedLines = estimatedLines;
    return { cumulativeShift: 0, placed, shifts, skippedFrameCount: frames.length };
  }

  let cumulativeShift = 0;
  let reference = first;
  let skippedFrameCount = first;
  const placed = frames[first].lines.map(line => ({ ...line, gy: line.y }));
  let leadingLines = 0;
  for (let index = 0; index < first; index++) {
    leadingLines += placeEstimatedLines(placed, frames[index], 0, dropBands);
  }
  for (let index = 1; index <= first; index++) {
    shifts[index - 1] = skippedShiftEntry(frames, index, 0, { edge: "leading" });
  }
  if (first > 0) shifts[0].estimatedLines = leadingLines;

  for (let index = first + 1; index < frames.length; index++) {
    if (!anchorable[index]) {
      skippedFrameCount += 1;
      continue;
    }
    const estimate = estimateShift(
      frames[reference].lines,
      frames[index].lines,
      fixedBands,
      options,
    );
    // 判成「画面没动」的帧，位移就按 0 记：识别框一两个像素的抖动会让投票落在 ±2，
    // 停十几帧就累积成十几像素的漂移，后面的帧整体错位、去重合不上而重复输出。
    if (options.stillFrames?.[index] && reference === index - 1) estimate.shift = 0;
    const skippedBetween = index - reference - 1;
    const interpolate = isReliableEstimate(estimate);
    let skippedLines = 0;
    for (let skipped = reference + 1; skipped < index; skipped++) {
      shifts[skipped - 1] = skippedShiftEntry(frames, skipped, cumulativeShift, {
        votes: estimate.votes,
        total: estimate.total,
      });
      const step = interpolate
        ? Math.round(estimate.shift * (skipped - reference) / (index - reference))
        : 0;
      skippedLines += placeEstimatedLines(
        placed, frames[skipped], cumulativeShift + step, dropBands,
      );
    }
    cumulativeShift += estimate.shift;
    shifts[index - 1] = {
      from: frames[index - 1].name,
      to: frames[index].name,
      ...estimate,
      cumulativeShift,
      ...(skippedBetween
        ? {
            bridgeFrom: frames[reference].name,
            skippedBefore: skippedBetween,
            skippedLines,
            skippedLinesPlacement: interpolate ? "interpolated" : "at-skip",
          }
        : {}),
    };
    for (const line of frames[index].lines) {
      placed.push({ ...line, gy: line.y + cumulativeShift });
    }
    reference = index;
  }
  let trailingLines = 0;
  for (let index = reference + 1; index < frames.length; index++) {
    shifts[index - 1] = skippedShiftEntry(frames, index, cumulativeShift, {
      edge: "trailing",
    });
    trailingLines += placeEstimatedLines(placed, frames[index], cumulativeShift, dropBands);
  }
  if (reference + 1 < frames.length) shifts[reference].estimatedLines = trailingLines;
  return { cumulativeShift, placed, shifts, skippedFrameCount };
}

function boxContainment(a, b) {
  const overlapX = Math.max(
    0,
    Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x),
  );
  const overlapY = Math.max(
    0,
    Math.min(a.gy + a.h, b.gy + b.h) - Math.max(a.gy, b.gy),
  );
  const smallerArea = Math.min(a.w * a.h, b.w * b.h);
  return smallerArea ? (overlapX * overlapY) / smallerArea : 0;
}

function hasReliableShiftPath(a, b, shifts) {
  const low = Math.min(a.frameIndex, b.frameIndex);
  const high = Math.max(a.frameIndex, b.frameIndex);
  return shifts.slice(low, high).every(shift =>
    shift.total >= ANCHOR_CONFIG.minAnchor &&
    shift.votes / (shift.total || 1) >= ANCHOR_CONFIG.minVote
  );
}

function composeFrameObservations(observations) {
  const byFrame = new Map();
  for (const observation of observations) {
    if (!byFrame.has(observation.frameIndex)) byFrame.set(observation.frameIndex, []);
    byFrame.get(observation.frameIndex).push(observation);
  }
  return [...byFrame.values()].map(parts => {
    if (parts.length === 1) return parts[0];
    const ordered = [...parts].sort((left, right) => left.x - right.x);
    const left = Math.min(...ordered.map(line => line.x));
    const right = Math.max(...ordered.map(line => line.x + line.w));
    const top = Math.min(...ordered.map(line => line.y));
    const bottom = Math.max(...ordered.map(line => line.y + line.h));
    const globalTop = Math.min(...ordered.map(line => line.gy));
    const globalBottom = Math.max(...ordered.map(line => line.gy + line.h));
    return {
      ...ordered[0],
      text: ordered.map(line => line.text).join(""),
      x: left,
      y: top,
      w: right - left,
      h: Math.max(bottom - top, globalBottom - globalTop),
      gy: globalTop,
      dedupeParts: ordered.map(line => line.text),
    };
  });
}

function chooseDedupeObservation(
  group,
  majorityConsensus,
  variantSimilarityThreshold,
) {
  const observations = composeFrameObservations(group.observations);
  if (!majorityConsensus || observations.length < 3) {
    return {
      line: group.longerSelected,
      kind: "longer-fallback",
      observations,
    };
  }
  const variants = new Map();
  for (const observation of observations) {
    const key = normalizeText(observation.text);
    if (!variants.has(key)) variants.set(key, []);
    variants.get(key).push(observation);
  }
  const ranked = [...variants.values()].sort((left, right) =>
    right.length - left.length ||
    Math.min(...left.map(line => line.frameIndex)) -
      Math.min(...right.map(line => line.frameIndex))
  );
  const winner = ranked[0];
  if (!winner || winner.length < 3 || winner.length <= observations.length / 2) {
    return {
      line: group.longerSelected,
      kind: "longer-fallback",
      observations,
    };
  }
  const proposedLine = [...winner].sort((left, right) =>
      Number(Boolean(left.dedupeParts)) - Number(Boolean(right.dedupeParts)) ||
      left.frameIndex - right.frameIndex
    )[0];
  const variantSimilarity = textSimilarity(
    normalizeText(proposedLine.text),
    normalizeText(group.longerSelected.text),
  );
  const variantEditDistance = levenshteinDistance(
    normalizeText(proposedLine.text),
    normalizeText(group.longerSelected.text),
  );
  if (normalizeText(proposedLine.text) !==
        normalizeText(group.longerSelected.text) &&
      variantSimilarity < variantSimilarityThreshold) {
    return {
      line: group.longerSelected,
      kind: "unrelated-majority-rejected",
      observations,
      proposedLine,
      variantSimilarity,
      variantEditDistance,
    };
  }
  return {
    line: proposedLine,
    kind: "strict-majority",
    observations,
    proposedLine,
    variantSimilarity,
    variantEditDistance,
  };
}

function dedupePlacedLineGroups(lines, shifts, options = {}) {
  const majorityConsensus = options.majorityConsensus !== false;
  const variantSimilarityThreshold = options.dedupeVariantSimilarity ??
    ANCHOR_CONFIG.dedupeVariantSimilarity;
  if (!Number.isFinite(variantSimilarityThreshold) ||
      variantSimilarityThreshold < 0 || variantSimilarityThreshold > 1) {
    throw new RangeError("dedupeVariantSimilarity must be between 0 and 1");
  }
  const sorted = [...lines].sort((a, b) => a.gy - b.gy || a.x - b.x);
  const groups = [];
  // 位置只靠模糊锚点救援得来的那几对：按这个位置去掉的行逐对计数，供告警用（bug B）。
  const rescueRemovals = new Map();
  for (const line of sorted) {
    if (!normalizeText(line.text)) continue;
    let merged = false;
    for (let index = groups.length - 1; index >= 0; index--) {
      const group = groups[index];
      const previous = group.longerSelected;
      if (Math.abs(previous.gy - line.gy) > ANCHOR_CONFIG.dedupWindow) continue;
      if (previous.frameIndex === line.frameIndex ||
          !hasReliableShiftPath(previous, line, shifts)) continue;
      if (boxContainment(previous, line) < ANCHOR_CONFIG.sameBoxOverlap) continue;
      // 跳过帧里按估计位置放进来的短文字：位置是猜的，只和完全相同的文字合并，
      // 不让它因为框碰巧重叠就被别的行当成 OCR 变体吞掉。
      if ((previous.estimatedPosition || line.estimatedPosition) &&
          normalizeText(previous.text) !== normalizeText(line.text)) continue;
      const low = Math.min(previous.frameIndex, line.frameIndex);
      const high = Math.max(previous.frameIndex, line.frameIndex);
      for (let pathIndex = low; pathIndex < high; pathIndex++) {
        if (shifts[pathIndex]?.fuzzyRescue) {
          rescueRemovals.set(pathIndex, (rescueRemovals.get(pathIndex) ?? 0) + 1);
        }
      }
      group.observations.push(line);
      if (charLength(line.text) > charLength(previous.text)) {
        group.longerSelected = line;
      }
      merged = true;
      break;
    }
    if (!merged) groups.push({ observations: [line], longerSelected: line });
  }

  const selections = groups.map(group => ({
    group,
    ...chooseDedupeObservation(
      group,
      majorityConsensus,
      variantSimilarityThreshold,
    ),
  }));
  return {
    lines: selections.map(selection => selection.line)
      .sort((a, b) => a.gy - b.gy || a.x - b.x),
    stats: {
      candidateGroups: groups.filter(group => group.observations.length > 1).length,
      observationCount: groups.reduce(
        (sum, group) => sum + group.observations.length,
        0,
      ),
      frameObservationCount: selections.reduce(
        (sum, selection) => sum + selection.observations.length,
        0,
      ),
      frameComposedClusters: selections.filter(selection =>
        selection.observations.some(line => line.dedupeParts)
      ).length,
      majorityEligible: selections.filter(
        selection => selection.observations.length >= 3,
      ).length,
      majorityChosen: selections.filter(
        selection => selection.kind === "strict-majority",
      ).length,
      majorityRejectedUnrelated: selections.filter(
        selection => selection.kind === "unrelated-majority-rejected",
      ).length,
      changedSelection: selections.filter(selection =>
        selection.kind === "strict-majority" &&
        selection.line.text !== selection.group.longerSelected.text
      ).length,
      normalizedChangedSelection: selections.filter(selection =>
        selection.kind === "strict-majority" &&
        normalizeText(selection.line.text) !==
          normalizeText(selection.group.longerSelected.text)
      ).length,
      longerFallback: selections.filter(selection =>
        selection.group.observations.length > 1 &&
        selection.kind !== "strict-majority"
      ).length,
      variantSimilarityThreshold,
    },
    rescueRemovals: [...rescueRemovals.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, removed]) => ({ index, removed })),
    details: selections.filter(selection =>
      selection.kind === "strict-majority" ||
      selection.kind === "unrelated-majority-rejected"
    ).map(selection => ({
      kind: selection.kind,
      selectedText: selection.line.text,
      longerText: selection.group.longerSelected.text,
      proposedText: selection.proposedLine.text,
      variantSimilarity: selection.variantSimilarity,
      variantEditDistance: selection.variantEditDistance,
      observationCount: selection.observations.length,
    })),
  };
}

function dedupePlacedLines(lines, shifts, options = {}) {
  return dedupePlacedLineGroups(lines, shifts, options).lines;
}

/**
 * 帧数不足、固定界面不删的时候（第三轮 4）：标题栏、状态栏、输入框这类字在每个滚动位置都出现一次，
 * 停在几个位置就重复几行（6 个位置各停 4 帧，重复十几行；main 上按固定界面删掉是 0 行）。
 * 一行算界面字要同时满足：落在疑似固定带上；同样的文字在屏幕上的纵、横坐标都相同（差不超过几个像素）；
 * 出现的滚动位置数不少于「画面不同的帧数 × fixedRatio」（至少两个）。这样的行只留最上面一份，其余行为不变。
 * 后两个条件是为了不误删正文：滚动后恰好落在同一屏幕高度的几条相同短消息（「好的」），
 * 发言人不同时横坐标不同，而且不会每个滚动位置都在；界面字两样都满足。
 * 聊天里真的重复发的同一句话，在同一帧里纵坐标不同，滚动后屏幕纵坐标也跟着变，不会被合并。
 */
function collapseRepeatedInterfaceLines(lines, candidateFixedBands, movingFrameCount = 2) {
  const minPositions = Math.max(2, Math.ceil(ANCHOR_CONFIG.fixedRatio * movingFrameCount));
  const groups = [];
  for (const line of lines) {
    if (!candidateFixedBands.has(bandForY(line.y))) continue;
    const key = normalizeText(line.text);
    const group = groups.find(item =>
      item.key === key &&
      Math.abs(item.y - line.y) <= STILL_POSITION_TOLERANCE &&
      Math.abs(item.x - line.x) <= STILL_POSITION_TOLERANCE
    );
    if (group) group.lines.push(line);
    else groups.push({ key, x: line.x, y: line.y, lines: [line] });
  }
  const drop = new Set();
  for (const group of groups) {
    const positions = [];
    for (const line of group.lines) {
      if (!positions.some(gy => Math.abs(gy - line.gy) <= STILL_POSITION_TOLERANCE)) positions.push(line.gy);
    }
    if (positions.length < minPositions) continue;
    const ordered = [...group.lines].sort((a, b) => a.gy - b.gy || a.frameIndex - b.frameIndex);
    for (const line of ordered.slice(1)) drop.add(line);
  }
  return { lines: lines.filter(line => !drop.has(line)), collapsed: drop.size };
}

function analyzeAnchorFrames(frames, options = {}) {
  if (!Array.isArray(frames) || frames.length < 2) {
    throw new RangeError("文本锚点路径至少需要 2 帧");
  }
  // 固定界面只在画面不同的帧之间统计：停着没动的帧不算数，只剩一帧画面时什么都不当固定界面。
  const still = stillFrameFlags(frames);
  const movingFrames = frames.filter((_, index) => !still[index]);
  const stillFrameCount = frames.length - movingFrames.length;
  const candidateFixedBands = movingFrames.length >= 2 ? findFixedBands(movingFrames) : new Set();
  // 帧数不够时，疑似固定界面的带仍然不拿来当锚点（状态栏时间这类每帧同位置的字
  // 会给位移 0 投票），但不再据此删行：分不清是固定界面还是碰巧同高的两条内容。
  const tooFewFrames = movingFrames.length < ANCHOR_CONFIG.fixedMinFrames;
  const fixedBands = tooFewFrames ? new Set() : candidateFixedBands;
  const frameCountText = stillFrameCount
    ? `画面不同的只有 ${movingFrames.length} 帧（共 ${frames.length} 帧，其余 ${stillFrameCount} 帧画面没动）`
    : `只有 ${frames.length} 帧`;
  const placedResult = placeFrames(frames, candidateFixedBands, { ...options, stillFrames: still, dropBands: fixedBands });
  const isFixed = line => fixedBands.has(bandForY(line.y));
  const content = placedResult.placed.filter(
    line => !isFixed(line) && normalizeText(line.text),
  );
  const interface_ = tooFewFrames
    ? collapseRepeatedInterfaceLines(content, candidateFixedBands, movingFrames.length)
    : { lines: content, collapsed: 0 };
  // 这条只是提示（内容一行没少），不计入结果的 status；合并掉的界面字有几行顺带说明，没有就不写。
  const layoutWarnings = tooFewFrames && candidateFixedBands.size
    ? [
        `${frameCountText}，少于 ${ANCHOR_CONFIG.fixedMinFrames} 帧时分不清固定界面和正文，` +
        `疑似固定界面的 ${candidateFixedBands.size} 条横带没有删除；` +
        "标题栏、状态栏、输入框的字可能重复出现在输出里，录长一点可避免。" +
        (interface_.collapsed ? `重复的界面字 ${interface_.collapsed} 行只留了一份。` : ""),
      ]
    : [];
  const deduped = dedupePlacedLineGroups(interface_.lines, placedResult.shifts);
  const anchorWarnings = checkAnchors(placedResult.shifts);
  // bug B 只告警不改逻辑：零重叠、模板相似的两帧可能被模糊救援定成假位移，
  // 去重随之把对面帧的行当重影删掉。随机评论区形状 2 万次未触发，所以不改去重，
  // 只在确实走了救援路径、又按它删了行时说一声。
  const dedupeWarnings = deduped.rescueRemovals.map(({ index, removed }) => {
    const shift = placedResult.shifts[index];
    return `${shift.bridgeFrom ?? shift.from}→${shift.to}: ` +
      `这一对没有足够的完全相同文本，只靠相似文本（模糊锚点）定位，按这个位置去掉了 ${removed} 行重复；` +
      "如果两帧其实没有重叠（比如格式相同、只差一两个字的评论或通知），这些行可能被误删。";
  });
  return {
    ...placedResult,
    fixedBands,
    candidateFixedBands,
    layoutWarnings,
    stillFrameCount,
    collapsedInterfaceLines: interface_.collapsed,
    contentLineCount: content.length,
    uniqueLines: deduped.lines,
    dedupeStats: deduped.stats,
    dedupeDetails: deduped.details,
    anchorWarnings,
    dedupeWarnings,
    anchorPassedCount: countPassedAnchorPairs(placedResult.shifts, anchorWarnings),
  };
}

function findAlignPeaks(lines) {
  // Alignment peaks must be geometrically plausible: left-aligned text begins
  // in the left half, while right-aligned text ends in the right half.
  // Dense ML Kit sampling otherwise lets repeated middle-screen fragments win.
  const width = Math.max(...lines.map(line => line.x + line.w), 1);
  const midpoint = width / 2;
  const leftCounts = new Map();
  const rightCounts = new Map();
  for (const line of lines) {
    if (Array.from(line.text).length < 2) continue;
    if (line.x < midpoint) {
      leftCounts.set(line.x, (leftCounts.get(line.x) ?? 0) + 1);
    }
    const right = line.x + line.w;
    if (right > midpoint) {
      rightCounts.set(right, (rightCounts.get(right) ?? 0) + 1);
    }
  }
  const peak = counts =>
    [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? [NaN, 0];
  return { left: peak(leftCounts)[0], right: peak(rightCounts)[0] };
}

/**
 * Keep a group-chat display name separate from the message body when Vision / ML
 * Kit returned it as its own top row. This is deliberately geometry-only: no
 * name dictionaries, punctuation guesses, or text normalization are involved.
 *
 * `group.text` remains the lossless legacy representation. Callers may use the
 * optional nickname field only after the bubble is independently classified as
 * an incoming message; every rejected layout therefore falls back byte-for-byte.
 */
function attachWechatNicknameFields(groups, peaks, options = {}) {
  const leftHit = line =>
    Math.abs(line.x - peaks.left) <= ANCHOR_CONFIG.alignTolerance;
  const rightHit = line =>
    Math.abs(line.x + line.w - peaks.right) <= ANCHOR_CONFIG.alignTolerance;

  const pairKind = (nicknameRow, bodyRow) => {
    if (!nicknameRow || !bodyRow ||
        !leftHit(nicknameRow) || rightHit(nicknameRow) ||
        !leftHit(bodyRow)) {
      return null;
    }
    const nicknameInset = peaks.left - nicknameRow.x;
    const bodyDelta = bodyRow.x - peaks.left;
    const dx = bodyRow.x - nicknameRow.x;
    const dy = bodyRow.gy - nicknameRow.gy;
    const common =
      nicknameInset >= 14 && nicknameInset <= 30 &&
      nicknameRow.h >= 16 && nicknameRow.h <= 27 &&
      dy >= 44 && dy <= 56;
    if (!common) return null;
    if (bodyDelta >= -2 && bodyDelta <= 2 &&
        bodyRow.h >= 26 && bodyRow.h <= 37 && dx >= 14) {
      return "separate-top-line";
    }
    // A long body line can make ML Kit extend its box 3–11px left of the
    // normal body peak. Its much larger glyph box keeps this second tier from
    // accepting the small quote/OCR fragments seen in the device bundle.
    if (options.wideBody !== false &&
        bodyDelta >= -11 && bodyDelta <= -3 &&
        bodyRow.h >= 31 && bodyRow.h <= 37 &&
        bodyRow.h - nicknameRow.h >= 5 && dx >= 7) {
      return "separate-top-line-wide-body";
    }
    return null;
  };

  let highConfidenceCount = 0;
  let wideBodyCount = 0;
  let internalSplitCount = 0;
  const annotated = groups.map(group => {
    const matches = new Map();
    for (let index = 0; index < group.rows.length - 1; index++) {
      if (index > 0 && options.internal === false) continue;
      const kind = pairKind(group.rows[index], group.rows[index + 1]);
      if (kind) matches.set(index, kind);
    }
    const starts = [
      0,
      ...[...matches.keys()].filter(index => index > 0),
      group.rows.length,
    ].sort((left, right) => left - right);
    const messageSegments = [];
    for (let index = 0; index < starts.length - 1; index++) {
      const start = starts[index];
      const rows = group.rows.slice(start, starts[index + 1]);
      const segment = {
        rows,
        text: rows.map(row => row.text).join(""),
        nickname: null,
      };
      const kind = matches.get(start);
      if (kind) {
        const bodyText = rows.slice(1).map(row => row.text).join("");
        segment.nickname = {
          text: rows[0].text,
          bodyText,
          kind,
        };
        if (segment.nickname.text + segment.nickname.bodyText !== segment.text) {
          segment.nickname = null;
        } else if (kind === "separate-top-line-wide-body") {
          wideBodyCount += 1;
        } else {
          highConfidenceCount += 1;
        }
      }
      messageSegments.push(segment);
    }
    if (messageSegments.map(segment => segment.text).join("") !== group.text) {
      return {
        ...group,
        nickname: null,
        messageSegments: [{ rows: group.rows, text: group.text, nickname: null }],
      };
    }
    internalSplitCount += Math.max(0, messageSegments.length - 1);
    return {
      ...group,
      nickname: messageSegments.length === 1
        ? messageSegments[0].nickname
        : null,
      messageSegments,
    };
  });

  return {
    groups: annotated,
    candidateCount: highConfidenceCount + wideBodyCount,
    highConfidenceCount,
    wideBodyCount,
    internalSplitCount,
  };
}

function prepareWechatMessages(lines) {
  const peaks = findAlignPeaks(lines);
  const leftHit = line =>
    Math.abs(line.x - peaks.left) <= ANCHOR_CONFIG.alignTolerance;
  const rightHit = line =>
    Math.abs(line.x + line.w - peaks.right) <= ANCHOR_CONFIG.alignTolerance;

  const groups = [];
  for (const line of lines) {
    // 时间戳、撤回提示这类系统行居中显示，靠「既不左对齐也不右对齐」去掉；
    // 不按词面猜时间：左右对齐的气泡里正文恰好是「7:30」也是一条消息。
    if (!leftHit(line) && !rightHit(line)) continue;
    let current = null;
    let bestDy = Infinity;
    let bestDx = Infinity;
    for (let index = groups.length - 1; index >= 0; index--) {
      const group = groups[index];
      const dy = line.gy - group.lastY;
      const dx = Math.abs(line.x - group.lastX);
      if (dy >= 0 && dy < ANCHOR_CONFIG.mergeDy &&
          dx < ANCHOR_CONFIG.mergeDx &&
          (dy < bestDy || (dy === bestDy && dx < bestDx))) {
        current = group;
        bestDy = dy;
        bestDx = dx;
      }
    }
    if (current) {
      current.rows.push(line);
      current.rows.sort((a, b) => a.gy - b.gy || a.x - b.x);
      current.text = current.rows.map(row => row.text).join("");
      current.lastY = Math.max(...current.rows.map(row => row.gy));
      current.lastX = line.x;
    } else {
      groups.push({
        rows: [line],
        text: line.text,
        gy: line.gy,
        lastY: line.gy,
        lastX: line.x,
      });
    }
  }

  const nicknameResult = attachWechatNicknameFields(groups, peaks);
  const annotatedGroups = nicknameResult.groups;
  const labels = Array(annotatedGroups.length).fill(null);
  const kinds = Array(groups.length).fill("");
  const sampleRows = [];
  for (let index = 0; index < annotatedGroups.length; index++) {
    const rows = annotatedGroups[index].rows;
    const hasLeft = rows.some(leftHit);
    const hasRight = rows.some(rightHit);
    if (hasRight && !hasLeft) {
      labels[index] = "me";
      kinds[index] = "definite-right";
    } else if (hasLeft && !hasRight) {
      labels[index] = "them";
      kinds[index] = "definite-left";
    } else if (hasLeft && hasRight) {
      kinds[index] = "pixel-pending";
      const row = [...rows].sort((a, b) => b.w * b.h - a.w * a.h)[0];
      sampleRows.push({ id: `bubble-${index}`, groupIndex: index, row });
    }
  }
  return {
    groups: annotatedGroups,
    kinds,
    labels,
    peaks,
    sampleRows,
    nicknameCandidateCount: nicknameResult.candidateCount,
    nicknameHighConfidenceCount: nicknameResult.highConfidenceCount,
    nicknameWideBodyCount: nicknameResult.wideBodyCount,
    nicknameInternalSplitCount: nicknameResult.internalSplitCount,
  };
}

function makeRegionRequests(prepared, frameUris) {
  return prepared.sampleRows.map(({ id, groupIndex, row }) => {
    const uri = frameUris[row.frameIndex];
    if (!uri) throw new Error(`找不到 frameIndex=${row.frameIndex} 对应的抽帧文件`);
    const x = Math.max(0, Math.floor(row.x));
    const y = Math.max(0, Math.floor(row.y));
    const right = Math.ceil(row.x + row.w);
    const bottom = Math.ceil(row.y + row.h);
    if (right <= x || bottom <= y) throw new Error(`气泡 ${groupIndex + 1} 的文本框无效`);
    return {
      id,
      groupIndex,
      frameIndex: row.frameIndex,
      uri,
      x,
      y,
      width: right - x,
      height: bottom - y,
    };
  });
}

function finalizeWechatMessages(prepared, samples) {
  const labels = [...prepared.labels];
  const kinds = [...prepared.kinds];
  const byId = new Map((samples ?? []).map(sample => [sample.id, sample]));
  const warnings = [];
  const usedSamples = [];

  for (const pending of prepared.sampleRows) {
    const rawSample = byId.get(pending.id) ?? {
      id: pending.id,
      side: null,
      errorCode: "E_RESULT_MISSING",
      error: "原生采样没有返回结果",
    };
    const sample = {
      ...rawSample,
      frameIndex: rawSample.frameIndex ?? pending.row.frameIndex,
    };
    usedSamples.push(sample);
    if (sample?.side === "me" || sample?.side === "them") {
      labels[pending.groupIndex] = sample.side;
      kinds[pending.groupIndex] = "pixel-color";
      continue;
    }
    kinds[pending.groupIndex] = sample?.error ? "pixel-error" : "pixel-unresolved";
    const detail = sample?.error
      ? `采样失败：${sample.error}`
      : `底色未判定${sample?.rgb ? `（RGB ${sample.rgb.join(",")}）` : ""}`;
    warnings.push(`气泡 ${pending.groupIndex + 1} ${detail}，该气泡未输出。`);
  }

  const resolved = usedSamples.filter(
    sample => sample.side === "me" || sample.side === "them",
  );
  return {
    markdown: prepared.groups.map((group, index) => {
      const side = labels[index];
      if (!side) return null;
      if (side === "them") {
        return (group.messageSegments ?? [{ text: group.text, nickname: group.nickname }])
          .map(segment => segment.nickname
            ? `[${segment.nickname.text}] ${segment.nickname.bodyText}`
            : `[对方] ${segment.text}`)
          .join("\n");
      }
      return `[我] ${group.text}`;
    }).filter(Boolean).join("\n"),
    speakerWarnings: warnings,
    speakerSamples: usedSamples,
    speakerStats: {
      dual: prepared.sampleRows.length,
      pixelResolved: resolved.length,
      pixelMe: resolved.filter(sample => sample.side === "me").length,
      pixelThem: resolved.filter(sample => sample.side === "them").length,
      pixelUnresolved: prepared.sampleRows.length - resolved.length,
      pixelErrors: usedSamples.filter(sample => sample.error).length,
      decodedPixels: usedSamples.reduce(
        (sum, sample) => sum + (Number(sample.decodedPixels) || 0),
        0,
      ),
      sampledPixels: usedSamples.reduce(
        (sum, sample) => sum + (Number(sample.sampledPixels) || 0),
        0,
      ),
      nicknameCandidates: prepared.nicknameCandidateCount ??
        prepared.groups.filter(group => group.nickname).length,
      nicknameHighConfidence: prepared.nicknameHighConfidenceCount ?? 0,
      nicknameWideBody: prepared.nicknameWideBodyCount ?? 0,
      nicknameInternalSplits: prepared.nicknameInternalSplitCount ?? 0,
      nicknameApplied: prepared.groups.reduce((sum, group, index) =>
        sum + (labels[index] === "them"
          ? (group.messageSegments ?? []).filter(segment => segment.nickname).length
          : 0), 0),
    },
  };
}

function renderPlain(lines) {
  const rows = [];
  for (const line of lines) {
    const row = rows.at(-1);
    if (!row || line.gy - row.gy >= 18) {
      rows.push({ gy: line.gy, parts: [line] });
    } else {
      row.parts.push(line);
    }
  }
  return rows.map(row =>
    row.parts.sort((a, b) => a.x - b.x)
      .map(part => part.dedupeParts?.join(" ") ?? part.text)
      .join(" "),
  ).join("\n");
}

module.exports = {
  ANCHOR_CONFIG,
  analyzeAnchorFrames,
  attachWechatNicknameFields,
  bandForY,
  boxContainment,
  checkAnchors,
  clusterVote,
  collectFrameLines,
  dedupePlacedLines,
  dedupePlacedLineGroups,
  estimateShift,
  finalizeWechatMessages,
  findAlignPeaks,
  findFixedBands,
  makeRegionRequests,
  levenshteinDistance,
  normalizeText,
  prepareWechatMessages,
  renderPlain,
  textSimilarity,
};
