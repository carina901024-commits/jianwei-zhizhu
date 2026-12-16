import dayjs from 'dayjs'
import { getDB, newId } from './db'
import type {
  Asset, Box, Category, Draft, ID, Paper, PaperFilters, PaperItem, Question, QueueSnapshot,
  Review, Subject, User, UserSettings, Vocab, VocabKind,
} from '../types'
import { DEFAULT_DAILY_REVIEW_COUNT, DEFAULT_MASTERY_THRESHOLD } from '../types'

// ===== 仓储层：统一封装各 Store 的读写 =====

// ---------- users ----------
export const userRepo = {
  async all(): Promise<User[]> {
    const db = await getDB()
    return db.getAll('users')
  },
  async get(id: ID): Promise<User | undefined> {
    return (await getDB()).get('users', id)
  },
  async put(u: User): Promise<void> {
    await (await getDB()).put('users', u)
  },
  async delete(id: ID): Promise<void> {
    await (await getDB()).delete('users', id)
  },
}

// ---------- subjects ----------
export const subjectRepo = {
  async all(): Promise<Subject[]> {
    const db = await getDB()
    const list = await db.getAll('subjects')
    return list.sort((a, b) => a.order - b.order)
  },
  async put(s: Subject): Promise<void> {
    await (await getDB()).put('subjects', s)
  },
  async delete(id: ID): Promise<void> {
    await (await getDB()).delete('subjects', id)
  },
}

// ---------- categories ----------
export const categoryRepo = {
  async all(): Promise<Category[]> {
    return (await getDB()).getAll('categories')
  },
  async bySubject(subjectId: ID): Promise<Category[]> {
    return (await getDB()).getAllFromIndex('categories', 'by-subject', subjectId)
  },
  async put(c: Category): Promise<void> {
    await (await getDB()).put('categories', c)
  },
  async delete(id: ID): Promise<void> {
    const db = await getDB()
    // R5：删除分类后题目回到未分类
    const tx = db.transaction('questions', 'readwrite')
    let cursor = await tx.store.index('by-user').openCursor()
    while (cursor) {
      if (cursor.value.categoryId === id) {
        await cursor.update({ ...cursor.value, categoryId: undefined, updatedAt: new Date().toISOString() })
      }
      cursor = await cursor.continue()
    }
    await tx.done
    await db.delete('categories', id)
  },
}

// ---------- vocabs（题目类型 / 错误原因 / 所属年级） ----------
export const vocabRepo = {
  async byKind(kind: VocabKind): Promise<Vocab[]> {
    const list = await (await getDB()).getAllFromIndex('vocabs', 'by-kind', kind)
    return list.sort((a, b) => a.order - b.order)
  },
  async put(v: Vocab): Promise<void> {
    await (await getDB()).put('vocabs', v)
  },
  /** 删除标签并清理题目引用（引用字段回到"未设置"） */
  async delete(id: ID): Promise<void> {
    const db = await getDB()
    const tx = db.transaction('questions', 'readwrite')
    let cursor = await tx.store.openCursor()
    while (cursor) {
      const q = cursor.value
      if (q.gradeId === id || q.questionTypeId === id || q.errorReasonId === id) {
        await cursor.update({
          ...q,
          gradeId: q.gradeId === id ? undefined : q.gradeId,
          questionTypeId: q.questionTypeId === id ? undefined : q.questionTypeId,
          errorReasonId: q.errorReasonId === id ? undefined : q.errorReasonId,
          updatedAt: new Date().toISOString(),
        })
      }
      cursor = await cursor.continue()
    }
    await tx.done
    await db.delete('vocabs', id)
  },
}

// ---------- assets ----------

// 统计缓存键：sumAssets 脏标记缓存（资产写入时置脏，读取时重算并清脏）
export const ASSETS_STATS_KEY = 'assets-stats:v1'
export const ASSETS_STATS_DIRTY_KEY = 'assets-stats-dirty:v1'
// 兼容性关键点：部分手机浏览器（iOS Safari / 安卓 WebView）无法直接把 Blob 存入 IndexedDB
//（报 "Error preparing Blob/File data..."），因此入库前统一转 ArrayBuffer，读取时还原 Blob
export const assetRepo = {
  async get(id: ID): Promise<Asset | undefined> {
    const a = await (await getDB()).get('assets', id)
    if (!a) return undefined
    return { ...a, blob: unwrapAssetBlob(a) }
  },
  async put(a: Asset): Promise<void> {
    const db = await getDB()
    const blob = a.blob instanceof Blob ? a.blob : new Blob([a.blob as unknown as ArrayBuffer], { type: a.mime })
    // Blob → ArrayBuffer：规避 Safari / WebView 的 Blob 存储限制
    const data = await blob.arrayBuffer()
    try {
      // 同事务登记 bytes 与统计脏标记：bytes 供统计/孤儿扫描免载 Blob；脏标记保证 sumAssets 下次重算
      const tx = db.transaction(['assets', 'meta'], 'readwrite')
      await tx.objectStore('assets').put({ ...a, blob: data as unknown as Blob, bytes: data.byteLength })
      await tx.objectStore('meta').put({ key: ASSETS_STATS_DIRTY_KEY, value: true })
      await tx.done
    } catch (e) {
      // 配额不足：包装为带明确建议的错误，不覆盖不清空旧数据，由上层 UI 展示
      const err = e as { name?: string; code?: number }
      if (err?.name === 'QuotaExceededError' || err?.code === 22) {
        throw new Error('浏览器存储空间不足（配额已满）。原有数据未受影响。建议先在「设置 → 数据管理」导出备份，或清理未引用资源后再试。')
      }
      throw e
    }
  },
  async delete(id: ID): Promise<void> {
    const db = await getDB()
    const tx = db.transaction(['assets', 'meta'], 'readwrite')
    await tx.objectStore('assets').delete(id)
    await tx.objectStore('meta').put({ key: ASSETS_STATS_DIRTY_KEY, value: true })
    await tx.done
  },
}

function unwrapAssetBlob(a: Asset): Blob {
  if (a.blob instanceof Blob) return a.blob
  return new Blob([a.blob as unknown as ArrayBuffer], { type: a.mime })
}

/** 将 oldId 的全部引用改写为 newId（题目主图/原图/附图、练习卷快照、草稿）。
 *  返回改写后的引用计数（断言 newId != oldId 由调用方保证）。 */
export async function retargetAssetReferences(oldId: string, newId: string): Promise<number> {
  if (oldId === newId) return 0
  const db = await getDB()
  let refs = 0
  const tx = db.transaction(['questions', 'papers', 'drafts'], 'readwrite')
  let cursor = await tx.objectStore('questions').openCursor()
  while (cursor) {
    const q = cursor.value
    const touch = (id?: string) => {
      if (id === oldId) { refs += 1; return newId }
      return id
    }
    const nextMain = touch(q.mainAssetId)
    const nextOrig = touch(q.originalAssetId)
    const auxChanged = (q.auxAssetIds ?? []).includes(oldId)
    const nextAux = (q.auxAssetIds ?? []).map((a) => touch(a))
    if (nextMain !== q.mainAssetId || nextOrig !== q.originalAssetId || auxChanged) {
      await cursor.update({
        ...q,
        mainAssetId: nextMain as string, // touch 仅等值替换，主图类型保持 string
        originalAssetId: nextOrig,
        auxAssetIds: nextAux as string[],
        updatedAt: new Date().toISOString(),
      })
    }
    cursor = await cursor.continue()
  }
  let pcursor = await tx.objectStore('papers').openCursor()
  while (pcursor) {
    const p = pcursor.value
    let changed = false
    const items = p.items.map((it) => {
      const next = { ...it }
      if (next.assetId === oldId) { next.assetId = newId; changed = true; refs += 1 }
      if (next.originalAssetId === oldId) { next.originalAssetId = newId; changed = true; refs += 1 }
      return next
    })
    if (changed) { await pcursor.update({ ...p, items }); }
    pcursor = await pcursor.continue()
  }
  let dcursor = await tx.objectStore('drafts').openCursor()
  while (dcursor) {
    const d = dcursor.value
    if (d.sourceAssetId === oldId) {
      refs += 1
      await dcursor.update({ ...d, sourceAssetId: newId })
    }
    dcursor = await dcursor.continue()
  }
  await tx.done
  return refs
}

// ===== 批量引用改写：反向索引一次全量读取 + 定点改写（替代逐资产全库扫描） =====

export interface AssetRefIndex {
  questions: Question[]
  papers: Paper[]
  drafts: Draft[]
}

/** 一次全量读取引用资产的三张表（均不含 Blob，体量小）供 applyRefIndex 批量改写 */
export async function buildAssetRefIndex(): Promise<AssetRefIndex> {
  const db = await getDB()
  const [questions, papers, drafts] = await Promise.all([
    db.getAll('questions'), db.getAll('papers'), db.getAll('drafts'),
  ])
  return { questions, papers, drafts }
}

/** 按 pairs（旧资产 id → 新资产 id）定点改写索引内全部引用并回写；返回改写的引用数。
 *  改写规则与 retargetAssetReferences 一致（含计数口径），只是批量一次回写。 */
export async function applyRefIndex(idx: AssetRefIndex, pairs: Map<ID, ID>): Promise<number> {
  const touch = (id?: string) => (id !== undefined && pairs.has(id) ? pairs.get(id)! : id)
  let refs = 0
  const qWrites: Question[] = []
  for (const q of idx.questions) {
    const nextMain = touch(q.mainAssetId)
    const nextOrig = touch(q.originalAssetId)
    const prevAux = q.auxAssetIds ?? []
    const nextAux = prevAux.map((a) => touch(a))
    const changed = nextMain !== q.mainAssetId
      || nextOrig !== q.originalAssetId
      || nextAux.some((a, k) => a !== prevAux[k])
    if (changed) {
      if (nextMain !== q.mainAssetId) refs += 1
      if (nextOrig !== q.originalAssetId) refs += 1
      for (let k = 0; k < nextAux.length; k++) if (nextAux[k] !== prevAux[k]) refs += 1
      qWrites.push({
        ...q,
        mainAssetId: nextMain as string,
        originalAssetId: nextOrig,
        auxAssetIds: nextAux as string[],
        updatedAt: new Date().toISOString(),
      })
    }
  }
  const pWrites: Paper[] = []
  for (const p of idx.papers) {
    let changed = false
    const items = p.items.map((it) => {
      const next = { ...it }
      if (next.assetId && pairs.has(next.assetId)) { next.assetId = pairs.get(next.assetId)!; changed = true; refs += 1 }
      if (next.originalAssetId && pairs.has(next.originalAssetId)) { next.originalAssetId = pairs.get(next.originalAssetId)!; changed = true; refs += 1 }
      return next
    })
    if (changed) pWrites.push({ ...p, items })
  }
  const dWrites: Draft[] = []
  for (const d of idx.drafts) {
    if (pairs.has(d.sourceAssetId)) {
      refs += 1
      dWrites.push({ ...d, sourceAssetId: pairs.get(d.sourceAssetId)! })
    }
  }
  const db = await getDB()
  const tx = db.transaction(['questions', 'papers', 'drafts'], 'readwrite')
  for (const q of qWrites) await tx.objectStore('questions').put(q)
  for (const p of pWrites) await tx.objectStore('papers').put(p)
  for (const d of dWrites) await tx.objectStore('drafts').put(d)
  await tx.done
  return refs
}

// ---------- questions ----------
export interface QuestionFilter {
  subjectId?: ID
  categoryId?: ID
  gradeId?: ID
  questionTypeId?: ID
  errorReasonId?: ID
  status?: Question['status'] | 'all'
  search?: string
  dateFrom?: string
  dateTo?: string
  includeDeleted?: boolean
}

export const questionRepo = {
  async get(id: ID): Promise<Question | undefined> {
    return (await getDB()).get('questions', id)
  },
  /** 列表查询：按用户 + 筛选条件，日期倒序 */
  async list(userId: ID, filter: QuestionFilter = {}): Promise<Question[]> {
    const db = await getDB()
    const all = await db.getAllFromIndex('questions', 'by-user', userId)
    let list = all.filter((q) => {
      if (!filter.includeDeleted && q.deletedAt) return false
      if (filter.subjectId && q.subjectId !== filter.subjectId) return false
      if (filter.categoryId && q.categoryId !== filter.categoryId) return false
      if (filter.gradeId && q.gradeId !== filter.gradeId) return false
      if (filter.questionTypeId && q.questionTypeId !== filter.questionTypeId) return false
      if (filter.errorReasonId && q.errorReasonId !== filter.errorReasonId) return false
      if (filter.status && filter.status !== 'all' && q.status !== filter.status) return false
      if (filter.dateFrom && q.questionDate < filter.dateFrom) return false
      if (filter.dateTo && q.questionDate > filter.dateTo) return false
      if (filter.search) {
        // 搜索覆盖标题 / OCR 题干 / 笔记：标题多为自动生成，只搜标题等于搜不到
        const s = filter.search.toLowerCase()
        const hay = `${q.title}\n${q.ocrText ?? ''}\n${q.note ?? ''}`.toLowerCase()
        if (!hay.includes(s)) return false
      }
      return true
    })
    list = list.sort((a, b) => (a.questionDate < b.questionDate ? 1 : a.questionDate > b.questionDate ? -1 : a.createdAt < b.createdAt ? 1 : -1))
    return list
  },
  /** 回收站列表：只看已删除，按删除时间倒序（刚删的排最前），筛选条件与错题本一致 */
  async listDeleted(userId: ID, filter: Omit<QuestionFilter, 'status' | 'includeDeleted'> = {}): Promise<Question[]> {
    const db = await getDB()
    const all = await db.getAllFromIndex('questions', 'by-user', userId)
    return all
      .filter((q) => {
        if (!q.deletedAt) return false
        if (filter.subjectId && q.subjectId !== filter.subjectId) return false
        if (filter.categoryId && q.categoryId !== filter.categoryId) return false
        if (filter.gradeId && q.gradeId !== filter.gradeId) return false
        if (filter.questionTypeId && q.questionTypeId !== filter.questionTypeId) return false
        if (filter.errorReasonId && q.errorReasonId !== filter.errorReasonId) return false
        if (filter.dateFrom && q.questionDate < filter.dateFrom) return false
        if (filter.dateTo && q.questionDate > filter.dateTo) return false
        if (filter.search) {
          const s = filter.search.toLowerCase()
          const hay = `${q.title}\n${q.ocrText ?? ''}\n${q.note ?? ''}`.toLowerCase()
          if (!hay.includes(s)) return false
        }
        return true
      })
      .sort((a, b) => (a.deletedAt! < b.deletedAt! ? 1 : a.deletedAt! > b.deletedAt! ? -1 : 0))
  },
  /** 练习卷筛选：学科 / 分类 / 标签（年级/题型/错因）/ 日期闭区间 / 状态 */
  async forPaper(userId: ID, f: PaperFilters): Promise<Question[]> {
    const db = await getDB()
    const all = await db.getAllFromIndex('questions', 'by-user', userId)
    return all.filter((q) => {
      if (q.deletedAt) return false
      if (f.subjectId && q.subjectId !== f.subjectId) return false
      if (f.categoryId && q.categoryId !== f.categoryId) return false
      if (f.gradeId && q.gradeId !== f.gradeId) return false
      if (f.questionTypeId && q.questionTypeId !== f.questionTypeId) return false
      if (f.errorReasonId && q.errorReasonId !== f.errorReasonId) return false
      if (f.status && f.status !== 'all' && q.status !== f.status) return false
      if (f.dateFrom && q.questionDate < f.dateFrom) return false
      if (f.dateTo && q.questionDate > f.dateTo) return false
      return true
    })
  },
  async put(q: Question): Promise<void> {
    await (await getDB()).put('questions', q)
  },
  /** 软删除进回收站 */
  async softDelete(id: ID): Promise<void> {
    const q = await this.get(id)
    if (!q) return
    q.deletedAt = new Date().toISOString()
    q.updatedAt = q.deletedAt
    await this.put(q)
  },
  async restore(id: ID): Promise<void> {
    const q = await this.get(id)
    if (!q) return
    q.deletedAt = undefined
    q.updatedAt = new Date().toISOString()
    await this.put(q)
  },
  /** 彻底删除：删除题目 + 关联复习记录；仍被历史练习卷引用的题图，
   *  先复制为快照副本并改写卷内引用（惰性快照 copy-on-delete），保证历史卷显示与删除前一致；
   *  其余未被其他题目 / 草稿引用的资产一并清理。 */
  async hardDelete(id: ID): Promise<void> {
    const db = await getDB()
    // 读与写放在同一个事务：读到的引用关系与写入保持一致（并发删除 / 并发新增引用不会互相覆盖）。
    // 事务内只 await IndexedDB 请求（无图片解码等外部异步操作），事务保持活跃
    const tx = db.transaction(['questions', 'reviews', 'assets', 'papers', 'drafts', 'meta'], 'readwrite')
    const q = await tx.objectStore('questions').get(id)
    if (!q) return // 无待处理请求，空事务自动结束
    const reviews = await tx.objectStore('reviews').index('by-question').getAll(id)
    const assetIds = [q.mainAssetId, q.thumbAssetId, q.originalAssetId, ...(q.auxAssetIds || [])].filter(Boolean) as ID[]
    const [allQuestions, allPapers, allDrafts] = await Promise.all([
      tx.objectStore('questions').getAll(), tx.objectStore('papers').getAll(), tx.objectStore('drafts').getAll(),
    ])
    // 练习卷以外的引用保护集：其他题目 / 草稿（主图 / 缩略图 / 原图 / 附图同样保护）
    const kept = new Set<ID>()
    for (const oq of allQuestions) {
      if (oq.id === id) continue
      ;[oq.mainAssetId, oq.thumbAssetId, oq.originalAssetId, ...(oq.auxAssetIds || [])].filter(Boolean).forEach((a) => kept.add(a as ID))
    }
    for (const d of allDrafts) kept.add(d.sourceAssetId)
    // 惰性快照：卷引用的、删除后将无其他引用的源资产 → 复制一份副本（同源多卷共享），卷内引用改写到副本；
    // 源资产仍被其他题目 / 草稿引用时保留原引用，不复制
    const snapOf = new Map<ID, Asset>()
    const now = new Date().toISOString()
    const paperWrites: Paper[] = []
    for (const p of allPapers) {
      let changed = false
      const items: PaperItem[] = []
      for (const it of p.items) {
        const next = { ...it }
        for (const key of ['assetId', 'originalAssetId'] as const) {
          const ref = next[key]
          if (!ref || !assetIds.includes(ref) || kept.has(ref)) continue
          let snap = snapOf.get(ref)
          if (!snap) {
            const src = await tx.objectStore('assets').get(ref) // 事务内读取快照源
            if (src) {
              snap = { ...src, id: newId(), createdAt: now }
              snapOf.set(ref, snap)
            }
          }
          if (snap) {
            next[key] = snap.id
            changed = true
          }
        }
        items.push(next)
      }
      if (changed) paperWrites.push({ ...p, items })
    }
    // 原子写：删题 → 补快照副本 → 改写卷 → 清理无引用资产 → 置统计脏标记
    await tx.objectStore('questions').delete(id)
    for (const r of reviews) await tx.objectStore('reviews').delete(r.id)
    for (const snap of snapOf.values()) await tx.objectStore('assets').put(snap)
    for (const p of paperWrites) await tx.objectStore('papers').put(p)
    for (const a of assetIds) if (!kept.has(a)) await tx.objectStore('assets').delete(a)
    await tx.objectStore('meta').put({ key: ASSETS_STATS_DIRTY_KEY, value: true })
    await tx.done
  },
}

// ---------- reviews ----------
export const reviewRepo = {
  async byUser(userId: ID): Promise<Review[]> {
    return (await getDB()).getAllFromIndex('reviews', 'by-user', userId)
  },
  async byQuestion(questionId: ID): Promise<Review[]> {
    const list = await (await getDB()).getAllFromIndex('reviews', 'by-question', questionId)
    return list.sort((a, b) => (a.reviewedAt < b.reviewedAt ? 1 : -1))
  },
  async put(r: Review): Promise<void> {
    await (await getDB()).put('reviews', r)
  },
}

// ---------- papers ----------
export const paperRepo = {
  async get(id: ID): Promise<Paper | undefined> {
    return (await getDB()).get('papers', id)
  },
  async listByUser(userId: ID): Promise<Paper[]> {
    const list = await (await getDB()).getAllFromIndex('papers', 'by-user', userId)
    return list.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
  },
  async put(p: Paper): Promise<void> {
    await (await getDB()).put('papers', p)
  },
  async delete(id: ID): Promise<void> {
    await (await getDB()).delete('papers', id)
  },
}

// ---------- settings ----------
export async function getSettings(userId: ID): Promise<UserSettings> {
  const db = await getDB()
  const s = await db.get('settings', userId)
  if (s) return s
  const def: UserSettings = {
    userId,
    dailyReviewCount: DEFAULT_DAILY_REVIEW_COUNT,
    masteryThreshold: DEFAULT_MASTERY_THRESHOLD,
    namingPresets: [],
  }
  await db.put('settings', def)
  return def
}

export async function saveSettings(s: UserSettings): Promise<void> {
  await (await getDB()).put('settings', s)
}

// ---------- meta（每日队列快照） ----------
export async function getMeta<T>(key: string): Promise<T | undefined> {
  const row = await (await getDB()).get('meta', key)
  return row?.value as T | undefined
}

export async function putMeta(key: string, value: unknown): Promise<void> {
  await (await getDB()).put('meta', { key, value })
}

export async function deleteMeta(key: string): Promise<void> {
  await (await getDB()).delete('meta', key)
}

export function queueKey(userId: ID, date: string): string {
  return `queue:${userId}:${date}`
}

export type { QueueSnapshot }

// ---------- drafts ----------
export const draftRepo = {
  async listByUser(userId: ID): Promise<Draft[]> {
    const list = await (await getDB()).getAllFromIndex('drafts', 'by-user', userId)
    return list.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
  },
  async put(d: Draft): Promise<void> {
    await (await getDB()).put('drafts', d)
  },
  async get(id: ID): Promise<Draft | undefined> {
    return (await getDB()).get('drafts', id)
  },
  async delete(id: ID): Promise<void> {
    await (await getDB()).delete('drafts', id)
  },
}

// ---------- 工具 ----------
export function today(): string {
  return dayjs().format('YYYY-MM-DD')
}

export function tomorrow(): string {
  return dayjs().add(1, 'day').format('YYYY-MM-DD')
}

export function makeBox(): Box {
  return { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }
}

export { newId }
