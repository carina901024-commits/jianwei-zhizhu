import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { __resetDBForTest, seedDB } from '../src/db/db'
import {
  applyRefIndex, assetRepo, buildAssetRefIndex, categoryRepo, paperRepo, questionRepo, retargetAssetReferences, today,
} from '../src/db/repo'
import {
  compressBatch, compressCandidates, deleteOrphans, describeStorageError,
  estimateStorage, findOrphanAssets, formatBytes, sumAssets,
} from '../src/services/storage'
import { estimateCompressedBytes, shouldCompress } from '../src/services/image'
import type { Question } from '../src/types'

// ===== 存储占用估算 与 图片体积管理 自测 =====

let seq = 0
function makeQuestion(over: Partial<Question> = {}): Question {
  seq += 1
  const now = new Date().toISOString()
  return {
    id: `q-${seq}`,
    userId: 'user-default',
    subjectId: 'sub-math',
    categoryId: undefined,
    gradeId: undefined,
    questionTypeId: undefined,
    errorReasonId: undefined,
    title: `测试错题 ${seq}`,
    questionDate: today(),
    status: 'learning',
    correctCount: 0,
    reviewCount: 0,
    nextReviewAt: today(),
    mainAssetId: 'asset-x',
    auxAssetIds: [],
    answerErased: false,
    createdAt: now,
    updatedAt: now,
    ...over,
  }
}

async function putAsset(id: string, bytes: number, kind = 'processed', width = 2000, height = 1500) {
  await assetRepo.put({
    id,
    blob: new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }),
    width, height,
    mime: 'image/jpeg',
    kind: kind as never,
    createdAt: new Date().toISOString(),
  })
}

beforeEach(async () => {
  __resetDBForTest()
  ;(globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory()
  await seedDB()
})

describe('字节格式化（KB/MB/GB，保留 1 位小数）', () => {
  it('边界值转换', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(500)).toBe('500 B')
    expect(formatBytes(1024)).toBe('1.0 KB')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB')
    expect(formatBytes(2.5 * 1024 * 1024)).toBe('2.5 MB')
    expect(formatBytes(1.5 * 1024 * 1024 * 1024)).toBe('1.5 GB')
    expect(formatBytes(-5)).toBe('—')
    expect(formatBytes(Number.NaN)).toBe('—')
  })
})

describe('存储估算 API 兼容性', () => {
  it('navigator.storage 不存在时返回友好状态而非抛错', async () => {
    const r = await estimateStorage()
    expect(r.supported).toBe(false)
    expect(typeof r.reason).toBe('string')
    expect(r.reason!.length).toBeGreaterThan(0)
  })
})

describe('assets Blob 字节精确统计', () => {
  it('逐个求和与数量正确', async () => {
    await putAsset('a1', 1000, 'processed')
    await putAsset('a2', 2000, 'processed')
    await putAsset('a3', 500, 'thumb')
    const stats = await sumAssets()
    expect(stats.count).toBe(3)
    expect(stats.bytes).toBe(3500)
    const processed = stats.byKind.find((k) => k.kind === 'processed')!
    expect(processed.bytes).toBe(3000)
  })

  it('导入备份后统计可刷新（数量增加）', async () => {
    const { exportUserData, importUserData, clearUserData } = await import('../src/services/backup')
    await putAsset('a-bk', 800)
    await questionRepo.put(makeQuestion({ id: 'q-bk', mainAssetId: 'a-bk' }))
    const json = await exportUserData('user-default')
    await clearUserData('user-default')
    expect((await sumAssets()).count).toBe(0)
    await importUserData(json, 'user-default')
    expect((await sumAssets()).count).toBeGreaterThanOrEqual(1)
  })
})

describe('压缩判定与估算（纯函数）', () => {
  it('小图与已达标图不压缩，永不放大', () => {
    const opts = { maxSide: 1600 }
    expect(shouldCompress({ width: 4000, height: 3000 }, 20 * 1024, opts)).toBe(false) // 太小
    expect(shouldCompress({ width: 1000, height: 800 }, 100 * 1024, opts)).toBe(true) // 体积可观可重编码
    expect(shouldCompress({ width: 4000, height: 3000 }, 100 * 1024, opts)).toBe(true) // 超长边
    expect(shouldCompress({ width: 800, height: 600 }, 100 * 1024, { maxSide: 2000 })).toBe(true) // 长边未超但可重编码
    expect(estimateCompressedBytes({ width: 4000, height: 3000 }, 1_000_000, { maxSide: 1600, quality: 0.75 }))
      .toBeLessThan(1_000_000)
  })
})

describe('引用改写：多题共用 asset 不误删', () => {
  it('retargetAssetReferences 同步题目/原图/附图/练习卷/草稿全部引用', async () => {
    await putAsset('old-asset', 1000)
    await putAsset('new-asset', 500)
    await questionRepo.put(makeQuestion({ id: 'q1', mainAssetId: 'old-asset' }))
    await questionRepo.put(makeQuestion({ id: 'q2', originalAssetId: 'old-asset', auxAssetIds: ['old-asset', 'other'] }))
    await paperRepo.put({
      id: 'paper-1', userId: 'user-default', title: '卷', createdAt: new Date().toISOString(),
      filters: {}, layout: { defaultScale: 0.85, defaultBlankMm: 0, includeAnswer: false },
      items: [{ questionId: 'q1', assetId: 'old-asset', title: 't', order: 0, scale: 0.85, blankMm: 0, includeAnswer: false }],
    })
    const refs = await retargetAssetReferences('old-asset', 'new-asset')
    expect(refs).toBeGreaterThanOrEqual(4) // q1 主图 + q2 原图 + 附图 + 练习卷
    expect((await questionRepo.get('q1'))!.mainAssetId).toBe('new-asset')
    expect((await questionRepo.get('q2'))!.originalAssetId).toBe('new-asset')
    expect((await questionRepo.get('q2'))!.auxAssetIds).toContain('new-asset')
    expect((await questionRepo.get('q2'))!.auxAssetIds).toContain('other') // 非目标引用不动
    expect((await paperRepo.get('paper-1'))!.items[0].assetId).toBe('new-asset')
    // 旧资产已无任何引用 → 孤儿扫描能发现
    const orphans = await findOrphanAssets()
    expect(orphans.some((o) => o.id === 'old-asset')).toBe(true)
  })

  it('deleteOrphans 只删除无引用资产，被多题共用的不会误删', async () => {
    await putAsset('shared', 1000)
    await putAsset('lonely', 800)
    await questionRepo.put(makeQuestion({ id: 'qA', mainAssetId: 'shared' }))
    await questionRepo.put(makeQuestion({ id: 'qB', mainAssetId: 'shared' })) // 两题共用
    const orphans = await findOrphanAssets()
    expect(orphans.some((o) => o.id === 'shared')).toBe(false) // 共用资产不是孤儿
    expect(orphans.some((o) => o.id === 'lonely')).toBe(true)
    const r = await deleteOrphans(['shared', 'lonely'])
    expect(r.deleted).toBe(1)
    expect(await assetRepo.get('shared')).toBeDefined() // 共用资产保留
    expect(await assetRepo.get('lonely')).toBeUndefined()
  })
})

describe('批量压缩编排（注入假压缩器）', () => {
  it('压缩成功：生成衍生图、改写引用、汇总释放字节与进度', async () => {
    await putAsset('big-1', 10_000, 'processed', 4000, 3000)
    await questionRepo.put(makeQuestion({ id: 'q-big', mainAssetId: 'big-1' }))
    const progress: number[] = []
    const summary = await compressBatch(
      ['big-1'],
      { maxSide: 1600, quality: 0.75, keepOriginal: true },
      {
        compress: async () => ({ blob: new Blob([new Uint8Array(4000)], { type: 'image/webp' }), width: 1600, height: 1200, mime: 'image/webp' }),
        onProgress: (p) => progress.push(p.done),
      },
    )
    expect(summary.success).toBe(1)
    expect(summary.savedBytes).toBe(6000)
    expect(progress).toEqual([1])
    const q = (await questionRepo.get('q-big'))!
    expect(q.mainAssetId).not.toBe('big-1') // 引用已改写
    expect(await assetRepo.get('big-1')).toBeDefined() // keepOriginal=true 保留旧图（恢复路径）
    const q2 = (await questionRepo.get('q-big'))!
    expect(await assetRepo.get(q2.mainAssetId)).toBeDefined() // 新图存在
    // WebP 编码成功 → mime 为 webp
    expect((await assetRepo.get(q2.mainAssetId))!.mime).toBe('image/webp')
  })

  it('压缩失败：原图与引用保持不变，失败计入摘要', async () => {
    await putAsset('keep-1', 10_000, 'processed', 4000, 3000)
    await questionRepo.put(makeQuestion({ id: 'q-keep', mainAssetId: 'keep-1' }))
    const summary = await compressBatch(
      ['keep-1'],
      { maxSide: 1600, quality: 0.75, keepOriginal: true },
      { compress: async () => { throw new Error('图片解码失败') } },
    )
    expect(summary.failed).toBe(1)
    expect(summary.failures[0].error).toContain('解码失败')
    const q = (await questionRepo.get('q-keep'))!
    expect(q.mainAssetId).toBe('keep-1') // 引用未变
    expect(await assetRepo.get('keep-1')).toBeDefined() // 原图未变
  })

  it('压缩结果不小于原图时跳过，保留原图', async () => {
    await putAsset('small-1', 2000, 'processed', 800, 600)
    const summary = await compressBatch(
      ['small-1'],
      { maxSide: 1600, quality: 0.75, keepOriginal: true },
      { compress: async () => ({ blob: new Blob([new Uint8Array(3000)], { type: 'image/jpeg' }), width: 800, height: 600, mime: 'image/jpeg' }) },
    )
    expect(summary.skipped).toBe(1)
    expect(summary.success).toBe(0)
    expect(await assetRepo.get('small-1')).toBeDefined()
  })

  it('keepOriginal=false 时删除旧资产（仅限已无引用的）', async () => {
    await putAsset('drop-1', 10_000, 'processed', 4000, 3000)
    await questionRepo.put(makeQuestion({ id: 'q-drop', mainAssetId: 'drop-1' }))
    const summary = await compressBatch(
      ['drop-1'],
      { maxSide: 1600, quality: 0.75, keepOriginal: false },
      { compress: async () => ({ blob: new Blob([new Uint8Array(3000)], { type: 'image/webp' }), width: 1600, height: 1200, mime: 'image/webp' }) },
    )
    expect(summary.success).toBe(1)
    expect(await assetRepo.get('drop-1')).toBeUndefined() // 旧图已清理（引用已改写，安全）
  })

  it('压缩候选：排除缩略图与小图，给出可释放估算值', async () => {
    await putAsset('big', 200_000, 'processed', 4000, 3000)
    await putAsset('thumb-skip', 5000, 'thumb', 480, 360)
    await putAsset('tiny-skip', 1000, 'processed', 800, 600)
    const r = await compressCandidates({ maxSide: 1600, quality: 0.75 })
    expect(r.ids).toContain('big')
    expect(r.ids).not.toContain('thumb-skip')
    expect(r.ids).not.toContain('tiny-skip')
    expect(r.estimatedSavings).toBeGreaterThan(0)
    expect(r.estimatedSavings).toBeLessThan(200_000) // 是"估算"，不会超过原大小
  })
})

describe('存储错误分类（配额不足等）', () => {
  it('QuotaExceededError 映射为带建议的友好提示', () => {
    const msg = describeStorageError({ name: 'QuotaExceededError' })
    expect(msg).toContain('存储空间不足')
    expect(msg).toContain('原有数据未受影响')
    expect(msg).toContain('备份')
    expect(describeStorageError({ code: 22 })).toContain('配额已满')
    expect(describeStorageError(new Error('其他错误'))).toContain('其他错误')
  })
})

describe('孤几资产扫描', () => {
  it('草稿引用的 source 资产不算孤儿', async () => {
    const { draftRepo, newId } = await import('../src/db/repo')
    await putAsset('draft-src', 3000, 'source')
    const { default: dayjs } = await import('dayjs')
    void dayjs
    await draftRepo.put({
      id: newId(), userId: 'user-default', sourceAssetId: 'draft-src',
      box: { x: 0, y: 0, w: 1, h: 1 }, subjectId: 'sub-math', questionDate: today(),
      status: 'pending', title: '草稿', createdAt: new Date().toISOString(),
    })
    const orphans = await findOrphanAssets()
    expect(orphans.some((o) => o.id === 'draft-src')).toBe(false)
  })

  it('分类删除不影响资产统计', async () => {
    await putAsset('z1', 100)
    await categoryRepo.put({ id: 'cat-z', name: '临时', subjectId: 'sub-math', createdAt: new Date().toISOString() })
    await categoryRepo.delete('cat-z')
    expect((await sumAssets()).bytes).toBeGreaterThanOrEqual(100)
  })
})

describe('vi 可用性（进度回调使用 stub 验证）', () => {
  it('批量进度按序推进', async () => {
    await putAsset('p1', 10_000, 'processed', 4000, 3000)
    await putAsset('p2', 10_000, 'processed', 4000, 3000)
    const spy = vi.fn()
    await compressBatch(
      ['p1', 'p2'],
      { maxSide: 1600, quality: 0.75, keepOriginal: true },
      {
        compress: async () => ({ blob: new Blob([new Uint8Array(3000)], { type: 'image/webp' }), width: 1600, height: 1200, mime: 'image/webp' }),
        onProgress: spy,
      },
    )
    expect(spy).toHaveBeenCalledTimes(2)
    expect(spy).toHaveBeenLastCalledWith({ done: 2, total: 2 })
  })
})

describe('缩略图接线（thumbAssetId 引用链）', () => {
  it('hardDelete 清理题目缩略图资产，不影响其他题目', async () => {
    await putAsset('m1', 1000)
    await putAsset('t1', 300, 'thumb')
    await putAsset('m2', 1000)
    await putAsset('t2', 300, 'thumb')
    await questionRepo.put(makeQuestion({ id: 'q1', mainAssetId: 'm1', thumbAssetId: 't1' }))
    await questionRepo.put(makeQuestion({ id: 'q2', mainAssetId: 'm2', thumbAssetId: 't2' }))
    await questionRepo.hardDelete('q1')
    expect(await assetRepo.get('m1')).toBeUndefined()
    expect(await assetRepo.get('t1')).toBeUndefined()
    expect(await assetRepo.get('m2')).toBeDefined()
    expect(await assetRepo.get('t2')).toBeDefined()
  })

  it('孤儿扫描保护缩略图引用', async () => {
    await putAsset('m3', 1000)
    await putAsset('t3', 300, 'thumb')
    await putAsset('lonely-2', 500)
    await questionRepo.put(makeQuestion({ id: 'q3', mainAssetId: 'm3', thumbAssetId: 't3' }))
    const orphans = await findOrphanAssets()
    expect(orphans.some((o) => o.id === 't3')).toBe(false)
    expect(orphans.some((o) => o.id === 'lonely-2')).toBe(true)
  })

  it('备份导出包含缩略图资产，导入后可读', async () => {
    const { exportUserData, importUserData } = await import('../src/services/backup')
    await putAsset('m4', 800)
    await putAsset('t4', 200, 'thumb')
    await questionRepo.put(makeQuestion({ id: 'q4', mainAssetId: 'm4', thumbAssetId: 't4' }))
    const json = await exportUserData('user-default')
    expect(json).toContain('"t4"')
    await importUserData(json, 'user-default')
    expect(await assetRepo.get('t4')).toBeDefined()
  })
})

describe('缩略图回填（注入假生成器）', () => {
  it('只为缺失 thumb 的旧题生成，幂等可重跑', async () => {
    await putAsset('old-main', 1000)
    await questionRepo.put(makeQuestion({ id: 'q-old', mainAssetId: 'old-main' }))
    const { backfillThumbs } = await import('../src/services/storage')
    let calls = 0
    const r1 = await backfillThumbs('user-default', {
      makeThumb: async () => {
        calls += 1
        return {
          id: `thumb-gen-${calls}`, blob: new Blob([new Uint8Array(50)]), width: 480, height: 360,
          mime: 'image/jpeg', kind: 'thumb' as never, createdAt: new Date().toISOString(),
        }
      },
    })
    expect(r1.generated).toBe(1)
    expect((await questionRepo.get('q-old'))!.thumbAssetId).toBe('thumb-gen-1')
    expect(await assetRepo.get('thumb-gen-1')).toBeDefined()
    const r2 = await backfillThumbs('user-default', { makeThumb: async () => { calls += 1; throw new Error('不应再生成') } })
    expect(r2.generated).toBe(0)
    expect(calls).toBe(1)
  })
})

describe('练习卷惰性快照（copy-on-delete）', () => {
  it('buildPaper 不再复制资产：卷内直接引用源题图', async () => {
    const { buildPaper } = await import('../src/services/paper')
    await putAsset('src-main', 1000)
    await putAsset('src-orig', 800, 'original')
    await questionRepo.put(makeQuestion({ id: 'q-snap2', mainAssetId: 'src-main', originalAssetId: 'src-orig', note: '错因：抄错数字；思路：先通分再相加' }))
    const before = (await sumAssets()).count
    const paper = await buildPaper({
      userId: 'user-default', title: '卷',
      filters: {}, selectedIds: ['q-snap2'],
      defaultScale: 0.85, defaultBlankMm: 0, includeAnswer: true,
    })
    expect(paper.items).toHaveLength(1)
    expect(paper.items[0].assetId).toBe('src-main')
    expect(paper.items[0].originalAssetId).toBe('src-orig')
    expect(paper.items[0].note).toBe('错因：抄错数字；思路：先通分再相加') // 笔记随卷快照，供「笔记」框排版
    expect((await sumAssets()).count).toBe(before) // 组卷零复制
  })

  it('hardDelete 补快照：被两卷引用的题删除后，两卷共享同一副本、源资产已删', async () => {
    const { buildPaper } = await import('../src/services/paper')
    await putAsset('del-main', 1000)
    await questionRepo.put(makeQuestion({ id: 'q-del', mainAssetId: 'del-main' }))
    const p1 = await buildPaper({ userId: 'user-default', title: '卷一', filters: {}, selectedIds: ['q-del'], defaultScale: 0.85, defaultBlankMm: 0, includeAnswer: false })
    const p2 = await buildPaper({ userId: 'user-default', title: '卷二', filters: {}, selectedIds: ['q-del'], defaultScale: 0.85, defaultBlankMm: 0, includeAnswer: false })
    expect(p1.items[0].assetId).toBe('del-main')
    expect(p2.items[0].assetId).toBe('del-main')
    await questionRepo.hardDelete('q-del')
    expect(await assetRepo.get('del-main')).toBeUndefined() // 源资产已删
    const np1 = (await paperRepo.get(p1.id))!
    const np2 = (await paperRepo.get(p2.id))!
    const snapId = np1.items[0].assetId
    expect(snapId).not.toBe('del-main') // 已改写到副本
    expect(np2.items[0].assetId).toBe(snapId) // 两卷共享同一副本
    expect(await assetRepo.get(snapId)).toBeDefined() // 副本可读
  })

  it('hardDelete 无卷引用：资产直接删除（与旧行为一致）', async () => {
    await putAsset('plain', 1000)
    await putAsset('plain-thumb', 200, 'thumb')
    await questionRepo.put(makeQuestion({ id: 'q-plain', mainAssetId: 'plain', thumbAssetId: 'plain-thumb' }))
    await questionRepo.hardDelete('q-plain')
    expect(await assetRepo.get('plain')).toBeUndefined()
    expect(await assetRepo.get('plain-thumb')).toBeUndefined()
  })

  it('hardDelete 含 original 的卷：原始图同样固化', async () => {
    const { buildPaper } = await import('../src/services/paper')
    await putAsset('ans-main', 1000)
    await putAsset('ans-orig', 800, 'original')
    await questionRepo.put(makeQuestion({ id: 'q-ans', mainAssetId: 'ans-main', originalAssetId: 'ans-orig' }))
    const paper = await buildPaper({ userId: 'user-default', title: '卷', filters: {}, selectedIds: ['q-ans'], defaultScale: 0.85, defaultBlankMm: 0, includeAnswer: true })
    await questionRepo.hardDelete('q-ans')
    const np = (await paperRepo.get(paper.id))!
    expect(await assetRepo.get(np.items[0].assetId)).toBeDefined()
    expect(np.items[0].originalAssetId).not.toBe('ans-orig')
    expect(await assetRepo.get(np.items[0].originalAssetId!)).toBeDefined()
  })

  it('源资产被其他题目引用时：不复制、卷继续引用存活资产', async () => {
    const { buildPaper } = await import('../src/services/paper')
    await putAsset('shared-main', 1000)
    await questionRepo.put(makeQuestion({ id: 'q-a', mainAssetId: 'shared-main' }))
    await questionRepo.put(makeQuestion({ id: 'q-b', mainAssetId: 'shared-main' }))
    const paper = await buildPaper({ userId: 'user-default', title: '卷', filters: {}, selectedIds: ['q-a'], defaultScale: 0.85, defaultBlankMm: 0, includeAnswer: false })
    await questionRepo.hardDelete('q-a')
    const np = (await paperRepo.get(paper.id))!
    expect(np.items[0].assetId).toBe('shared-main') // 仍被 q-b 引用 → 不复制不删
    expect(await assetRepo.get('shared-main')).toBeDefined()
  })

  it('并发彻底删除同一张卷里的两道题：两处引用都改写到有效快照', async () => {
    const { buildPaper } = await import('../src/services/paper')
    await putAsset('c-main-a', 1000)
    await putAsset('c-main-b', 900)
    await questionRepo.put(makeQuestion({ id: 'q-ca', mainAssetId: 'c-main-a' }))
    await questionRepo.put(makeQuestion({ id: 'q-cb', mainAssetId: 'c-main-b' }))
    const paper = await buildPaper({
      userId: 'user-default', title: '卷', filters: {}, selectedIds: ['q-ca', 'q-cb'],
      defaultScale: 0.85, defaultBlankMm: 0, includeAnswer: false,
    })
    await Promise.all([questionRepo.hardDelete('q-ca'), questionRepo.hardDelete('q-cb')])
    const items = (await paperRepo.get(paper.id))!.items
    expect(items).toHaveLength(2)
    for (const it of items) {
      expect(await assetRepo.get(it.assetId)).toBeDefined() // 每处引用都能取到图，不会出现空白题图
      expect(it.assetId).not.toBe('c-main-a')
      expect(it.assetId).not.toBe('c-main-b')
    }
  })
})

describe('批量引用改写与统计缓存（反向索引 + 脏标记）', () => {
  it('applyRefIndex 批量改写：状态正确、计数逐字段、未涉及引用不动', async () => {
    await putAsset('old-1', 1000)
    await putAsset('old-2', 800)
    await putAsset('new-1', 500)
    await putAsset('new-2', 400)
    await putAsset('other', 100)
    await questionRepo.put(makeQuestion({ id: 'q1', mainAssetId: 'old-1', auxAssetIds: ['old-2', 'other'] }))
    await questionRepo.put(makeQuestion({ id: 'q2', originalAssetId: 'old-1' }))
    await paperRepo.put({
      id: 'p1', userId: 'user-default', title: '卷', createdAt: new Date().toISOString(),
      filters: {}, layout: { defaultScale: 0.85, defaultBlankMm: 0, includeAnswer: false },
      items: [
        { questionId: 'q1', assetId: 'old-1', title: 't', order: 0, scale: 0.85, blankMm: 0, includeAnswer: false },
        { questionId: 'q2', assetId: 'old-2', originalAssetId: 'old-1', title: 't2', order: 1, scale: 0.85, blankMm: 0, includeAnswer: true },
      ],
    })
    const idx = await buildAssetRefIndex()
    const pairs = new Map([['old-1', 'new-1'], ['old-2', 'new-2']])
    const refs = await applyRefIndex(idx, pairs)
    // 计数口径与 retarget 一致：题目字段（q1 主图+附图=2，q2 原图=1）+ 卷字段（3）= 6
    expect(refs).toBe(6)
    const q1 = (await questionRepo.get('q1'))!
    expect(q1.mainAssetId).toBe('new-1')
    expect(q1.auxAssetIds).toEqual(['new-2', 'other']) // 非目标引用不动
    const q2 = (await questionRepo.get('q2'))!
    expect(q2.originalAssetId).toBe('new-1')
    const p1 = (await paperRepo.get('p1'))!
    expect(p1.items[0].assetId).toBe('new-1')
    expect(p1.items[1].assetId).toBe('new-2')
    expect(p1.items[1].originalAssetId).toBe('new-1')
    // 旧资产已无引用 → 孤儿扫描（getAllKeys 版）可发现，bytes 取登记值
    const orphans = await findOrphanAssets()
    expect(orphans.some((o) => o.id === 'old-1')).toBe(true)
    expect(orphans.some((o) => o.id === 'new-1')).toBe(false)
    expect(orphans.find((o) => o.id === 'old-1')!.bytes).toBe(1000)
  })

  it('sumAssets 脏标记缓存：写入后重算、无写入复用、删除后重算', async () => {
    await putAsset('s1', 1000)
    const a = await sumAssets()
    expect(a.count).toBe(1)
    expect(a.bytes).toBe(1000)
    await putAsset('s2', 500)
    const b = await sumAssets() // 脏 → 全量重算
    expect(b.count).toBe(2)
    expect(b.bytes).toBe(1500)
    const c = await sumAssets() // 干净 → 缓存复用
    expect(c.bytes).toBe(1500)
    await assetRepo.delete('s2')
    const d = await sumAssets()
    expect(d.count).toBe(1)
    expect(d.bytes).toBe(1000)
  })

  it('hardDelete / 导入 / 清空都会置脏，统计不出现陈旧值', async () => {
    const { exportUserData, importUserData, clearUserData } = await import('../src/services/backup')
    await putAsset('bk-1', 900)
    await questionRepo.put(makeQuestion({ id: 'q-bk2', mainAssetId: 'bk-1' }))
    await sumAssets() // 预热缓存
    await questionRepo.hardDelete('q-bk2')
    expect((await sumAssets()).count).toBe(0) // hardDelete 置脏 → 重算
    await putAsset('bk-2', 700)
    await questionRepo.put(makeQuestion({ id: 'q-bk3', mainAssetId: 'bk-2' }))
    const json = await exportUserData('user-default')
    await clearUserData('user-default')
    expect((await sumAssets()).count).toBe(0) // 清空置脏 → 重算
    await importUserData(json, 'user-default')
    expect((await sumAssets()).count).toBe(1) // 导入置脏 → 重算
  })
})
