import { getDB, newId } from '../db/db'
import { paperRepo, today } from '../db/repo'
import type { ID, Paper, PaperFilters, PaperItem, Question } from '../types'

// ===== 组卷服务：随机不放回抽题、快照固化（R10，惰性 copy-on-delete）=====

export interface BuildOptions {
  userId: ID
  title: string
  filters: PaperFilters
  selectedIds: ID[] // 手动模式直接传入；随机模式传抽取结果
  defaultScale: number
  defaultBlankMm: number
  includeAnswer: boolean
  defaultUseOcrText?: boolean // 题目呈现方式：OCR 文字 / 图片
}

/** 从筛选结果中随机抽题（不放回、不重复），数量自动限制在题库上限内 */
export async function pickRandom(pool: Question[], count: number): Promise<Question[]> {
  const shuffled = [...pool]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
  }
  return shuffled.slice(0, Math.min(count, pool.length))
}

/** 制作练习卷：惰性快照——卷内直接引用源题资产，不复制图片；
 *  源题彻底删除时由 hardDelete 补快照（copy-on-delete），历史卷显示不变 */
export async function buildPaper(opts: BuildOptions): Promise<Paper> {
  const db = await getDB()
  const questions: Question[] = []
  for (const id of opts.selectedIds) {
    const q = await db.get('questions', id)
    if (q) questions.push(q)
  }
  questions.sort((a, b) => (a.questionDate < b.questionDate ? -1 : 1))

  const items: PaperItem[] = []
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]
    // 只查存在性（getKey 只读键，不载入图片 Blob），保持“主图缺失则跳过”的行为
    const mainExists = await db.getKey('assets', q.mainAssetId)
    if (!mainExists) continue
    let originalAssetId: ID | undefined
    if (opts.includeAnswer && q.originalAssetId) {
      const origExists = await db.getKey('assets', q.originalAssetId)
      if (origExists) originalAssetId = q.originalAssetId
    }
    items.push({
      questionId: q.id,
      assetId: q.mainAssetId,
      originalAssetId,
      title: q.title,
      order: i,
      scale: opts.defaultScale,
      blankMm: opts.defaultBlankMm,
      includeAnswer: opts.includeAnswer && !!originalAssetId,
      ocrText: q.ocrText,
      note: q.note, // 笔记随卷快照（错因、思路）
      useOcrText: opts.defaultUseOcrText ?? false,
    })
  }

  const paper: Paper = {
    id: newId(),
    userId: opts.userId,
    title: opts.title,
    createdAt: new Date().toISOString(),
    filters: opts.filters,
    layout: {
      defaultScale: opts.defaultScale,
      defaultBlankMm: opts.defaultBlankMm,
      includeAnswer: opts.includeAnswer,
      defaultUseOcrText: opts.defaultUseOcrText ?? false,
    },
    items,
  }
  await paperRepo.put(paper)
  return paper
}

export function paperDateLabel(p: Paper): string {
  return p.createdAt.slice(0, 10) === today()
    ? '今天'
    : p.createdAt.slice(0, 10)
}
