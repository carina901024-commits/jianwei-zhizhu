import { getDB } from '../db/db'
import {
  applyRefIndex,
  ASSETS_STATS_DIRTY_KEY,
  ASSETS_STATS_KEY,
  assetRepo,
  buildAssetRefIndex,
  questionRepo,
  retargetAssetReferences,
} from '../db/repo'
import {
  compressAssetBlob, estimateCompressedBytes, makeThumbAsset, shouldCompress,
} from './image'
import type { CompressOptions } from './image'
import type { Asset, AssetKind, ID } from '../types'

// ===== 存储占用估算 与 图片体积管理 =====
// 数值口径区分：
//  - navigator.storage.estimate() = 浏览器估算值（站点总用量，含同源缓存等其他数据，非仅本应用）
//  - assets store Blob 字节求和 = 本应用图片精确统计

export interface ByteStats {
  count: number
  bytes: number
  byKind: { kind: AssetKind | 'other'; count: number; bytes: number }[]
}

const KIND_LABEL: Record<string, string> = {
  source: '原图', crop: '裁剪', processed: '处理图',
  original: '原始留存', thumb: '缩略图', aux: '附图', other: '其他',
}

export function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? KIND_LABEL.other
}

/** 字节 → KB/MB/GB，统一保留 1 位小数（小于 1KB 显示 B） */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb.toFixed(1)} KB`
  const mb = kb / 1024
  if (mb < 1024) return `${mb.toFixed(1)} MB`
  return `${(mb / 1024).toFixed(1)} GB`
}

export interface BrowserEstimate {
  supported: boolean
  reason?: string
  usage?: number // 浏览器估算：站点已用
  quota?: number // 浏览器估算：配额
  percent?: number
}

/** navigator.storage.estimate()；不支持或异常时返回友好状态，不抛错 */
export async function estimateStorage(): Promise<BrowserEstimate> {
  try {
    const st = (navigator as Navigator & { storage?: StorageManager }).storage
    if (!st || typeof st.estimate !== 'function') {
      return { supported: false, reason: '当前浏览器不支持存储用量估算 API' }
    }
    const est = await st.estimate()
    if (typeof est.usage !== 'number' || typeof est.quota !== 'number' || est.quota <= 0) {
      return { supported: false, reason: '浏览器暂未返回可用数据' }
    }
    return {
      supported: true,
      usage: est.usage,
      quota: est.quota,
      percent: Math.min(100, Math.round((est.usage / est.quota) * 1000) / 10),
    }
  } catch (e) {
    return { supported: false, reason: e instanceof Error ? e.message : '估算失败' }
  }
}

/** 申请持久化存储：这是向浏览器发出的保护性请求，避免站点数据被自动清理；
 *  不等于永久备份，也不能阻止用户主动清除浏览器数据。 */
export async function requestPersistentStorage(): Promise<{ granted: boolean; supported: boolean }> {
  try {
    const st = (navigator as Navigator & { storage?: StorageManager }).storage
    if (!st || typeof st.persist !== 'function') return { granted: false, supported: false }
    const granted = await st.persist()
    return { granted, supported: true }
  } catch {
    return { granted: false, supported: true }
  }
}

export async function isPersistent(): Promise<boolean> {
  try {
    const st = (navigator as Navigator & { storage?: StorageManager }).storage
    if (!st || typeof st.persisted !== 'function') return false
    return await st.persisted()
  } catch {
    return false
  }
}

type AssetsDB = Awaited<ReturnType<typeof getDB>>

/** 全量精确统计（载入全部资产记录后求和；仅在缓存缺失或脏标记置位时执行） */
async function computeAssetStats(db: AssetsDB): Promise<ByteStats> {
  const all = await db.getAll('assets')
  const byKind = new Map<string, { count: number; bytes: number }>()
  let bytes = 0
  for (const a of all) {
    const size = a.blob instanceof Blob ? a.blob.size : (a.blob as unknown as ArrayBuffer).byteLength
    const k = (a.kind as string) || 'other'
    const cur = byKind.get(k) ?? { count: 0, bytes: 0 }
    cur.count += 1
    cur.bytes += size
    byKind.set(k, cur)
    bytes += size
  }
  return {
    count: all.length,
    bytes,
    byKind: [...byKind.entries()]
      .map(([kind, v]) => ({ kind: kind as AssetKind | 'other', ...v }))
      .sort((a, b) => b.bytes - a.bytes),
  }
}

/** 本应用 assets 精确统计（脏标记缓存）：无写入时直接读缓存；有写入后首次调用全量重算并清脏。
 *  数值口径不变（与全量重算一致），只是避免每次打开面板都载入全部图片记录。 */
export async function sumAssets(): Promise<ByteStats> {
  const db = await getDB()
  const dirty = await db.get('meta', ASSETS_STATS_DIRTY_KEY)
  if (!dirty?.value) {
    const cached = await db.get('meta', ASSETS_STATS_KEY)
    if (cached?.value) return cached.value as ByteStats
  }
  const stats = await computeAssetStats(db)
  await db.put('meta', { key: ASSETS_STATS_KEY, value: stats })
  await db.put('meta', { key: ASSETS_STATS_DIRTY_KEY, value: false })
  return stats
}

/** 识别未被任何题目 / 草稿 / 练习卷引用的孤儿资产（这些才是可安全删除的）。
 *  资产 id 集用 getAllKeys 只读键不载 Blob；孤儿详情（bytes/kind）逐条读取（孤儿通常少量）。 */
export async function findOrphanAssets(): Promise<{ id: string; bytes: number; kind: string }[]> {
  const db = await getDB()
  const used = new Set<string>()
  for (const q of await db.getAll('questions')) {
    if (q.mainAssetId) used.add(q.mainAssetId)
    if (q.thumbAssetId) used.add(q.thumbAssetId)
    if (q.originalAssetId) used.add(q.originalAssetId)
    for (const a of q.auxAssetIds ?? []) used.add(a)
  }
  for (const d of await db.getAll('drafts')) if (d.sourceAssetId) used.add(d.sourceAssetId)
  for (const p of await db.getAll('papers')) {
    for (const it of p.items) {
      if (it.assetId) used.add(it.assetId)
      if (it.originalAssetId) used.add(it.originalAssetId)
    }
  }
  const allIds = await db.getAllKeys('assets')
  const orphans: { id: string; bytes: number; kind: string }[] = []
  for (const id of allIds) {
    if (used.has(id)) continue
    const a = await db.get('assets', id)
    const size = a
      ? (a.bytes ?? (a.blob instanceof Blob ? a.blob.size : (a.blob as unknown as ArrayBuffer).byteLength))
      : 0
    orphans.push({ id, bytes: size, kind: (a?.kind as string) || 'other' })
  }
  return orphans
}

/** 删除前再次核对引用（防御并发新增），逐个删除并汇报 */
export async function deleteOrphans(ids: string[], onProgress?: (done: number, total: number) => void): Promise<{ deleted: number; failed: number }> {
  const db = await getDB()
  const used = new Set<string>()
  for (const q of await db.getAll('questions')) {
    if (q.mainAssetId) used.add(q.mainAssetId)
    if (q.thumbAssetId) used.add(q.thumbAssetId)
    if (q.originalAssetId) used.add(q.originalAssetId)
    for (const a of q.auxAssetIds ?? []) used.add(a)
  }
  for (const d of await db.getAll('drafts')) if (d.sourceAssetId) used.add(d.sourceAssetId)
  for (const p of await db.getAll('papers')) {
    for (const it of p.items) {
      if (it.assetId) used.add(it.assetId)
      if (it.originalAssetId) used.add(it.originalAssetId)
    }
  }
  let deleted = 0
  let failed = 0
  let done = 0
  for (const id of ids) {
    try {
      if (used.has(id)) { failed += 1 } // 已被引用，跳过不删
      else { await assetRepo.delete(id); deleted += 1 }
    } catch {
      failed += 1
    }
    done += 1
    onProgress?.(done, ids.length)
  }
  void db
  return { deleted, failed }
}

// ===== 缩略图回填（旧题一次性补生成，幂等） =====

export interface BackfillOptions {
  makeThumb?: (a: Asset) => Promise<Asset>
  onProgress?: (done: number, total: number) => void
}

/** 为缺失 thumbAssetId 的旧题补生成列表缩略图；逐题让出主线程，单题失败跳过，可重复调用 */
export async function backfillThumbs(userId: ID, opts: BackfillOptions = {}): Promise<{ generated: number; scanned: number }> {
  const makeThumb = opts.makeThumb ?? makeThumbAsset
  const questions = await questionRepo.list(userId, { includeDeleted: true })
  const targets = questions.filter((q) => !q.thumbAssetId && q.mainAssetId)
  let generated = 0
  for (const q of targets) {
    try {
      const a = await assetRepo.get(q.mainAssetId)
      if (a) {
        const t = await makeThumb(a)
        await assetRepo.put(t)
        const cur = await questionRepo.get(q.id)
        if (cur && !cur.thumbAssetId) await questionRepo.put({ ...cur, thumbAssetId: t.id })
        generated += 1
      }
    } catch {
      // 单题失败不影响整体；下次回填自动重试
    }
    opts.onProgress?.(generated, targets.length)
    await new Promise((r) => setTimeout(r, 0))
  }
  return { generated, scanned: targets.length }
}

// ===== 批量压缩编排 =====

export interface CompressProgress {
  done: number
  total: number
  current?: string
}

export interface CompressSummary {
  total: number
  success: number
  skipped: number // 已足够小，无需压缩
  failed: number
  savedBytes: number
  failures: { id: string; error: string }[]
}

/** 压缩资产的具体实现（可注入替换以便测试） */
export type CompressFn = (asset: { blob: Blob; width: number; height: number }, opts: { maxSide: number; quality: number }) =>
  Promise<{ blob: Blob; width: number; height: number; mime: string }>

export const defaultCompress: CompressFn = (asset, opts) => compressAssetBlob(asset.blob, opts)

/** 压缩哪些资产：排除缩略图与过小的图，返回候选 id 列表与可释放空间估算值 */
export async function compressCandidates(opts: { maxSide: number; quality: number }): Promise<{
  ids: string[]
  estimatedSavings: number
}> {
  const db = await getDB()
  const all = await db.getAll('assets')
  const ids: string[] = []
  let estimatedSavings = 0
  for (const a of all) {
    if (a.kind === 'thumb') continue // 缩略图已是小图
    const size = a.blob instanceof Blob ? a.blob.size : (a.blob as unknown as ArrayBuffer).byteLength
    const dims = { width: a.width, height: a.height }
    if (!shouldCompress(dims, size, opts)) continue
    ids.push(a.id)
    estimatedSavings += Math.max(0, size - estimateCompressedBytes(dims, size, opts))
  }
  return { ids, estimatedSavings }
}

/** 批量压缩：生成新的衍生图并改写全部引用；keepOriginal=false 时删除旧资产（删除前再次核对引用）。
 *  任一失败保留原资产并计入失败清单，绝不静默。 */
export async function compressBatch(
  ids: string[],
  opts: CompressOptions,
  hooks: {
    compress?: CompressFn
    onProgress?: (p: CompressProgress) => void
  } = {},
): Promise<CompressSummary> {
  const compress = hooks.compress ?? defaultCompress
  const summary: CompressSummary = { total: ids.length, success: 0, skipped: 0, failed: 0, savedBytes: 0, failures: [] }
  const removedOld: string[] = []
  let done = 0
  // 反向索引：一次全量读取（题目/卷/草稿，不含 Blob），循环只收集 pairs，结尾一次性定点改写
  // 复杂度 O(资产数 × 全库) → O(全库 + 资产数)；单资产仍走逐资产 retarget，行为一致
  const refIndex = ids.length > 1 ? await buildAssetRefIndex() : null
  const pairs = new Map<ID, ID>()

  for (const id of ids) {
    try {
      const asset = await assetRepo.get(id)
      if (!asset) throw new Error('资产不存在（可能已被删除）')
      const oldSize = asset.blob instanceof Blob ? asset.blob.size : (asset.blob as unknown as ArrayBuffer).byteLength
      const out = await compress({ blob: asset.blob, width: asset.width, height: asset.height }, opts)
      const newSize = out.blob.size
      if (newSize >= oldSize) {
        summary.skipped += 1 // 新图不比原图小，保留原图
      } else {
        const newAsset = {
          id: `cmp-${id.slice(0, 8)}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          blob: out.blob,
          width: out.width,
          height: out.height,
          mime: out.mime,
          kind: asset.kind,
          createdAt: new Date().toISOString(),
        }
        await assetRepo.put(newAsset)
        pairs.set(id, newAsset.id)
        summary.success += 1
        summary.savedBytes += oldSize - newSize
        if (!opts.keepOriginal) removedOld.push(id)
      }
    } catch (e) {
      summary.failed += 1
      summary.failures.push({ id, error: e instanceof Error ? e.message : String(e) })
    }
    done += 1
    hooks.onProgress?.({ done, total: ids.length })
  }

  // 引用改写：批量（≥2 个资产）走反向索引一次改写；单个走逐资产 retarget（行为一致）
  if (pairs.size > 0) {
    if (refIndex) await applyRefIndex(refIndex, pairs)
    else for (const [oldId, newId] of pairs) await retargetAssetReferences(oldId, newId)
  }
  // keepOriginal=false：压缩完成后统一清理旧资产（删除前再次核对引用，防止误删仍被引用的图）
  if (removedOld.length > 0) await deleteOrphans(removedOld)
  return summary
}

/** IndexedDB 错误分类 → 用户可理解的提示 */
export function describeStorageError(e: unknown): string {
  const err = e as { name?: string; code?: number; message?: string }
  if (err?.name === 'QuotaExceededError' || err?.name === 'NS_ERROR_DOM_QUOTA_REACHED' || err?.code === 22) {
    return '浏览器存储空间不足（配额已满）。建议先导出备份，再清理未引用资源或删除部分旧题。原有数据未受影响。'
  }
  if (err?.name === 'TransactionInactiveError' || err?.name === 'InvalidStateError') {
    return '数据库事务未能完成，请重试一次。'
  }
  if (err?.name === 'DataCloneError') {
    return '数据格式无法写入存储。'
  }
  return err?.message || '存储操作失败，请重试。'
}
