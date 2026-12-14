import { describe, expect, it } from 'vitest'
import { linesToQuestionBoxes } from '../src/services/segment'
import type { OcrLine } from '../src/services/ocr'

// ===== 自动框选聚类：合成 OCR 行用例 =====
// 画布统一按 1000×2000 像素折算（归一化断言更直观）

const W = 1000
const H = 2000

function line(text: string, y0: number, y1: number, x0 = 100, x1 = 900, conf = 90): OcrLine {
  return { text, conf, bbox: { x0, y0, x1, y1 } }
}

describe('linesToQuestionBoxes', () => {
  it('空输入返回空结果', () => {
    expect(linesToQuestionBoxes([], W, H).boxes).toEqual([])
    expect(linesToQuestionBoxes([line('1. 计算', 0, 50)], 0, 0).boxes).toEqual([])
  })

  it('两个大间距题块切成两框，标题取段首行', () => {
    const lines = [
      line('1. 已知函数，求它的定义域', 100, 150),
      line('继续本题的第二个条件', 160, 210),
      line('2. 解下列一元二次方程', 800, 850),
      line('并画出函数图像', 860, 910),
    ]
    const { boxes, titles } = linesToQuestionBoxes(lines, W, H)
    expect(boxes.length).toBe(2)
    expect(titles[0]).toContain('1.')
    expect(titles[1]).toContain('2.')
    // 框按 y 排序，且不越界
    expect(boxes[0].y < boxes[1].y).toBe(true)
    for (const b of boxes) {
      expect(b.x).toBeGreaterThanOrEqual(0)
      expect(b.y).toBeGreaterThanOrEqual(0)
      expect(b.x + b.w).toBeLessThanOrEqual(1)
      expect(b.y + b.h).toBeLessThanOrEqual(1)
    }
  })

  it('题号开启且间距明显时切分新题', () => {
    const lines = [
      line('1. 第一题题干内容较长', 100, 150),
      line('2. 第二题紧随其后', 190, 240), // 间距 40（不足段切分阈值 75），但命中题号且 > 0.4×行高
    ]
    const { boxes } = linesToQuestionBoxes(lines, W, H)
    expect(boxes.length).toBe(2)
  })

  it('小间距普通行合并为一段', () => {
    const lines = [
      line('阅读下面短文并回答问题', 100, 150),
      line('短文正文第一行', 158, 208),
      line('短文正文第二行', 216, 266),
    ]
    const { boxes } = linesToQuestionBoxes(lines, W, H)
    expect(boxes.length).toBe(1)
  })

  it('噪声行（面积过小/低置信度）被过滤', () => {
    const lines = [
      line('1. 正常题目', 100, 150),
      line('噪', 190, 200, 100, 130, 90), // 宽 30/1000=0.03 < 0.08
      line('低置信度行', 260, 310, 100, 900, 10), // conf < 20
    ]
    const { boxes, titles } = linesToQuestionBoxes(lines, W, H)
    expect(boxes.length).toBe(1)
    expect(titles[0]).toContain('1.')
  })

  it('英语模式支持 Section 题组切分', () => {
    const lines = [
      line('Section A Reading Comprehension', 100, 150),
      line('Read the passage and answer the questions', 158, 208),
      line('Section B Cloze Test', 240, 290), // 间距 32 不足段切分阈值，靠英语题组正则切分
    ]
    const { boxes } = linesToQuestionBoxes(lines, W, H, 'en')
    expect(boxes.length).toBe(2)
  })

  it('重叠段自动合并', () => {
    const lines = [
      line('第一段文字', 100, 150, 100, 900),
      line('第二段文字', 105, 155, 120, 920), // 与上一段 IoU ≈ 0.78 > 0.6
    ]
    const { boxes } = linesToQuestionBoxes(lines, W, H)
    expect(boxes.length).toBe(1)
  })
})
