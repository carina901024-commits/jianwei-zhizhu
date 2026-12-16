import { describe, expect, it } from 'vitest'
import { detectInkFromPixels } from '../src/services/inkerase'
import type { ProtectedBox } from '../src/services/inkerase'

// ===== 一键去手写：合成像素用例（100×100 白底） =====

const W = 100
const H = 100

function makeCanvas(): Uint8ClampedArray {
  const data = new Uint8ClampedArray(W * H * 4)
  for (let p = 0; p < W * H; p++) {
    data[p * 4] = 255
    data[p * 4 + 1] = 255
    data[p * 4 + 2] = 255
    data[p * 4 + 3] = 255
  }
  return data
}

function fillRect(data: Uint8ClampedArray, x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number]) {
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = (y * W + x) * 4
      data[i] = rgb[0]
      data[i + 1] = rgb[1]
      data[i + 2] = rgb[2]
      data[i + 3] = 255
    }
  }
}

/** 稀疏笔迹（模拟手写连笔"Z"形：横-竖-横 3px 笔画，填充率低且 4-连通） */
function drawSparseStroke(data: Uint8ClampedArray, x0: number, y0: number, x1: number, y1: number) {
  const th = 2
  fillRect(data, x0, y0, x1, y0 + th, [20, 20, 20]) // 上横
  fillRect(data, x1 - th, y0, x1, y1, [20, 20, 20]) // 右竖
  fillRect(data, x0, y1 - th, x1, y1, [20, 20, 20]) // 下横
}

/** 密集印刷字块（填充率 > 0.55） */
function drawDenseBlock(data: Uint8ClampedArray, x0: number, y0: number, x1: number, y1: number) {
  fillRect(data, x0, y0, x1, y1, [40, 40, 40])
}

describe('detectInkFromPixels', () => {
  it('纯白图返回空结果', () => {
    const { rects, stats } = detectInkFromPixels({ data: makeCanvas(), width: W, height: H })
    expect(rects).toEqual([])
    expect(stats.inkPixels).toBe(0)
  })

  it('彩色笔迹（蓝色涂写）被检测', () => {
    const data = makeCanvas()
    fillRect(data, 30, 40, 45, 55, [37, 99, 235]) // 蓝色块
    const { rects } = detectInkFromPixels({ data, width: W, height: H })
    expect(rects.length).toBeGreaterThanOrEqual(1)
    const r = rects[0]
    expect(r.x * W).toBeLessThanOrEqual(30)
    expect(r.y * H).toBeLessThanOrEqual(40)
    expect((r.x + r.w) * W).toBeGreaterThanOrEqual(45)
    expect((r.y + r.h) * H).toBeGreaterThanOrEqual(55)
  })

  it('红色批改（对勾形态）被检测且不受保护区影响', () => {
    const data = makeCanvas()
    fillRect(data, 10, 10, 12, 20, [220, 38, 38])
    fillRect(data, 12, 18, 24, 20, [220, 38, 38])
    const protect: ProtectedBox[] = [{ x0: 0.05, y0: 0.05, x1: 0.5, y1: 0.3 }]
    const { rects } = detectInkFromPixels({ data, width: W, height: H }, 1, protect)
    expect(rects.length).toBeGreaterThanOrEqual(1)
  })

  it('保护区内的黑色印刷字被跳过', () => {
    const data = makeCanvas()
    drawSparseStroke(data, 20, 20, 30, 30)
    const protect: ProtectedBox[] = [{ x0: 0.1, y0: 0.1, x1: 0.4, y1: 0.4 }]
    const { rects } = detectInkFromPixels({ data, width: W, height: H }, 1, protect)
    expect(rects.length).toBe(0)
  })

  it('保护区外的稀疏黑笔手写被检测', () => {
    const data = makeCanvas()
    drawSparseStroke(data, 60, 60, 78, 78)
    const { rects } = detectInkFromPixels({ data, width: W, height: H })
    expect(rects.length).toBe(1)
  })

  it('密集黑色实心块按填充率过滤（视为图形/印刷，不误擦）', () => {
    const data = makeCanvas()
    drawDenseBlock(data, 55, 55, 80, 80) // 26×26 全黑，填充率 1
    const { rects } = detectInkFromPixels({ data, width: W, height: H })
    expect(rects.length).toBe(0)
  })

  it('超大面积深色组件被面积上限过滤', () => {
    const data = makeCanvas()
    drawSparseStroke(data, 0, 0, 95, 95) // 连通稀疏笔迹但覆盖近乎全图
    const { rects } = detectInkFromPixels({ data, width: W, height: H })
    expect(rects.length).toBe(0)
  })

  it('darkEnabled=false 时即使无保护区也不检测深色笔迹（防误擦印刷体）', () => {
    const data = makeCanvas()
    drawSparseStroke(data, 60, 60, 78, 78)
    const on = detectInkFromPixels({ data, width: W, height: H }, 1, [], { darkEnabled: true })
    const off = detectInkFromPixels({ data, width: W, height: H }, 1, [], { darkEnabled: false })
    expect(on.rects.length).toBe(1)
    expect(off.rects.length).toBe(0)
  })

  it('darkEnabled=false 时彩色笔迹仍可检测', () => {
    const data = makeCanvas()
    fillRect(data, 30, 40, 45, 55, [37, 99, 235])
    const { rects } = detectInkFromPixels({ data, width: W, height: H }, 1, [], { darkEnabled: false })
    expect(rects.length).toBe(1)
  })

  it('归一化保护区正确换算（像素坐标误传时保护会失效，此例锁定约定）', () => {
    const data = makeCanvas()
    drawSparseStroke(data, 60, 60, 78, 78) // 位于 (0.6~0.78) 区域
    const normalized: ProtectedBox[] = [{ x0: 0.55, y0: 0.55, x1: 0.85, y1: 0.85 }]
    expect(detectInkFromPixels({ data, width: W, height: H }, 1, normalized).rects.length).toBe(0)
    // 误把像素框当归一化传入（x0=60 表示图宽 60 倍处）→ 保护不到实际笔迹
    const asPixels: ProtectedBox[] = [{ x0: 60, y0: 60, x1: 78, y1: 78 }]
    expect(detectInkFromPixels({ data, width: W, height: H }, 1, asPixels).rects.length).toBe(1)
  })
})
