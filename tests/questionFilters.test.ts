import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import { __resetDBForTest, seedDB } from '../src/db/db'
import { questionRepo } from '../src/db/repo'
import type { Question } from '../src/types'

// ===== 错题本首页筛选维度自测（标签 + 日期 + 关键词搜索） =====

const UID = 'user-default'

function q(over: Partial<Question>): Question {
  const now = new Date().toISOString()
  return {
    id: 'q-x',
    userId: UID,
    subjectId: 'sub-math',
    title: '默认标题',
    questionDate: '2026-12-01',
    status: 'learning',
    correctCount: 0,
    reviewCount: 0,
    nextReviewAt: '2026-12-01',
    mainAssetId: 'a-1',
    auxAssetIds: [],
    answerErased: false,
    createdAt: now,
    updatedAt: now,
    ...over,
  }
}

beforeEach(async () => {
  __resetDBForTest()
  ;(globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory()
  await seedDB()
  await questionRepo.put(q({ id: 'q1', title: '函数单调性', questionDate: '2026-12-01', gradeId: 'g2', questionTypeId: 't1', errorReasonId: 'r1' }))
  await questionRepo.put(q({ id: 'q2', title: '英语完形', questionDate: '2026-12-10', subjectId: 'sub-eng', gradeId: 'g3', questionTypeId: 't2', errorReasonId: 'r2', ocrText: 'Read the passage and choose' }))
  await questionRepo.put(q({ id: 'q3', title: '几何证明', questionDate: '2026-12-20', gradeId: 'g2', questionTypeId: 't1', errorReasonId: 'r2', note: '辅助线想不出来' }))
  await questionRepo.put(q({ id: 'q4', title: '已删除题', questionDate: '2026-12-15', deletedAt: new Date().toISOString(), gradeId: 'g2' }))
})

describe('questionRepo.list 筛选', () => {
  it('年级 / 题型 / 错因三个标签维度可组合', async () => {
    const only = await questionRepo.list(UID, { gradeId: 'g2' })
    expect(only.map((x) => x.id).sort()).toEqual(['q1', 'q3'])

    const combo = await questionRepo.list(UID, { gradeId: 'g2', questionTypeId: 't1', errorReasonId: 'r2' })
    expect(combo.map((x) => x.id)).toEqual(['q3'])
  })

  it('分类筛选生效', async () => {
    const r = await questionRepo.list(UID, { categoryId: 'cat-none' })
    expect(r).toEqual([])
  })

  it('日期闭区间筛选（含两端）', async () => {
    const r = await questionRepo.list(UID, { dateFrom: '2026-12-01', dateTo: '2026-12-10' })
    expect(r.map((x) => x.id).sort()).toEqual(['q1', 'q2'])
  })

  it('关键词搜索覆盖 OCR 题干与笔记，而非只有标题', async () => {
    expect((await questionRepo.list(UID, { search: 'passage' })).map((x) => x.id)).toEqual(['q2'])
    expect((await questionRepo.list(UID, { search: '辅助线' })).map((x) => x.id)).toEqual(['q3'])
    expect((await questionRepo.list(UID, { search: '几何' })).map((x) => x.id)).toEqual(['q3'])
  })

  it('回收站场景：includeDeleted 下筛选条件同样生效', async () => {
    const deleted = (await questionRepo.list(UID, { includeDeleted: true, gradeId: 'g2' })).filter((x) => x.deletedAt)
    expect(deleted.map((x) => x.id)).toEqual(['q4'])

    const none = (await questionRepo.list(UID, { includeDeleted: true, gradeId: 'g3' })).filter((x) => x.deletedAt)
    expect(none).toEqual([])
  })
})

describe('questionRepo.listDeleted（回收站专用）', () => {
  beforeEach(async () => {
    // 固定外层用例中 q4 的删除/题目日期，避免依赖真实时钟导致顺序不稳定
    const q4 = (await questionRepo.get('q4'))!
    await questionRepo.put({ ...q4, questionDate: '2026-12-05', deletedAt: '2026-12-05T08:00:00.000Z' })
    await questionRepo.put(q({ id: 'd-old', title: '早删除的数学题', questionDate: '2026-12-02', gradeId: 'g2', deletedAt: '2026-12-02T08:00:00.000Z' }))
    await questionRepo.put(q({ id: 'd-new', title: '刚删除的英语题', questionDate: '2026-12-12', subjectId: 'sub-eng', gradeId: 'g3', deletedAt: '2026-12-12T08:00:00.000Z' }))
  })

  it('只返回已删除题，且按删除时间倒序（刚删的在最前）', async () => {
    const ids = (await questionRepo.listDeleted(UID)).map((x) => x.id)
    expect(ids).toEqual(['d-new', 'q4', 'd-old'])
    // 未删除的题不出现
    expect(ids).not.toContain('q1')
  })

  it('年级 / 学科 / 关键词筛选在回收站生效', async () => {
    expect((await questionRepo.listDeleted(UID, { gradeId: 'g2' })).map((x) => x.id).sort()).toEqual(['d-old', 'q4'])
    expect((await questionRepo.listDeleted(UID, { subjectId: 'sub-eng' })).map((x) => x.id)).toEqual(['d-new'])
    expect((await questionRepo.listDeleted(UID, { search: '早删除' })).map((x) => x.id)).toEqual(['d-old'])
  })

  it('日期区间在回收站按题目日期过滤', async () => {
    expect((await questionRepo.listDeleted(UID, { dateFrom: '2026-12-10', dateTo: '2026-12-31' })).map((x) => x.id)).toEqual(['d-new'])
  })
})
