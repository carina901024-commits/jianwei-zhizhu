import { assetRepo } from '../db/repo'
import { newId } from '../db/db'
import type { Asset, AssetKind, Box, ID } from '../types'

// ===== 图片服务：EXIF 方向处理、压缩、裁剪、橡皮擦除合成、缩略图 =====
// 图片 Blob 独立存 assets 表，题目只引用 assetId

const MAX_SIDE = 2000 // 原图最长边上限
const THUMB_SIDE = 480 // 缩略图边长
const JPEG_QUALITY = 0.85
// 纸张变白参数见 whitenImageData
const MAX_UNDO_STEPS = 30

export interface Stroke {
  size: number // 笔刷直径，相对底图宽度的比例
  points: { x: number; y: number }[] // 归一化坐标
}

/** 图片上的文字备注（归一化坐标，size 为相对底图宽度的字号比例） */
export interface TextNote {
  x: number
  y: number
  text: string
  color: string
  size: number
}

/** 自动擦除区域（归一化，相对裁剪底图）：一键去手写的检测结果 */
export interface EraseRect {
  x: number
  y: number
  w: number
  h: number
}

export interface EditState {
  rotate: 0 | 90 | 180 | 270
  whiten: boolean
  strokes: Stroke[]
  strokeIndex: number // 撤销指针（strokes 截断到此）
  texts: TextNote[] // 文字备注
  autoErase: EraseRect[] // 一键去手写区域（独立于手动笔迹撤销栈，可整体清除）
}

export function newEditState(): EditState {
  return { rotate: 0, whiten: false, strokes: [], strokeIndex: 0, texts: [], autoErase: [] }
}

/** 把文字备注绘制到画布（编辑预览与烘焙共用） */
export function drawTextNotes(
  ctx: CanvasRenderingContext2D,
  texts: TextNote[],
  canvasW: number,
  canvasH: number,
): void {
  for (const t of texts) {
    if (!t.text.trim()) continue
    const fs = Math.max(10, t.size * canvasW)
    ctx.font = `600 ${fs}px sans-serif`
    ctx.fillStyle = t.color
    ctx.textBaseline = 'top'
    const lines = t.text.split('\n')
    const y0 = t.y * canvasH
    lines.forEach((ln, i) => ctx.fillText(ln, t.x * canvasW, y0 + i * fs * 1.4))
  }
}

let measureCtx: CanvasRenderingContext2D | null = null
function getMeasureCtx(): CanvasRenderingContext2D {
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d')!
  return measureCtx
}

/** 文字备注包围盒（归一化坐标；排版与 drawTextNotes 一致，供点击命中/再编辑使用） */
export function textNoteBounds(
  note: TextNote,
  canvasW: number,
  canvasH: number,
): { x: number; y: number; w: number; h: number } {
  const fs = Math.max(10, note.size * canvasW)
  const ctx = getMeasureCtx()
  ctx.font = `600 ${fs}px sans-serif`
  const lines = note.text.split('\n')
  let maxW = 0
  for (const ln of lines) maxW = Math.max(maxW, ctx.measureText(ln).width)
  return { x: note.x, y: note.y, w: maxW / canvasW, h: (lines.length * fs * 1.4) / canvasH }
}

/** 点击命中测试：返回命中的备注下标（后添加的优先），未命中返回 -1 */
export function hitTestTextNote(
  texts: TextNote[],
  p: { x: number; y: number },
  canvasW: number,
  canvasH: number,
  pad = 0.02,
): number {
  for (let i = texts.length - 1; i >= 0; i--) {
    const b = textNoteBounds(texts[i], canvasW, canvasH)
    if (p.x >= b.x - pad && p.x <= b.x + b.w + pad && p.y >= b.y - pad && p.y <= b.y + b.h + pad) return i
  }
  return -1
}

export function pushStroke(state: EditState, s: Stroke): EditState {
  const strokes = state.strokes.slice(0, state.strokeIndex)
  strokes.push(s)
  if (strokes.length > MAX_UNDO_STEPS) strokes.shift()
  return { ...state, strokes, strokeIndex: strokes.length }
}

export function undo(state: EditState): EditState {
  if (state.strokeIndex <= 0) return state
  return { ...state, strokeIndex: state.strokeIndex - 1 }
}

export function redo(state: EditState): EditState {
  if (state.strokeIndex >= state.strokes.length) return state
  return { ...state, strokeIndex: state.strokeIndex + 1 }
}

/** 加载图片（自动处理 EXIF 方向） */
async function loadBitmap(blob: Blob): Promise<ImageBitmap> {
  return createImageBitmap(blob, { imageOrientation: 'from-image' })
}

/** 兼容性图片解码：
 * 优先 createImageBitmap；失败（旧版 Safari / 安卓 WebView 不支持、HEIC 无法解码、大图内存不足）时
 * 回退到 <img> 解码 —— <img> 对 HEIC 和老内核兼容性最好，且现代浏览器同样按 EXIF 方向显示 */
export async function loadDrawable(blob: Blob): Promise<ImageBitmap | HTMLImageElement> {
  try {
    return await loadBitmap(blob)
  } catch {
    return loadToDrawable(blob)
  }
}

/** 取解码结果的尺寸（ImageBitmap 与 HTMLImageElement 统一处理） */
export function drawableSize(d: ImageBitmap | HTMLImageElement): { width: number; height: number } {
  if ('naturalWidth' in d) return { width: d.naturalWidth || d.width, height: d.naturalHeight || d.height }
  return { width: d.width, height: d.height }
}

function bitmapToJpegCanvas(bmp: ImageBitmap, maxSide: number): HTMLCanvasElement {
  let { width, height } = bmp
  const scale = Math.min(1, maxSide / Math.max(width, height))
  width = Math.max(1, Math.round(width * scale))
  height = Math.max(1, Math.round(height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(bmp, 0, 0, width, height)
  bmp.close()
  return canvas
}

async function canvasToAsset(canvas: HTMLCanvasElement, kind: AssetKind): Promise<Asset> {
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/jpeg', JPEG_QUALITY),
  )
  return {
    id: newId(),
    blob,
    width: canvas.width,
    height: canvas.height,
    mime: 'image/jpeg',
    kind,
    createdAt: new Date().toISOString(),
  }
}

/** 相册/拍照的原始文件 → 压缩后的 source 资产（含兼容性回退） */
export async function fileToSourceAsset(file: File): Promise<Asset> {
  const drawable = await loadDrawable(file)
  const { width, height } = drawableSize(drawable)
  if (!width || !height) throw new Error('无法读取图片尺寸')
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('浏览器 Canvas 不可用')
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(drawable, 0, 0, canvas.width, canvas.height)
  if (drawable instanceof ImageBitmap) drawable.close()
  return canvasToAsset(canvas, 'source')
}

/** 从 asset 的 Blob 加载（兼容性回退） */
export async function assetToBitmap(asset: Asset): Promise<ImageBitmap | HTMLImageElement> {
  return loadDrawable(asset.blob)
}

/** 按归一化框从 source 资产裁出底图（crop 资产） */
export async function cropAsset(source: Asset, box: Box): Promise<Asset> {
  const drawable = await loadDrawable(source.blob)
  const { width: bw, height: bh } = drawableSize(drawable)
  const sx = Math.round(box.x * bw)
  const sy = Math.round(box.y * bh)
  const sw = Math.max(1, Math.round(box.w * bw))
  const sh = Math.max(1, Math.round(box.h * bh))
  const canvas = document.createElement('canvas')
  canvas.width = sw
  canvas.height = sh
  const ctx = canvas.getContext('2d')!
  ctx.drawImage(drawable, sx, sy, sw, sh, 0, 0, sw, sh)
  if (drawable instanceof ImageBitmap) drawable.close()
  return canvasToAsset(canvas, 'crop')
}

/** 纸张变白（自适应）：只把浅色背景推向纯白（如同擦除），深色内容文字保持不变。
 *  依据亮度线性渐变：亮于 HIGH 全白，暗于 LOW 不动，中间平滑过渡。确定性算法，跨浏览器一致。 */
const WHITEN_LOW = 110   // 亮度低于此值视为内容（文字/深色标记），不处理
const WHITEN_HIGH = 190  // 亮度高于此值视为纸张背景，完全白化为纯白 #FFFFFF

export function whitenFactor(lum: number): number {
  const t = (lum - WHITEN_LOW) / (WHITEN_HIGH - WHITEN_LOW)
  return Math.max(0, Math.min(1, t))
}

export function whitenImageData(data: ImageData): void {
  const px = data.data
  for (let i = 0; i < px.length; i += 4) {
    const lum = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]
    const t = whitenFactor(lum)
    if (t <= 0) continue
    for (let c = 0; c < 3; c++) {
      px[i + c] = Math.round(px[i + c] + (255 - px[i + c]) * t)
    }
  }
}

/** 绘制编辑态到画布：底图 → 变白滤镜 → 擦除笔迹 */
function drawEdit(base: HTMLImageElement | ImageBitmap | HTMLCanvasElement, state: EditState): HTMLCanvasElement {
  // 旋转后画布尺寸交换
  const swapped = state.rotate === 90 || state.rotate === 270
  const w = base.width
  const h = base.height
  const canvas = document.createElement('canvas')
  canvas.width = swapped ? h : w
  canvas.height = swapped ? w : h
  const ctx = canvas.getContext('2d')!

  ctx.save()
  ctx.translate(canvas.width / 2, canvas.height / 2)
  ctx.rotate((state.rotate * Math.PI) / 180)
  ctx.drawImage(base, -w / 2, -h / 2)
  ctx.restore()

  if (state.whiten) {
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height)
    whitenImageData(data)
    ctx.putImageData(data, 0, 0)
  }

  // 一键去手写区域：白色填充（必须显式设白色，默认填充色是黑色）
  if (state.autoErase.length > 0) {
    ctx.fillStyle = '#ffffff'
    for (const r of state.autoErase) {
      ctx.fillRect(r.x * canvas.width, r.y * canvas.height, r.w * canvas.width, r.h * canvas.height)
    }
  }
  // 擦除笔迹：destination-out
  ctx.globalCompositeOperation = 'destination-out'
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (const stroke of state.strokes.slice(0, state.strokeIndex)) {
    if (stroke.points.length === 0) continue
    ctx.lineWidth = Math.max(2, stroke.size * canvas.width)
    ctx.beginPath()
    ctx.moveTo(stroke.points[0].x * canvas.width, stroke.points[0].y * canvas.height)
    for (const p of stroke.points.slice(1)) ctx.lineTo(p.x * canvas.width, p.y * canvas.height)
    ctx.stroke()
  }
  ctx.globalCompositeOperation = 'source-over'
  return canvas
}

async function loadToDrawable(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    const url = URL.createObjectURL(blob)
    img.onload = () => { URL.revokeObjectURL(url); resolve(img) }
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image load failed')) }
    img.src = url
  })
}

/** 合成编辑结果并落库：processed 主图 + thumb 缩略图；旋转/缩放/变白/擦除烘焙进位图 */
export async function bakeEditedAsset(baseAsset: Asset, state: EditState, kind: AssetKind = 'processed'): Promise<Asset> {
  const drawable = await loadDrawable(baseAsset.blob)
  const canvas = drawEdit(drawable, state)
  if (drawable instanceof ImageBitmap) drawable.close()
  return canvasToAsset(canvas, kind)
}

export async function makeThumbAsset(asset: Asset): Promise<Asset> {
  const drawable = await loadDrawable(asset.blob)
  const { width, height } = drawableSize(drawable)
  const scale = Math.min(1, THUMB_SIDE / Math.max(width, height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * scale))
  canvas.height = Math.max(1, Math.round(height * scale))
  const ctx = canvas.getContext('2d')!
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(drawable, 0, 0, canvas.width, canvas.height)
  if (drawable instanceof ImageBitmap) drawable.close()
  return canvasToAsset(canvas, 'thumb')
}

/** objectURL 管理器：统一释放，避免低端设备内存泄漏 */
export function createURLPool() {
  const urls: string[] = []
  return {
    async from(assetId: ID): Promise<string | null> {
      const a = await assetRepo.get(assetId)
      if (!a) return null
      const url = URL.createObjectURL(a.blob)
      urls.push(url)
      return url
    },
    release() {
      for (const u of urls) URL.revokeObjectURL(u)
      urls.length = 0
    },
  }
}

// ===== 图片体积管理 =====

export interface CompressOptions {
  maxSide: number // 长边最大尺寸
  quality: number // 输出质量 0~1
  keepOriginal: boolean // 压缩后是否保留压缩前的旧资产（保留则可恢复）
}

/** 判定一张图是否值得压缩（纯函数，可测）：
 *  - 小于 30KB 的图收益太小，跳过
 *  - 长边超过 maxSide 需缩放；或体积可观（>60KB）时可由质量重编码获益
 *  - 永不放大 */
export function shouldCompress(
  dims: { width: number; height: number },
  bytes: number,
  opts: { maxSide: number },
): boolean {
  if (bytes < 30 * 1024) return false
  const longest = Math.max(dims.width, dims.height)
  return longest > opts.maxSide || bytes > 60 * 1024
}

/** 估算压缩后字节数（粗略估算值，仅用于展示，非精确值）：
 *  尺寸缩放按像素数平方比，质量按相对基准 0.85 的比例折算 */
export function estimateCompressedBytes(
  dims: { width: number; height: number },
  bytes: number,
  opts: { maxSide: number; quality: number },
): number {
  const longest = Math.max(dims.width, dims.height)
  const sizeFactor = Math.min(1, (opts.maxSide / longest) ** 2)
  const qualityFactor = Math.min(1, opts.quality / 0.85)
  return Math.max(0, Math.round(bytes * sizeFactor * qualityFactor))
}

function canvasToBlobMime(canvas: HTMLCanvasElement, mime: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), mime, quality))
}

/** 压缩单个资产 Blob：长边缩放到 maxSide，优先 WebP（浏览器不支持编码时回退 JPEG）。
 *  返回新 Blob 与尺寸；失败抛错，由调用方保留原资产。 */
export async function compressAssetBlob(
  blob: Blob,
  opts: { maxSide: number; quality: number },
): Promise<{ blob: Blob; width: number; height: number; mime: string }> {
  const drawable = await loadDrawable(blob)
  const { width, height } = drawableSize(drawable)
  const scale = Math.min(1, opts.maxSide / Math.max(width, height))
  const w = Math.max(1, Math.round(width * scale))
  const h = Math.max(1, Math.round(height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('浏览器 Canvas 不可用')
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(drawable, 0, 0, w, h)
  if (drawable instanceof ImageBitmap) drawable.close()

  let mime = 'image/webp'
  let out = await canvasToBlobMime(canvas, mime, opts.quality)
  if (!out || out.type !== 'image/webp') {
    mime = 'image/jpeg'
    out = await canvasToBlobMime(canvas, mime, opts.quality)
  }
  if (!out) throw new Error('浏览器图片编码失败')
  return { blob: out, width: w, height: h, mime }
}
