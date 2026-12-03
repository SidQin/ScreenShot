#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
align-image-measure.py — 只测「最终输出图」与 GT 的差异（设计 6.2 指标 1–5）

铁律：本脚本 **不读取** positions[] / d / ncc / d_est / 行距分布等任何中间量。
输入只有三样：GT.png、输出图 out.png、meta.json（仅取 gtWidth/gtHeight/seams/headerH
等几何信息，用于确定「接缝坐标」与「图像尺寸」；不读对齐算法结果）。

依赖：Python3 + Pillow 13（Node 侧 canvas/sharp/pngjs/jpeg-js 全部缺失，故用 Pillow）。

指标：
  1 ghostRate        接缝 ±12px 窗口平均通道绝对差 > 18 的重影接缝占比
  2 misalignedRatio  输出图与 GT 不符像素占比（排除 hint 橙带），阈值 mean|Δ|>18
  3 boundary         水平边界序列保真（重复/缺失/塌陷/间距差）
  4 heightFidelity   |outH - gtH| / gtH
  5 forgedContent    hint 带内不得有文字/高频结构
  + reference        若给 --out-ref，对「真值 positions 的对照输出图」做同样测量（噪声地板）

用法：
  python3 scripts/align-image-measure.py --gt gt.png --out out.png --meta meta.json \
      [--out-ref ref.png] [--json metrics.json] [--diff-png diff.png]
"""
import argparse
import json
import math
import os
import sys

from PIL import Image, ImageChops, ImageStat

GHOST_WINDOW = 12          # 接缝 ±12px
GHOST_THRESHOLD = 18       # 平均通道绝对差
MISMATCH_THRESHOLD = 18    # 单像素平均通道绝对差
EDGE_MIN_SEP = 4
BOUNDARY_MATCH_PX = 2


def _row_profile(gray_img, op):
    """把 L 图按行压成 1×H 的均值/计数剖面（Pillow C 实现，避免纯 Python 像素循环）。"""
    w, h = gray_img.size
    if h <= 0:
        return []
    if op == 'box':
        r = gray_img.resize((1, h), Image.Resampling.BOX)
        # Pillow 13: getdata() 已弃用，优先用 get_flattened_data()
        if hasattr(r, 'get_flattened_data'):
            return list(r.get_flattened_data())
        return list(r.getdata())
    raise ValueError(op)


def _padded_pair(gt, out):
    """把 out 补/裁到 GT 尺寸，返回 (gt, outPadded, gtH, outH, missingRows, extraRows)。"""
    gw, gh = gt.size
    ow, oh = out.size
    if ow != gw:
        # 宽度不一致时按 min 宽裁齐，并记入报告
        w = min(gw, ow)
        gt = gt.crop((0, 0, w, gh))
        out = out.crop((0, 0, w, oh))
        gw = w
    padded = Image.new('RGB', (gw, gh), (255, 255, 255))
    take = min(oh, gh)
    padded.paste(out.crop((0, 0, gw, take)), (0, 0))
    return gt, padded, gh, oh, max(0, gh - oh), max(0, oh - gh)


def _hint_mask(out_rgb):
    """识别 paintGapBand 的橙色提示带 rgba(255,138,0,0.32) / 边框 rgba(224,88,0,0.95)。"""
    r, g, b = out_rgb.split()
    rm = r.point(lambda v: 255 if v > 195 else 0)
    gm = g.point(lambda v: 255 if 55 <= v <= 225 else 0)
    bm = b.point(lambda v: 255 if v < 145 else 0)
    rg = ImageChops.subtract(r, g).point(lambda v: 255 if v > 45 else 0)
    return ImageChops.multiply(ImageChops.multiply(ImageChops.multiply(rm, gm), bm), rg)


def _edge_sequence(rgb):
    gray = rgb.convert('L')
    w, h = gray.size
    if h < 4:
        return []
    d = ImageChops.difference(gray.crop((0, 0, w, h - 1)), gray.crop((0, 1, w, h)))
    prof = _row_profile(d, 'box')
    mean = sum(prof) / max(1, len(prof))
    thresh = max(6.0, mean * 1.6)
    peaks = []
    for y in range(2, len(prof) - 2):
        if prof[y] >= thresh and prof[y] >= prof[y - 1] and prof[y] >= prof[y + 1]:
            if not peaks or y - peaks[-1] >= EDGE_MIN_SEP:
                peaks.append(y)
    return peaks


def _compare_edges(a, b):
    """a=GT 边界序列, b=输出边界序列。返回重复/缺失/间距差数值。

    重复边界 = 多条 GT 边界吸附到同一条输出边界（行距塌陷/内容被压缩时的典型形态）。
    """
    matched = 0
    duplicate = 0
    used_out = {}
    pairs = []
    for y in a:
        best, best_d = None, 10 ** 9
        for j, z in enumerate(b):
            dist = abs(y - z)
            if dist < best_d:
                best, best_d = j, dist
        if best is not None and best_d <= BOUNDARY_MATCH_PX:
            matched += 1
            pairs.append((y, b[best]))
            if best in used_out:
                duplicate += 1
            else:
                used_out[best] = 0
            used_out[best] += 1
    missing = len(a) - matched
    spacing_diffs = []
    for i in range(1, len(pairs)):
        ga = pairs[i][0] - pairs[i - 1][0]
        ob = pairs[i][1] - pairs[i - 1][1]
        spacing_diffs.append(abs(ga - ob))
    collapsed = sum(1 for d in spacing_diffs if d > 1)
    return {
        'gtBoundaryCount': len(a),
        'outBoundaryCount': len(b),
        'matchedBoundaries': matched,
        'duplicateBoundaries': duplicate,
        'missingBoundaries': missing,
        'collapsedSpacingCount': collapsed,
        'maxSpacingDiffPx': max(spacing_diffs) if spacing_diffs else 0,
        'meanSpacingDiffPx': round(sum(spacing_diffs) / len(spacing_diffs), 3) if spacing_diffs else 0
    }


def measure(gt_path, out_path, meta, args, ref_path=None):
    gt = Image.open(gt_path).convert('RGB')
    out = Image.open(out_path).convert('RGB')
    gt, outP, gtH, outH, missingRows, extraRows = _padded_pair(gt, out)
    W = gt.size[0]

    diff = ImageChops.difference(gt, outP)
    dr, dg, db = diff.split()
    # 平均通道绝对差的逐行剖面（未做 255 截断）
    rprof = _row_profile(dr, 'box')
    gprof = _row_profile(dg, 'box')
    bprof = _row_profile(db, 'box')
    rowMean = [(rprof[i] + gprof[i] + bprof[i]) / 3.0 for i in range(gtH)]

    # 单像素平均|Δ| > 18  <=>  三通道绝对差之和 > 54
    diffSum = ImageChops.add(ImageChops.add(dr, dg), db)
    mismatchMask = diffSum.point(lambda v: 255 if v > 3 * MISMATCH_THRESHOLD else 0)
    misProf = _row_profile(mismatchMask, 'box')       # 0..255 => 行内占比

    hint = _hint_mask(outP)
    hintProf = _row_profile(hint, 'box')
    hintRows = [y for y in range(gtH) if hintProf[y] > 127]   # >50% 行像素是橙色

    # 内容（墨迹）掩膜：GT 或输出任一有墨迹的像素。白底表格整行平均会被留白稀释，
    # 故在字面量指标之外补充「墨迹加权」口径，仍然只测输出图与 GT 的像素差。
    gtGray = gt.convert('L')
    outGray = outP.convert('L')
    inkUnion = ImageChops.lighter(
        gtGray.point(lambda v: 255 if v < 220 else 0),
        outGray.point(lambda v: 255 if v < 220 else 0)
    )

    # ── 指标 1：接缝重影率（设计 6.2 字面定义：窗口平均通道绝对差 > 18） ──
    seams = [int(s) for s in meta.get('seams', [])]
    seam_diffs = []
    seam_ink_diffs = []          # 墨迹加权窗口平均通道绝对差
    seam_mismatch_ratios = []    # 窗口内 mean|Δ|>18 的像素占比
    for s in seams:
        y0, y1 = max(0, s - GHOST_WINDOW), min(gtH, s + GHOST_WINDOW + 1)
        if y1 <= y0:
            seam_diffs.append(255.0); seam_ink_diffs.append(255.0); seam_mismatch_ratios.append(1.0)
            continue
        seam_diffs.append(round(sum(rowMean[y0:y1]) / (y1 - y0), 3))
        wdiff = diff.crop((0, y0, W, y1))
        wink = inkUnion.crop((0, y0, W, y1))
        ink_pixels = wink.histogram()[255]
        if ink_pixels > 0:
            st = ImageStat.Stat(wdiff, wink).mean
            seam_ink_diffs.append(round(sum(st) / 3.0, 3))
        else:
            seam_ink_diffs.append(0.0)
        mm = mismatchMask.crop((0, y0, W, y1))
        seam_mismatch_ratios.append(round(ImageStat.Stat(mm).mean[0] / 255.0, 5))
    ghostSeams = sum(1 for d in seam_diffs if d > GHOST_THRESHOLD)
    ghostSeamsInk = sum(1 for d in seam_ink_diffs if d > GHOST_THRESHOLD)
    seamsBeyondOutput = sum(1 for s in seams if s >= outH)
    seam_sorted = sorted(seam_diffs, reverse=True)
    seam_summary = {
        'count': len(seam_diffs),
        'mean': round(sum(seam_diffs) / len(seam_diffs), 3) if seam_diffs else 0,
        'median': round(seam_diffs[len(seam_diffs) // 2], 3) if seam_diffs else 0,
        'max': round(seam_sorted[0], 3) if seam_sorted else 0,
        'p90': round(seam_sorted[max(0, int(len(seam_sorted) * 0.1))], 3) if seam_sorted else 0,
        'worst10': [round(v, 2) for v in seam_sorted[:10]]
    }
    ink_sorted = sorted(seam_ink_diffs, reverse=True)
    ink_summary = {
        'count': len(seam_ink_diffs),
        'mean': round(sum(seam_ink_diffs) / len(seam_ink_diffs), 3) if seam_ink_diffs else 0,
        'median': round(seam_ink_diffs[len(seam_ink_diffs) // 2], 3) if seam_ink_diffs else 0,
        'max': round(ink_sorted[0], 3) if ink_sorted else 0,
        'p90': round(ink_sorted[max(0, int(len(ink_sorted) * 0.1))], 3) if ink_sorted else 0,
        'worst10': [round(v, 2) for v in ink_sorted[:10]]
    }

    # ── 指标 2：错位像素占比（排除 hint 橙带） ──
    total_pixels = W * gtH
    mismatched = 0
    hint_excluded_pixels = 0
    for y in range(gtH):
        cnt = misProf[y] / 255.0 * W
        if y in hintRows:
            hint_excluded_pixels += cnt
        else:
            mismatched += cnt
    misaligned_ratio = mismatched / max(1, total_pixels)

    # ── 指标 3：行/卡片边界保真 ──
    gt_edges = _edge_sequence(gt)
    out_edges = _edge_sequence(outP)
    boundary = _compare_edges(gt_edges, out_edges)

    # ── 指标 4：总高度保真 ──
    height_fidelity = abs(outH - gtH) / max(1, gtH)

    # ── 指标 5：hint 带内无伪造内容 ──
    gray = outP.convert('L')
    dark_ratios, hf_energies = [], []
    for y in hintRows:
        row = gray.crop((0, y, W, y + 1))
        dark = row.point(lambda v: 255 if v < 100 else 0)
        dark_ratios.append(dark.histogram()[255] / max(1, W))
        shifted = ImageChops.offset(row, -1, 0)
        hf = ImageStat.Stat(ImageChops.difference(row, shifted)).mean[0]
        hf_energies.append(hf)
    forged_rows = sum(1 for i in range(len(hintRows))
                      if dark_ratios[i] > 0.02 or hf_energies[i] > 12)
    forged = {
        'hintRowCount': len(hintRows),
        'hintRowsFirst10': hintRows[:10],
        'maxDarkPixelRatio': round(max(dark_ratios), 5) if dark_ratios else 0,
        'maxHighFreqEnergy': round(max(hf_energies), 3) if hf_energies else 0,
        'forgedRows': forged_rows
    }

    global_diff = ImageStat.Stat(diff).mean
    result = {
        'gtSize': [W, gtH],
        'outSize': [W, outH],
        'missingRows': missingRows,
        'extraRows': extraRows,
        'paddedForComparison': outH < gtH,
        'globalMeanAbsDiff': round(sum(global_diff) / 3.0, 3),
        'metric1_ghostRate': round(ghostSeams / max(1, len(seam_diffs)), 5),
        'metric1_ghostSeams': ghostSeams,
        'metric1_totalSeams': len(seam_diffs),
        'metric1_seamWindowMeanAbsDiff': seam_summary,
        'metric1b_inkWeightedGhostRate': round(ghostSeamsInk / max(1, len(seam_ink_diffs)), 5),
        'metric1b_inkWeightedGhostSeams': ghostSeamsInk,
        'metric1b_seamInkWindowMeanAbsDiff': ink_summary,
        'metric1c_seamMismatchPixelRatioMean': round(sum(seam_mismatch_ratios) / max(1, len(seam_mismatch_ratios)), 5),
        'metric1c_seamMismatchPixelRatioMax': round(max(seam_mismatch_ratios), 5) if seam_mismatch_ratios else 0,
        'metric1d_seamsBeyondOutput': seamsBeyondOutput,
        'metric2_misalignedPixelRatio': round(misaligned_ratio, 6),
        'metric2_misalignedPixels': int(round(mismatched)),
        'metric2_totalPixels': total_pixels,
        'metric2_hintExcludedMismatchPixels': int(round(hint_excluded_pixels)),
        'metric3_boundary': boundary,
        'metric4_heightFidelity': round(height_fidelity, 6),
        'metric4_heightDiffPx': outH - gtH,
        'metric5_forgedContent': forged,
        'thresholds': {
            'ghostWindowPx': GHOST_WINDOW,
            'ghostMeanAbsDiff': GHOST_THRESHOLD,
            'mismatchMeanAbsDiff': MISMATCH_THRESHOLD,
            'boundaryMatchPx': BOUNDARY_MATCH_PX
        }
    }

    # ── 噪声地板：真值 positions 的对照输出图（同样是「最终输出图」测量） ──
    if ref_path and os.path.exists(ref_path):
        ref = Image.open(ref_path).convert('RGB')
        gt2, refP, gtH2, refH, _, _ = _padded_pair(gt, ref)
        d2 = ImageChops.difference(gt2, refP)
        dr2, dg2, db2 = d2.split()
        rp2 = _row_profile(dr2, 'box')
        gp2 = _row_profile(dg2, 'box')
        bp2 = _row_profile(db2, 'box')
        rowMean2 = [(rp2[i] + gp2[i] + bp2[i]) / 3.0 for i in range(gtH2)]
        ref_ink = ImageChops.lighter(
            gtGray.point(lambda v: 255 if v < 220 else 0),
            refP.convert('L').point(lambda v: 255 if v < 220 else 0)
        )
        ref_seam_diffs = []
        ref_ink_diffs = []
        for s in seams:
            y0, y1 = max(0, s - GHOST_WINDOW), min(gtH2, s + GHOST_WINDOW + 1)
            if y1 <= y0:
                ref_seam_diffs.append(255.0); ref_ink_diffs.append(255.0); continue
            ref_seam_diffs.append(round(sum(rowMean2[y0:y1]) / (y1 - y0), 3))
            wink = ref_ink.crop((0, y0, W, y1))
            if wink.histogram()[255] > 0:
                st = ImageStat.Stat(d2.crop((0, y0, W, y1)), wink).mean
                ref_ink_diffs.append(round(sum(st) / 3.0, 3))
            else:
                ref_ink_diffs.append(0.0)
        sum2 = ImageChops.add(ImageChops.add(dr2, dg2), db2)
        mask2 = sum2.point(lambda v: 255 if v > 3 * MISMATCH_THRESHOLD else 0)
        mis2 = _row_profile(mask2, 'box')
        hint2 = _hint_mask(refP)
        hintProf2 = _row_profile(hint2, 'box')
        mism2 = sum(mis2[y] / 255.0 * W for y in range(gtH2) if hintProf2[y] <= 127)
        result['reference_outputImage'] = {
            'note': '真值 positions 走同一 JPEG 链与 stitch 绘制得到的对照输出图（噪声地板，同为输出图测量）',
            'ghostRate': round(sum(1 for d in ref_seam_diffs if d > GHOST_THRESHOLD) / max(1, len(ref_seam_diffs)), 5),
            'inkWeightedGhostRate': round(sum(1 for d in ref_ink_diffs if d > GHOST_THRESHOLD) / max(1, len(ref_ink_diffs)), 5),
            'misalignedPixelRatio': round(mism2 / max(1, W * gtH2), 6),
            'heightFidelity': round(abs(refH - gtH2) / max(1, gtH2), 6),
            'maxSeamWindowMeanAbsDiff': round(max(ref_seam_diffs), 3) if ref_seam_diffs else 0,
            'meanSeamWindowMeanAbsDiff': round(sum(ref_seam_diffs) / max(1, len(ref_seam_diffs)), 3),
            'maxSeamInkWindowMeanAbsDiff': round(max(ref_ink_diffs), 3) if ref_ink_diffs else 0,
            'meanSeamInkWindowMeanAbsDiff': round(sum(ref_ink_diffs) / max(1, len(ref_ink_diffs)), 3),
            'globalMeanAbsDiff': round(sum(ImageStat.Stat(d2).mean) / 3.0, 3)
        }

    if args.diff_png:
        amp = diff.point(lambda v: min(255, v * 3))
        amp.save(args.diff_png)
    return result


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--gt', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--meta', required=True)
    ap.add_argument('--out-ref', default=None)
    ap.add_argument('--json', default=None)
    ap.add_argument('--diff-png', default=None)
    args = ap.parse_args()
    with open(args.meta, 'r', encoding='utf-8') as f:
        meta = json.load(f)
    res = measure(args.gt, args.out, meta, args, args.out_ref)
    text = json.dumps(res, ensure_ascii=False, indent=2)
    if args.json:
        with open(args.json, 'w', encoding='utf-8') as f:
            f.write(text + '\n')
    print(text)


if __name__ == '__main__':
    main()
