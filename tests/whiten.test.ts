import { describe, expect, it } from 'vitest'
import { whitenFactor, whitenImageData } from '../src/services/image'

// ===== 变白算法自测：背景白化（如同擦除），内容文字颜色不变 =====

function fakeImage(pixels: number[][]): ImageData {
  const data = new Uint8ClampedArray(pixels.flat())
  return { data, width: pixels.length, height: 1 } as unknown as ImageData
}

describe('纸张变白（自适应亮度渐变）', () => {
  it('深色文字像素完全不变', () => {
    const img = fakeImage([[60, 60, 60, 255]])
    whitenImageData(img)
    expect([img.data[0], img.data[1], img.data[2]]).toEqual([60, 60, 60])
  })

  it('亮色纸张像素完全白化（如同擦除）', () => {
    const img = fakeImage([[225, 225, 225, 255]])
    whitenImageData(img)
    expect([img.data[0], img.data[1], img.data[2]]).toEqual([255, 255, 255])
  })

  it('浅色纸张背景完全白化为纯白 #FFFFFF', () => {
    const img = fakeImage([[200, 198, 202, 255]]) // 亮度 ≈ 199，高于阈值 190
    whitenImageData(img)
    expect([img.data[0], img.data[1], img.data[2]]).toEqual([255, 255, 255])
  })

  it('中间亮度平滑过渡（部分白化）', () => {
    const img = fakeImage([[160, 160, 160, 255]])
    whitenImageData(img)
    const lum = (img.data[0] + img.data[1] + img.data[2]) / 3
    expect(lum).toBeGreaterThan(160)
    expect(lum).toBeLessThan(255)
  })

  it('彩色深色标记（红笔）基本保留', () => {
    const img = fakeImage([[200, 40, 60, 255]]) // 亮度 ≈ 88，低于阈值
    whitenImageData(img)
    expect(img.data[0]).toBeLessThanOrEqual(210)
    expect(img.data[1]).toBeLessThanOrEqual(50)
  })

  it('whitenFactor 边界值', () => {
    expect(whitenFactor(0)).toBe(0)
    expect(whitenFactor(50)).toBe(0)
    expect(whitenFactor(255)).toBe(1)
    expect(whitenFactor(160)).toBeGreaterThan(0)
    expect(whitenFactor(160)).toBeLessThan(1)
  })
})
