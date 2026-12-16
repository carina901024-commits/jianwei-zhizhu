import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { Camera, Search, Trash2, RotateCcw, CheckSquare, X, List, LayoutGrid } from 'lucide-react'
import { questionRepo } from '../db/repo'
import { useAppStore } from '../store/appStore'
import { AssetImage } from '../components/AssetImage'
import { appConfirm } from '../components/Dialogs'
import type { Question } from '../types'

// ===== 错题本首页：统计 / 筛选 / 搜索 / 列表（单个删除 / 批量删除） / 回收站 =====

type StatusFilter = 'all' | 'learning' | 'mastered' | 'trash'

export function Home() {
  const { user, subjects, vocabs, categories } = useAppStore()
  const [questions, setQuestions] = useState<Question[]>([])
  const [subjectId, setSubjectId] = useState<string>('')
  const [qtypeId, setQtypeId] = useState<string>('')
  const [reasonId, setReasonId] = useState<string>('')
  const [gradeId, setGradeId] = useState<string>('')
  const [categoryId, setCategoryId] = useState<string>('')
  const qtypes = vocabs.filter((v) => v.kind === 'qtype')
  const reasons = vocabs.filter((v) => v.kind === 'reason')
  const grades = vocabs.filter((v) => v.kind === 'grade')
  const subjCats = categories.filter((c) => c.subjectId === subjectId)
  const [sp] = useSearchParams()
  const statusParam = sp.get('status') as StatusFilter | null
  const [status, setStatus] = useState<StatusFilter>(statusParam ?? 'all')
  const [search, setSearch] = useState('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [selectMode, setSelectMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [viewMode, setViewMode] = useState<'list' | 'grid'>(
    () => (localStorage.getItem('cuotiben:viewMode:v2') === 'list' ? 'list' : 'grid'), // 正方形卡片为默认展示
  )
  const navigate = useNavigate()

  function switchView(mode: 'list' | 'grid') {
    setViewMode(mode)
    localStorage.setItem('cuotiben:viewMode:v2', mode) // 记住用户偏好
  }

  useEffect(() => { if (statusParam) setStatus(statusParam) }, [statusParam])

  const isTrash = status === 'trash'

  const load = useCallback(async () => {
    if (!user) return
    // 统一筛选条件：分类/年级/题型/错因/日期/关键词对正常列表与回收站同样生效
    const base = {
      subjectId: subjectId || undefined,
      categoryId: categoryId || undefined,
      gradeId: gradeId || undefined,
      questionTypeId: qtypeId || undefined,
      errorReasonId: reasonId || undefined,
      search: search.trim() || undefined,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
    }
    if (status === 'trash') {
      setQuestions(await questionRepo.listDeleted(user.id, base))
    } else {
      setQuestions(await questionRepo.list(user.id, { ...base, status }))
    }
  }, [user, subjectId, categoryId, gradeId, qtypeId, reasonId, dateFrom, dateTo, status, search])

  useEffect(() => { load() }, [load])

  // 切换视图时退出批量模式
  useEffect(() => { exitSelect() }, [status, subjectId, categoryId, gradeId, qtypeId, reasonId, dateFrom, dateTo, search])

  const hasFilter = !!(subjectId || categoryId || gradeId || qtypeId || reasonId || dateFrom || dateTo || search.trim())

  // 当前生效的筛选维度数量（回收站横幅展示，避免"筛选残留导致看不见刚删的题"被误判为失效）
  const activeFilterCount = [
    subjectId, categoryId, gradeId, qtypeId, reasonId, dateFrom, dateTo, search.trim(),
  ].filter(Boolean).length

  function resetFilters() {
    setSubjectId('')
    setCategoryId('')
    setGradeId('')
    setQtypeId('')
    setReasonId('')
    setDateFrom('')
    setDateTo('')
    setSearch('')
  }

  const stats = useMemo(() => {
    const learning = questions.filter((q) => q.status === 'learning' && !q.deletedAt).length
    const mastered = questions.filter((q) => q.status === 'mastered' && !q.deletedAt).length
    return { learning, mastered, total: questions.length }
  }, [questions])

  function exitSelect() {
    setSelectMode(false)
    setSelectedIds(new Set())
  }

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function deleteOne(id: string) {
    if (!(await appConfirm('删除后进入回收站，可在「错题本 → 回收站」恢复。确定删除吗？'))) return
    await questionRepo.softDelete(id)
    load()
  }

  async function batchDelete() {
    const n = selectedIds.size
    if (n === 0) return
    if (!(await appConfirm(`将 ${n} 题移入回收站（可恢复）。确定吗？`))) return
    for (const id of selectedIds) await questionRepo.softDelete(id)
    exitSelect()
    load()
  }

  function selectAll() {
    if (selectedIds.size >= questions.length) { setSelectedIds(new Set()); return }
    setSelectedIds(new Set(questions.map((q) => q.id)))
  }

  if (!user) return null

  return (
    <div className="home-page">
      <div className="user-strip" style={{ background: user.color }}>
        <span className="user-avatar">{user.name.slice(0, 1)}</span>
        <div>
          <div className="user-strip-name">{user.name} 的错题本</div>
          <div className="user-strip-sub">本地保存 · 数据不会上传</div>
        </div>
      </div>

      {!isTrash && (
        <div className="stat-row">
          <button className="stat-card" onClick={() => setStatus('learning')}>
            <b className="c-learning">{stats.learning}</b><span>待攻克</span>
          </button>
          <button className="stat-card" onClick={() => setStatus('mastered')}>
            <b className="c-mastered">{stats.mastered}</b><span>已掌握</span>
          </button>
          <button className="stat-card" onClick={() => setStatus('all')}>
            <b>{stats.total}</b><span>全部</span>
          </button>
        </div>
      )}

      <div className="chip-row">
        <button className={`chip${subjectId === '' ? ' active' : ''}`} onClick={() => { setSubjectId(''); setCategoryId('') }}>全部学科</button>
        {subjects.map((s) => (
          <button key={s.id} className={`chip${subjectId === s.id ? ' active' : ''}`} onClick={() => { setSubjectId(s.id); setCategoryId('') }}>
            {s.name}
          </button>
        ))}
      </div>

      {subjCats.length > 0 && (
        <div className="chip-row">
          <button className={`chip${categoryId === '' ? ' active' : ''}`} onClick={() => setCategoryId('')}>全部分类</button>
          {subjCats.map((c) => (
            <button key={c.id} className={`chip${categoryId === c.id ? ' active' : ''}`} onClick={() => setCategoryId(c.id)}>{c.name}</button>
          ))}
        </div>
      )}
      {grades.length > 0 && (
        <div className="chip-row">
          <button className={`chip${gradeId === '' ? ' active' : ''}`} onClick={() => setGradeId('')}>全部年级</button>
          {grades.map((v) => (
            <button key={v.id} className={`chip${gradeId === v.id ? ' active' : ''}`} onClick={() => setGradeId(v.id)}>{v.name}</button>
          ))}
        </div>
      )}

      {qtypes.length > 0 && (
        <div className="chip-row">
          <button className={`chip${qtypeId === '' ? ' active' : ''}`} onClick={() => setQtypeId('')}>全部题型</button>
          {qtypes.map((v) => (
            <button key={v.id} className={`chip${qtypeId === v.id ? ' active' : ''}`} onClick={() => setQtypeId(v.id)}>{v.name}</button>
          ))}
        </div>
      )}
      {reasons.length > 0 && (
        <div className="chip-row">
          <button className={`chip${reasonId === '' ? ' active' : ''}`} onClick={() => setReasonId('')}>全部错因</button>
          {reasons.map((v) => (
            <button key={v.id} className={`chip${reasonId === v.id ? ' active' : ''}`} onClick={() => setReasonId(v.id)}>{v.name}</button>
          ))}
        </div>
      )}

      <div className="search-bar">
        <Search size={16} />
        <input placeholder="搜索标题 / 题干 / 笔记" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>

      <div className="form-row inline">
        <label>日期</label>
        <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
        <span className="muted">至</span>
        <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
        {hasFilter && (
          <button className="btn-ghost small" onClick={resetFilters}>重置筛选</button>
        )}
      </div>

      {/* 工具行：批量管理 / 回收站 / 视图切换 */}
      <div className="list-tools">
        {!isTrash && (
          <button className={`btn-ghost small${selectMode ? ' active' : ''}`} onClick={() => (selectMode ? exitSelect() : setSelectMode(true))}>
            <CheckSquare size={14} /> {selectMode ? '退出批量管理' : '批量管理'}
          </button>
        )}
        <button className={`btn-ghost small${isTrash ? ' active' : ''}`} onClick={() => setStatus(isTrash ? 'all' : 'trash')}>
          <Trash2 size={14} /> 回收站
        </button>
        <div className="view-toggle" role="group" aria-label="列表显示方式">
          <button className={viewMode === 'list' ? 'active' : ''} onClick={() => switchView('list')} aria-label="列表视图（上下排列）"><List size={15} /></button>
          <button className={viewMode === 'grid' ? 'active' : ''} onClick={() => switchView('grid')} aria-label="卡片视图（正方形网格）"><LayoutGrid size={15} /></button>
        </div>
      </div>

      {isTrash && (
        <div className="trash-banner">
          回收站 · {questions.length} 题{hasFilter ? '（筛选后）' : ''}
          <span className="muted small">按删除时间倒序 · 可恢复或彻底删除</span>
          {hasFilter && (
            <button className="btn-ghost small" onClick={resetFilters}>清除筛选（{activeFilterCount}）</button>
          )}
        </div>
      )}

      {questions.length === 0 ? (
        isTrash ? (
          hasFilter ? (
            // 有筛选时不能提示"回收站是空的"：否则用户会误以为筛选失效或数据丢失
            <div className="empty-state small">
              <p>没有符合当前筛选条件的已删除题目</p>
              <button className="btn-ghost small" onClick={resetFilters}>清除筛选</button>
            </div>
          ) : (
            <div className="empty-state small"><p>回收站是空的</p></div>
          )
        ) : (
          <div className="empty-state">
            <div className="empty-emoji">📷</div>
            <p>还没有错题<br />拍一张作业或试卷开始收集吧</p>
            <button className="btn-primary" onClick={() => navigate('/capture')}>
              <Camera size={16} /> 开始收题
            </button>
          </div>
        )
      ) : (
        <div className={`q-list${viewMode === 'grid' ? ' grid' : ''}`}>
          {questions.map((q) => (
            <QuestionCard
              key={q.id}
              q={q}
              viewMode={viewMode}
              showTrash={isTrash}
              selectMode={selectMode && !isTrash}
              checked={selectedIds.has(q.id)}
              onToggle={() => toggleSelect(q.id)}
              onClick={() => navigate(`/questions/${q.id}`)}
              onChanged={load}
            />
          ))}
        </div>
      )}

      {/* 批量操作栏 */}
      {selectMode && !isTrash && (
        <div className="batch-bar" role="toolbar" aria-label="批量操作">
          <button className="btn-ghost small" onClick={selectAll}>{selectedIds.size >= questions.length && questions.length > 0 ? '取消全选' : '全选'}</button>
          <span className="muted small">已选 {selectedIds.size} 题</span>
          <button className="btn-danger" disabled={selectedIds.size === 0} onClick={batchDelete}>
            <Trash2 size={14} /> 删除所选
          </button>
          <button className="btn-ghost small" onClick={exitSelect} aria-label="退出批量管理"><X size={14} /></button>
        </div>
      )}
    </div>
  )
}

function QuestionCard({ q, onClick, onChanged, showTrash, selectMode, checked, onToggle, viewMode = 'list' }: {
  q: Question
  onClick: () => void
  onChanged: () => void
  showTrash?: boolean
  selectMode?: boolean
  checked?: boolean
  onToggle?: () => void
  viewMode?: 'list' | 'grid'
}) {
  const { subjects, categories, vocabs } = useAppStore()
  const subject = subjects.find((s) => s.id === q.subjectId)
  const category = categories.find((c) => c.id === q.categoryId)
  const qtype = vocabs.find((v) => v.kind === 'qtype' && v.id === q.questionTypeId)
  const reason = vocabs.find((v) => v.kind === 'reason' && v.id === q.errorReasonId)
  const grade = vocabs.find((v) => v.kind === 'grade' && v.id === q.gradeId)
  const isGrid = viewMode === 'grid'

  return (
    <div
      className={`q-card${isGrid ? ' sq' : ''}${selectMode ? ' selectable' : ''}${checked ? ' checked' : ''}`}
      onClick={selectMode ? onToggle : onClick}
    >
      {selectMode && (
        <span className={`q-check${checked ? ' on' : ''}`} aria-hidden={!checked}>{checked ? '✓' : ''}</span>
      )}
      <AssetImage assetId={q.thumbAssetId ?? q.mainAssetId} className={`q-thumb${isGrid ? ' sq' : ''}`} alt={q.title} />
      <div className="q-info">
        <div className="q-title">{q.title}</div>
        <div className="q-meta">
          {subject && <span className="tag" style={{ background: subject.color }}>{subject.name}</span>}
          {category && !isGrid && <span className="tag tag-soft">{category.name}</span>}
          {grade && !isGrid && <span className="tag tag-soft">{grade.name}</span>}
          {qtype && !isGrid && <span className="tag tag-soft">{qtype.name}</span>}
          {reason && !isGrid && <span className="tag tag-soft tag-reason">{reason.name}</span>}
          {!isGrid && <span className="q-date">{q.questionDate}</span>}
        </div>
        <div className="q-meta">
          <span className={`tag ${q.status === 'mastered' ? 'tag-mastered' : 'tag-learning'}`}>
            {q.status === 'mastered' ? '✓ 已掌握' : '待攻克'}
          </span>
          {!isGrid && <span className="q-count">答对 {q.correctCount} 次</span>}
        </div>
      </div>
      {showTrash ? (
        <div className="deleted-actions" onClick={(e) => e.stopPropagation()}>
          <button title="恢复到错题本" aria-label="恢复" onClick={async () => { await questionRepo.restore(q.id); onChanged() }}><RotateCcw size={16} /></button>
          <button title="彻底删除（不可恢复）" aria-label="彻底删除" onClick={async () => {
            if (await appConfirm('彻底删除后不可恢复（练习卷快照不受影响）。确定吗？')) {
              await questionRepo.hardDelete(q.id)
              onChanged()
            }
          }}><Trash2 size={16} /></button>
        </div>
      ) : (
        !selectMode && (
          <button
            className="q-del icon-btn danger"
            aria-label={`删除错题：${q.title}`}
            title="删除（进入回收站）"
            onClick={async (e) => {
              e.stopPropagation()
              if (await appConfirm('删除后进入回收站，可在「错题本 → 回收站」恢复。确定删除吗？')) {
                await questionRepo.softDelete(q.id)
                onChanged()
              }
            }}
          ><Trash2 size={16} /></button>
        )
      )}
    </div>
  )
}
