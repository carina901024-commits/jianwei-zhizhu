import type { EraseRect } from './image'

// ===== 一键去手写：检测图中的手写 / 彩色笔迹区域 =====
// 两级检测（纯本地、确定性算法，可单测）：
//   Step 1 颜色分割：饱和度高的彩色笔迹（蓝/黑钢笔、红笔批改、荧光标记）→ 全部保留
//   Step 2 深色连通域：黑笔手写候选——不与 OCR 高置信度印刷区重叠、
//          面积不超过全图 2%、外接框填充率低（笔画稀疏是手写特征）
// 输出外接矩形（归一化），由 EditState.autoErase 统一渲染（destination-out / 白色填充）
//
// 已知边界（UI 需以预览确认兜底）：
//   - 黑笔手写压在印刷字上会被保护区连坐跳过
//   - 浅灰铅笔可能漏检（用「激进」档）
//   - 几何图形可能被误判（预览确认可取消）

export type EraseStrength = 0 | 1 | 2 // 保守 / 标准 / 激进

const MAX_SIDE = 800 // 检测在降采样副本上进行，控制像素循环量
const SAT_THRESHOLD = [0.28, 0.22, 0.16] // 彩色判定：max(RGB)-min(RGB) 阈值（按档位）
const LUM_MIN = 8 // 亮度下限（仅排除全黑边框等极端值；黑笔笔迹本身就在此区间内）
const LUM_MAX = 220 // 亮度上限（近白背景跳过）
const DARK_LUM = 140 // 深色像素阈值（黑笔手写 + 印刷字候选）
// 深色组件面积上限（占裁剪图比例，按强度档）：裁剪图多为单题，比例需比整页宽松
const MAX_COMPONENT_AREA = [0.015, 0.04, 0.1]
const MAX_COLOR_AREA = 0.35 // 彩色组件面积上限：仅排除整块彩色插图，正常笔迹不受限
const MAX_FILL_RATIO = 0.55 // 深色组件外接框填充率上限（超过视为实心块/图形）
const RECT_PAD = 3 // 外接矩形外扩（降采样像素）
const PROTECT_PAD = 2 // 保护区外扩（降采样像素）

export interface InkEraseResult {
  rects: EraseRect[] // 归一化坐标（相对输入图像）
  stats: { inkPixels: number; components: number }
}

/** 印刷保护区：**归一化**坐标（0~1，相对输入图像） */
export interface ProtectedBox {
  x0: number
  y0: number
  x1: number
  y1: number
}

/** 像素输入（与 ImageData 形状兼容的普通对象，便于无 Canvas 环境单测） */
export interface RawPixels {
  data: Uint8ClampedArray | Uint8Array
  width: number
  height: number
}

export interface DetectOptions {
  /** 深色通道开关：OCR 保护区不可用时应关闭，否则印刷体会被当作手写大面积误擦 */
  darkEnabled?: boolean
}

/** 纯函数：在像素数据上检测笔迹区域，返回归一化矩形 */
export function detectInkFromPixels(
  px: RawPixels,
  strength: EraseStrength = 1,
  protectedBoxes: ProtectedBox[] = [],
  opts: DetectOptions = {},
): InkEraseResult {
  const darkEnabled = opts.darkEnabled ?? true
  const { width: w, height: h, data } = px
  const rects: EraseRect[] = []
  if (w <= 0 || h <= 0 || data.length < w * h * 4) return { rects, stats: { inkPixels: 0, components: 0 } }

  const satT = SAT_THRESHOLD[strength] * 255
  const inkMask = new Uint8Array(w * h) // 彩色墨迹
  const darkMask = new Uint8Array(w * h) // 深色（黑笔候选 + 印刷字）
  let inkPixels = 0
  for (let p = 0, i = 0; p < w * h; p++, i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2]
    const lum = 0.299 * r + 0.587 * g + 0.114 * b
    if (lum < LUM_MIN || lum > LUM_MAX) continue
    const sat = Math.max(r, g, b) - Math.min(r, g, b)
    if (sat >= satT) {
      inkMask[p] = 1
      inkPixels++
      continue
    }
    if (lum < DARK_LUM) darkMask[p] = 1
  }

  const protect = protectedBoxes.map((b) => ({
    x0: b.x0 * w, y0: b.y0 * h, x1: b.x1 * w, y1: b.y1 * h,
  }))
  const inProtected = (x: number, y: number) => protect.some(
    (b) => x >= b.x0 - PROTECT_PAD && x <= b.x1 + PROTECT_PAD && y >= b.y0 - PROTECT_PAD && y <= b.y1 + PROTECT_PAD,
  )

  const visited = new Uint8Array(w * h)
  const stack = new Int32Array(w * h)
  let components = 0
  const maxArea = Math.max(16, w * h * MAX_COMPONENT_AREA[strength])
  const maxColorArea = Math.max(16, w * h * MAX_COLOR_AREA)

  const componentsOf = (mask: Uint8Array, useProtection: boolean, checkFill: boolean, areaCap: number) => {
    for (let start = 0; start < w * h; start++) {
      if (!mask[start] || visited[start]) continue
      let sp = 0
      stack[sp++] = start
      visited[start] = 1
      let minX = w, minY = h, maxX = -1, maxY = -1, area = 0, touchedProtect = false
      while (sp > 0) {
        const q = stack[--sp]
        const qx = q % w
        const qy = (q - qx) / w
        area++
        if (qx < minX) minX = qx
        if (qx > maxX) maxX = qx
        if (qy < minY) minY = qy
        if (qy > maxY) maxY = qy
        if (useProtection && !touchedProtect && inProtected(qx, qy)) touchedProtect = true
        if (qx > 0 && mask[q - 1] && !visited[q - 1]) { visited[q - 1] = 1; stack[sp++] = q - 1 }
        if (qx < w - 1 && mask[q + 1] && !visited[q + 1]) { visited[q + 1] = 1; stack[sp++] = q + 1 }
        if (qy > 0 && mask[q - w] && !visited[q - w]) { visited[q - w] = 1; stack[sp++] = q - w }
        if (qy < h - 1 && mask[q + w] && !visited[q + w]) { visited[q + w] = 1; stack[sp++] = q + w }
      }
      components++
      const bw = maxX - minX + 1
      const bh = maxY - minY + 1
      if (touchedProtect) continue
      if (area > areaCap) continue
      if (checkFill && area / (bw * bh) > MAX_FILL_RATIO) continue
      rects.push({
        x: Math.max(0, (minX - RECT_PAD) / w),
        y: Math.max(0, (minY - RECT_PAD) / h),
        w: Math.min(1, (bw + RECT_PAD * 2) / w),
        h: Math.min(1, (bh + RECT_PAD * 2) / h),
      })
    }
  }

  // 彩色笔迹：不过保护区（红笔批改常套在印刷字外）、不查填充率，仅排除整块彩色插图
  componentsOf(inkMask, false, false, maxColorArea)
  // 深色候选：需避开 OCR 印刷保护区，且要求笔画稀疏、面积有限（OCR 保护区不可用时整体关闭）
  if (darkEnabled) componentsOf(darkMask, true, true, maxArea)

  return { rects, stats: { inkPixels, components } }
}

/** Canvas 入口：降采样 → 像素检测。归一化坐标与原画布一致（等比缩放）。 */
export function detectInkRegions(
  canvas: HTMLCanvasElement,
  strength: EraseStrength = 1,
  protectedBoxes: ProtectedBox[] = [],
  opts: DetectOptions = {},
): InkEraseResult {
  const scale = Math.min(1, MAX_SIDE / Math.max(canvas.width, canvas.height))
  const w = Math.max(1, Math.round(canvas.width * scale))
  const h = Math.max(1, Math.round(canvas.height * scale))
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx = c.getContext('2d')!
  ctx.drawImage(canvas, 0, 0, w, h)
  const data = ctx.getImageData(0, 0, w, h)
  return detectInkFromPixels({ data: data.data, width: w, height: h }, strength, protectedBoxes, opts)
}
