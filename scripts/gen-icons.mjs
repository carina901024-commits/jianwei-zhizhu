// 生成 PWA 图标（纯 Node 实现 PNG 编码，无外部依赖）：
// 深墨绿底 + 白色圆角卡片 + 绿色横线（笔记样式）
import { deflateSync } from 'node:zlib'
import fs from 'node:fs'
import path from 'node:path'

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

function encodePNG(size, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  // 每行加 filter byte 0
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) {
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function drawIcon(size) {
  const px = new Buffer.alloc(size * size * 4)
  const GREEN = [23, 107, 82] // #176B52
  const GREEN_LINE = [23, 107, 82]
  const WHITE = [255, 255, 255]

  const set = (x, y, c, a = 255) => {
    const i = (y * size + x) * 4
    px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; px[i + 3] = a
  }
  const inRounded = (x, y, x0, y0, x1, y1, r) => {
    if (x < x0 || x > x1 || y < y0 || y > y1) return false
    const cx = Math.max(x0 + r, Math.min(x, x1 - r))
    const cy = Math.max(y0 + r, Math.min(y, y1 - r))
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r
  }

  const m = Math.round(size * 0.18) // 白卡外边距
  const r = Math.round(size * 0.08)

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      set(x, y, GREEN) // 底色
      if (inRounded(x, y, m, m, size - 1 - m, size - 1 - m, r)) {
        set(x, y, WHITE) // 白色卡片
        // 三条绿色横线（笔记文字示意）
        const lines = [0.42, 0.56, 0.7]
        for (const p of lines) {
          const ly = Math.round(size * p)
          const lx0 = Math.round(size * 0.32)
          const lx1 = Math.round(size * 0.7)
          if (y >= ly && y < ly + Math.max(2, Math.round(size * 0.025)) && x >= lx0 && x <= lx1) {
            set(x, y, GREEN_LINE)
          }
        }
      }
    }
  }
  return px
}

const outDir = path.resolve('public/icons')
fs.mkdirSync(outDir, { recursive: true })
for (const size of [192, 512]) {
  const png = encodePNG(size, drawIcon(size))
  fs.writeFileSync(path.join(outDir, `icon-${size}.png`), png)
  console.log(`生成 public/icons/icon-${size}.png（${png.length} 字节）`)
}
