import type { Box } from '../types'
import type { OcrLine } from './ocr'

// ===== 自动框选：OCR 行级包围盒 → 题目框聚类 =====
// 纯函数（不含 DOM），可单测。策略：
//   1) 行按 y 排序，相邻行间距小则并段；段间距大或命中题号则切分
//   2) 段外接矩形 + 边距 → 归一化 Box
//   3) 噪声过滤（面积/宽度过小）与重叠合并
// 英语模式（lang='en'）：行距更紧凑，另支持 Section/Part/Passage 题组正则

export type SegmentLang = 'zh' | 'en'

// 调参常量（集中管理，按真实试卷样张微调）
const PARA_GAP = { zh: 1.5, en: 1.2 }    // 段切分：间距 > 行高 × 该值切分为新题
const QNUM_GAP = 0.4                     // 命中题号且间距 > 行高 × 该值 → 切分
const PAD_X = 0.02                       // 框左右边距（相对图宽）
const PAD_Y = 0.015                      // 框上下边距（相对图高）
const MIN_AREA = 0.008                   // 噪声框：归一化面积下限
const MIN_WIDTH = 0.08                   // 噪声框：归一化宽度下限
const MIN_CONF = 20                      // 低置信度行丢弃
const OVERLAP_MERGE = 0.6                // 交并比超过该值的段合并

// 题号正则：1. / 1、 / 1． / (1) / （1） / 一、
const QNUM_RE = /^\s*(\d{1,2}\s*[．.、)）]|（\d{1,2}）|\(\d{1,2}\)|[一二三四五六七八九十]{1,3}[、．.])/
// 英语题组正则：Section A / Part 2 / Passage One / IV.
const QNUM_EN_RE = /^\s*(Section\s+[A-D1-4]|Part\s+[A-D1-3]|Passage\s+(One|Two|Three|Four|[A-D])|[IVXLC]{1,6}\s*[．.])\s*/i

export interface SegmentResult {
  boxes: Box[]
  titles: string[]
}

export function linesToQuestionBoxes(
  lines: OcrLine[],
  imgW: number,
  imgH: number,
  lang: SegmentLang = 'zh',
): SegmentResult {
  if (lines.length === 0 || imgW <= 0 || imgH <= 0) return { boxes: [], titles: [] }

  const sorted = lines
    .filter((l) => l.text && l.bbox && l.conf >= MIN_CONF)
    .sort((a, b) => a.bbox.y0 - b.bbox.y0)
  if (sorted.length === 0) return { boxes: [], titles: [] }

  const isQnum = (text: string) =>
    QNUM_RE.test(text) || (lang === 'en' && QNUM_EN_RE.test(text))

  // 1) 行 → 段：间距超过段阈值，或命中题号且间距明显 → 切分
  const paras: OcrLine[][] = [[sorted[0]]]
  for (let i = 1; i < sorted.length; i++) {
    const prev = paras[paras.length - 1][paras[paras.length - 1].length - 1]
    const line = sorted[i]
    const h = Math.max(1, Math.max(prev.bbox.y1 - prev.bbox.y0, line.bbox.y1 - line.bbox.y0))
    const gap = line.bbox.y0 - prev.bbox.y1
    if (gap > h * PARA_GAP[lang] || (isQnum(line.text) && gap > h * QNUM_GAP)) {
      paras.push([line])
    } else {
      paras[paras.length - 1].push(line)
    }
  }

  // 2) 段 → 归一化外接框（含边距）
  const items = paras.map((p) => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (const l of p) {
      x0 = Math.min(x0, l.bbox.x0); y0 = Math.min(y0, l.bbox.y0)
      x1 = Math.max(x1, l.bbox.x1); y1 = Math.max(y1, l.bbox.y1)
    }
    const x = Math.max(0, (x0 - PAD_X * imgW) / imgW)
    const y = Math.max(0, (y0 - PAD_Y * imgH) / imgH)
    const w = Math.min(1 - x, (x1 - x0 + PAD_X * 2 * imgW) / imgW)
    const h = Math.min(1 - y, (y1 - y0 + PAD_Y * 2 * imgH) / imgH)
    return { box: { x, y, w, h }, text: p[0].text }
  })

  // 3) 噪声过滤
  const kept = items.filter((r) => r.box.w * r.box.h >= MIN_AREA && r.box.w >= MIN_WIDTH)

  // 4) 重叠合并
  const merged: typeof kept = []
  for (const it of kept) {
    const hit = merged.find((m) => iou(m.box, it.box) > OVERLAP_MERGE)
    if (hit) {
      hit.box = union(hit.box, it.box)
    } else {
      merged.push({ ...it, box: { ...it.box } })
    }
  }

  // 5) 按 y 排序输出；标题取段首行前 12 字
  merged.sort((a, b) => a.box.y - b.box.y)
  return {
    boxes: merged.map((m) => m.box),
    titles: merged.map((m) => m.text.replace(/\s+/g, ' ').trim().slice(0, 12)),
  }
}

function iou(a: Box, b: Box): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
  const inter = ix * iy
  const uni = a.w * a.h + b.w * b.h - inter
  return uni > 0 ? inter / uni : 0
}

function union(a: Box, b: Box): Box {
  const x0 = Math.min(a.x, b.x)
  const y0 = Math.min(a.y, b.y)
  const x1 = Math.max(a.x + a.w, b.x + b.w)
  const y1 = Math.max(a.y + a.h, b.y + b.h)
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
}
