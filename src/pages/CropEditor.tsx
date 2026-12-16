import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate, useSearchParams } from 'react-router-dom'
import {
  Undo2, Redo2, Eraser, Save, Eye, RotateCw, Droplets, ScanText, Trash2, SaveAll, Maximize2, ScanLine, Type, Wand2,
} from 'lucide-react'
import dayjs from 'dayjs'
import {
  assetRepo, draftRepo, questionRepo, newId, today,
} from '../db/repo'
import {
  newEditState, pushStroke, undo as undoStroke, redo as redoStroke, makeThumbAsset, whitenImageData, loadDrawable, drawableSize, drawTextNotes, hitTestTextNote, textNoteBounds,
} from '../services/image'
import type { EditState, EraseRect, Stroke, TextNote } from '../services/image'
import { ocrRecognize, ocrStatusLabel, ocrDetectLines } from '../services/ocr'
import { linesToQuestionBoxes } from '../services/segment'
import type { SegmentLang } from '../services/segment'
import { detectInkRegions } from '../services/inkerase'
import type { ProtectedBox } from '../services/inkerase'
import { useAppStore } from '../store/appStore'
import { VocabChipRow } from '../components/VocabChips'
import { appAlert, appConfirm } from '../components/Dialogs'
import type { Box, Draft, ID, Question } from '../types'

// ===== 框选 + 图片加工 一体化页面 =====
// 模式：
//  - source：拍照/相册新图 → 框选多题 → 选中某框即在下方加工（橡皮擦/撤销重做/旋转/变白/OCR）→ 保存本题 / 保存全部
//  - reedit：已有错题重新加工（/crop?question=id），不显示框选
// 离开页面时未保存的框自动存为草稿，可从收题页继续

type Mode = 'source' | 'reedit'

interface BoxWork {
  edit: EditState
  ocrText: string
  title: string
}

type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

const HANDLES: { key: Handle; style: React.CSSProperties }[] = [
  { key: 'nw', style: { left: -6, top: -6, cursor: 'nwse-resize' } },
  { key: 'n', style: { left: '50%', top: -6, marginLeft: -6, cursor: 'ns-resize' } },
  { key: 'ne', style: { right: -6, top: -6, cursor: 'nesw-resize' } },
  { key: 'e', style: { right: -6, top: '50%', marginTop: -6, cursor: 'ew-resize' } },
  { key: 'se', style: { right: -6, bottom: -6, cursor: 'nwse-resize' } },
  { key: 's', style: { left: '50%', bottom: -6, marginLeft: -6, cursor: 'ns-resize' } },
  { key: 'sw', style: { left: -6, bottom: -6, cursor: 'nesw-resize' } },
  { key: 'w', style: { left: -6, top: '50%', marginTop: -6, cursor: 'ew-resize' } },
]

const MIN_SIZE = 0.05

function boxKey(b: Box): string {
  return `${b.x.toFixed(4)},${b.y.toFixed(4)},${b.w.toFixed(4)},${b.h.toFixed(4)}`
}

/** 详情页内嵌重新加工：不跳转 /crop 页面，保存后回调刷新详情 */
export interface EmbeddedReedit {
  questionId: ID
  onSaved: (q: Question) => void
}

export function CropEditor({ embedded }: { embedded?: EmbeddedReedit } = {}) {
  const [sp] = useSearchParams()
  const assetParam = sp.get('asset')
  const questionParam = embedded?.questionId ?? sp.get('question')
  const mode: Mode = questionParam ? 'reedit' : 'source'
  // 回调走 ref：避免父组件每次渲染传入新对象导致加载 effect 重跑
  const embeddedRef = useRef(embedded)
  embeddedRef.current = embedded
  const { user, subjects, categories } = useAppStore()
  const navigate = useNavigate()

  // ===== 图片 / 画布 =====
  const [imgUrl, setImgUrl] = useState<string | null>(null)
  const baseBlobRef = useRef<Blob | null>(null) // source=原图；reedit=原题底图资产
  const cropBlobRef = useRef<Blob | null>(null) // 当前题未加工的裁剪图（original / 对照）
  const [cropUrl, setCropUrl] = useState<string | null>(null) // 原图对照

  // 离开页面释放对照图 Blob URL，避免内存泄漏
  useEffect(() => () => { if (cropUrl) URL.revokeObjectURL(cropUrl) }, [cropUrl])
  const composedRef = useRef<HTMLCanvasElement | null>(null)
  const curStrokeRef = useRef<Stroke | null>(null)
  const displayRef = useRef<HTMLCanvasElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)

  // ===== 框选（source 模式） =====
  const [boxes, setBoxes] = useState<Box[]>([])
  const [works, setWorks] = useState<BoxWork[]>([])
  const [draftIds, setDraftIds] = useState<(ID | null)[]>([])
  const [selected, setSelected] = useState(-1)
  const dragRef = useRef<{ mode: 'move' | Handle | 'create'; boxIdx: number; startX: number; startY: number; orig: Box } | null>(null)
  const boxesRef = useRef(boxes); boxesRef.current = boxes
  const worksRef = useRef(works); worksRef.current = works
  const draftIdsRef = useRef(draftIds); draftIdsRef.current = draftIds
  const selectedRef = useRef(selected); selectedRef.current = selected

  // ===== 设置 =====
  const [subjectId, setSubjectId] = useState('')
  const [categoryId, setCategoryId] = useState('')
  const [gradeId, setGradeId] = useState<ID | undefined>(undefined)
  const [questionTypeId, setQuestionTypeId] = useState<ID | undefined>(undefined)
  const [errorReasonId, setErrorReasonId] = useState<ID | undefined>(undefined)
  const [questionDate, setQuestionDate] = useState(today())
  const [note, setNote] = useState('')
  const setRef = useRef({ subjectId, categoryId, gradeId, questionTypeId, errorReasonId, questionDate, note })
  setRef.current = { subjectId, categoryId, gradeId, questionTypeId, errorReasonId, questionDate, note }

  // ===== 状态 =====
  const [ready, setReady] = useState(false)
  const [saving, setSaving] = useState(false)
  const [showOriginal, setShowOriginal] = useState(false)
  const [brushSize, setBrushSize] = useState(0.05)
  const [ocrBusy, setOcrBusy] = useState(false)
  const [ocrProgress, setOcrProgress] = useState('')
  // 一键去手写：检测中状态 / 强度档位 / 待确认的预览区域
  const [eraseBusy, setEraseBusy] = useState(false)
  const [eraseStrength, setEraseStrength] = useState<0 | 1 | 2>(1)
  const [erasePreview, setErasePreview] = useState<EraseRect[] | null>(null)
  const [eraseHint, setEraseHint] = useState('')
  const erasePreviewRef = useRef<EraseRect[] | null>(null)
  erasePreviewRef.current = erasePreview
  // 文字备注
  const [textMode, setTextMode] = useState(false)
  const [pendingText, setPendingText] = useState<{ x: number; y: number } | null>(null)
  const [formText, setFormText] = useState('')
  const [formColor, setFormColor] = useState('#111111')
  const [formSize, setFormSize] = useState(0.06)
  const [editingTextIdx, setEditingTextIdx] = useState<number | null>(null)
  // 键盘弹起高度（visualViewport 校正），用于把编辑框抬到键盘上方
  const [kbInset, setKbInset] = useState(0)
  // 内嵌重新加工：题目信息表单默认收起；题图加载失败时就地提示（不跳转）
  const [formOpen, setFormOpen] = useState(false)
  const [loadError, setLoadError] = useState(false)

  // 文字模式开启期间监听视口变化：iOS 键盘不改变布局视口，需按 visualViewport 抬高编辑框
  useEffect(() => {
    if (!textMode) { setKbInset(0); return }
    const vv = window.visualViewport
    if (!vv) return
    const update = () => setKbInset(Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)))
    update()
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    return () => { vv.removeEventListener('resize', update); vv.removeEventListener('scroll', update) }
  }, [textMode])

  const isReedit = mode === 'reedit'
  const editingQuestionRef = useRef<Question | null>(null)

  // ===== 加载 =====
  useEffect(() => {
    let alive = true
    async function load() {
      try {
        if (!user) return
        if (isReedit) {
          const q = questionParam ? await questionRepo.get(questionParam) : undefined
          if (!q) { if (embeddedRef.current) setLoadError(true); else navigate('/', { replace: true }); return }
          editingQuestionRef.current = q
          const baseAsset = await assetRepo.get(q.originalAssetId ?? q.mainAssetId)
          if (!baseAsset) { if (embeddedRef.current) setLoadError(true); else navigate('/', { replace: true }); return }
          baseBlobRef.current = baseAsset.blob
          cropBlobRef.current = baseAsset.blob
          const u = URL.createObjectURL(baseAsset.blob)
          setCropUrl(u); setImgUrl(u)
          setBoxes([{ x: 0, y: 0, w: 1, h: 1 }])
          setWorks([{ edit: newEditState(), ocrText: q.ocrText ?? '', title: q.title }])
          setDraftIds([null])
          setSelected(0)
          setSubjectId(q.subjectId)
          setCategoryId(q.categoryId ?? '')
          setGradeId(q.gradeId)
          setQuestionTypeId(q.questionTypeId)
          setErrorReasonId(q.errorReasonId)
          setQuestionDate(q.questionDate)
          setNote(q.note ?? '')
        } else if (assetParam) {
          const source = await assetRepo.get(assetParam)
          if (!source) { navigate('/capture', { replace: true }); return }
          baseBlobRef.current = source.blob
          const u = URL.createObjectURL(source.blob)
          setImgUrl(u)
          // 恢复该原图的未完成草稿
          const drafts = (await draftRepo.listByUser(user.id)).filter((d) => d.sourceAssetId === assetParam)
          if (drafts.length > 0) {
            setBoxes(drafts.map((d) => d.box))
            setWorks(drafts.map((d) => ({ edit: newEditState(), ocrText: '', title: d.title })))
            setDraftIds(drafts.map((d) => d.id))
            setSubjectId(drafts[0].subjectId)
            setCategoryId(drafts[0].categoryId ?? '')
            setGradeId(drafts[0].gradeId)
            setQuestionTypeId(drafts[0].questionTypeId)
            setErrorReasonId(drafts[0].errorReasonId)
            setQuestionDate(drafts[0].questionDate)
            setSelected(0)
          } else {
            // 默认整个图片内容区域为题目内容区域
            setBoxes([{ x: 0, y: 0, w: 1, h: 1 }])
            setWorks([{ edit: newEditState(), ocrText: '', title: '' }])
            setDraftIds([null])
            setSelected(0)
            // OCR 自动框选：识别题目结构后替换为逐题框（失败/无结构时保留整图框）
            void autoSegment()
          }
        } else {
          navigate('/capture', { replace: true })
          return
        }
        if (alive) setReady(true)
      } catch (e) {
        console.error(e)
        appAlert('图片加载失败')
        if (embeddedRef.current) setLoadError(true)
        else navigate(isReedit ? '/' : '/capture', { replace: true })
      }
    }
    load()
    return () => { alive = false }
  }, [isReedit, assetParam, questionParam, user, navigate])

  // 离开页面：未保存的框自动存草稿（仅 source 模式）
  useEffect(() => {
    if (isReedit) return
    return () => {
      const bs = boxesRef.current
      if (bs.length === 0 || !assetParam || !user) return
      const s = setRef.current
      ;(async () => {
        try {
          for (const id of draftIdsRef.current) { if (id) void draftRepo.delete(id) }
          const date = dayjs(s.questionDate).format('MMDD')
          for (let i = 0; i < bs.length; i++) {
            const sid = s.subjectId || subjects[0]?.id || 'sub-math'
            const d: Draft = {
              id: newId(),
              userId: user.id,
              sourceAssetId: assetParam,
              box: bs[i],
              subjectId: sid,
              categoryId: s.categoryId || undefined,
              gradeId: s.gradeId,
              questionTypeId: s.questionTypeId,
              errorReasonId: s.errorReasonId,
              questionDate: s.questionDate,
              status: 'pending',
              title: worksRef.current[i]?.title?.trim() || `${subjects.find((x) => x.id === sid)?.name ?? ''}错题 ${dayjs().format('MMDD-HHmm')}`,
              createdAt: new Date().toISOString(),
            }
            await draftRepo.put(d)
          }
        } catch (e) { console.error('草稿保存失败', e) }
      })()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isReedit, assetParam, user])

  // 默认学科
  useEffect(() => { if (!subjectId && subjects.length > 0) setSubjectId(subjects[0].id) }, [subjects, subjectId])

  const subjCats = useMemo(() => categories.filter((c) => c.subjectId === subjectId), [categories, subjectId])
  const subject = useMemo(() => subjects.find((s) => s.id === subjectId), [subjects, subjectId])
  const selBox = selected >= 0 && selected < boxes.length ? boxes[selected] : null
  const selBoxGeom = selBox ? boxKey(selBox) : ''
  const selWork: BoxWork | null = selBox ? (works[selected] ?? { edit: newEditState(), ocrText: '', title: '' }) : null
  const selEdit: EditState = selWork?.edit ?? newEditState()

  // 框几何变化 → 该框加工状态重置（擦除笔迹坐标随裁剪区域失效）
  const prevGeomRef = useRef<string>('')
  useEffect(() => {
    if (isReedit) { prevGeomRef.current = selBoxGeom; return }
    if (prevGeomRef.current && prevGeomRef.current !== selBoxGeom && selected >= 0 && selected < works.length) {
      const w = works[selected]
      setWorks((prev) => {
        const next = [...prev]
        next[selected] = { ...w, edit: newEditState(), ocrText: '' }
        return next
      })
    }
    prevGeomRef.current = selBoxGeom
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selBoxGeom, selected, isReedit])

  // ===== 为当前选中框重建：底图裁剪 → 合成画布（旋转/变白，不含笔迹） =====
  const rebuildForSelection = useCallback(async (idx?: number) => {
    const i = idx ?? selectedRef.current
    const b = i >= 0 && i < boxesRef.current.length ? boxesRef.current[i] : null
    const w = worksRef.current[i]
    if (!b || !w || !baseBlobRef.current) return
    let drawable
    if (isReedit) {
      drawable = await loadDrawable(baseBlobRef.current)
    } else {
      const blob = await cropBlobFromSource(baseBlobRef.current, b)
      cropBlobRef.current = blob
      setCropUrl((prev) => { if (prev) URL.revokeObjectURL(prev); return URL.createObjectURL(blob) })
      drawable = await loadDrawable(blob)
    }
    const { width: dw, height: dh } = drawableSize(drawable)
    const swapped = w.edit.rotate === 90 || w.edit.rotate === 270
    const canvas = document.createElement('canvas')
    canvas.width = swapped ? dh : dw
    canvas.height = swapped ? dw : dh
    const ctx = canvas.getContext('2d')!
    ctx.save()
    ctx.translate(canvas.width / 2, canvas.height / 2)
    ctx.rotate((w.edit.rotate * Math.PI) / 180)
    ctx.drawImage(drawable, -dw / 2, -dh / 2)
    ctx.restore()
    if (drawable instanceof ImageBitmap) drawable.close()
    if (w.edit.whiten) {
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height)
      whitenImageData(data)
      ctx.putImageData(data, 0, 0)
    }
    composedRef.current = canvas
    redraw(i)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isReedit])

  const redraw = useCallback((idx?: number) => {
    const i = idx ?? selectedRef.current
    const composed = composedRef.current
    const display = displayRef.current
    if (!composed || !display || i < 0) return
    if (display.width !== composed.width || display.height !== composed.height) {
      display.width = composed.width
      display.height = composed.height
    }
    const ctx = display.getContext('2d')!
    // 擦除底色为白色：白色笔刷覆盖笔迹
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, display.width, display.height)
    ctx.drawImage(composed, 0, 0)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    const work = worksRef.current[i]
    if (work) {
      // 一键去手写区域：白色填充（与手动擦除同一语义）
      if (work.edit.autoErase.length > 0) {
        ctx.fillStyle = '#ffffff'
        for (const r of work.edit.autoErase) {
          ctx.fillRect(r.x * display.width, r.y * display.height, r.w * display.width, r.h * display.height)
        }
      }
      const all = work.edit.strokes.slice(0, work.edit.strokeIndex)
      if (curStrokeRef.current) all.push(curStrokeRef.current)
      for (const stroke of all) drawStrokePath(ctx, stroke, display.width)
      if (work.edit.texts.length > 0) drawTextNotes(ctx, work.edit.texts, display.width, display.height)
    }
    // 去手写预览：红色半透明罩显示待擦除区域（确认后写入 autoErase）
    const preview = erasePreviewRef.current
    if (preview && preview.length > 0) {
      ctx.fillStyle = 'rgba(225, 29, 72, 0.35)'
      for (const r of preview) {
        ctx.fillRect(r.x * display.width, r.y * display.height, r.w * display.width, r.h * display.height)
      }
    }
  }, [])

  // 旋转会让 autoErase 的归一化坐标失效：仅在使用者主动旋转同一框时清除（切换框不误清）
  const rotateSnapRef = useRef<{ sel: number; rotate: number }>({ sel: -1, rotate: 0 })
  useEffect(() => {
    const snap = rotateSnapRef.current
    if (snap.sel === selected && snap.rotate !== selEdit.rotate && selEdit.autoErase.length > 0) {
      updateSelWork({ edit: { ...selEdit, autoErase: [] } })
    }
    rotateSnapRef.current = { sel: selected, rotate: selEdit.rotate }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, selEdit.rotate])

  // 切换选中框 / 旋转 / 变白会重建底图，预览坐标随之失效：清空待确认预览，避免串框误擦
  useEffect(() => {
    setErasePreview(null)
    setEraseHint('')
  }, [selected, selEdit.rotate, selEdit.whiten])

  useEffect(() => {
    if (ready && selBox) rebuildForSelection()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, selected, selBoxGeom, selEdit.rotate, selEdit.whiten])
  useEffect(() => { redraw() }, [redraw, selEdit.strokes, selEdit.strokeIndex, selEdit.texts, selEdit.autoErase, erasePreview])

  // ===== 擦除交互（作用于当前选中框） =====
  function toCanvasCoords(e: React.PointerEvent): { x: number; y: number } {
    const canvas = displayRef.current!
    const rect = canvas.getBoundingClientRect()
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    }
  }

  function onCanvasPointerDown(e: React.PointerEvent) {
    if (showOriginal || !selBox) return
    const p = toCanvasCoords(e)
    // 文字模式：点击已有备注 → 再次编辑；点击空白处 → 新增备注（擦除暂停）
    if (textMode) {
      const canvas = displayRef.current
      const hit = canvas ? hitTestTextNote(selEdit.texts, p, canvas.width, canvas.height) : -1
      if (hit >= 0) {
        const t = selEdit.texts[hit]
        setEditingTextIdx(hit)
        setPendingText({ x: t.x, y: t.y })
        setFormText(t.text)
        setFormColor(t.color)
        setFormSize(t.size)
      } else {
        setPendingText({ x: p.x, y: p.y })
        setFormText('')
        setEditingTextIdx(null)
      }
      return
    }
    curStrokeRef.current = { size: brushSize, points: [p] }
    ;(e.target as HTMLElement).setPointerCapture?.(e.pointerId)
  }

  function onCanvasPointerMove(e: React.PointerEvent) {
    const cur = curStrokeRef.current
    if (!cur) return
    const p = toCanvasCoords(e)
    const last = cur.points[cur.points.length - 1]
    if (Math.hypot(p.x - last.x, p.y - last.y) < 0.002) return
    cur.points.push(p)
    const canvas = displayRef.current!
    const ctx = canvas.getContext('2d')!
    // 白色笔刷：擦除底色为白色
    ctx.strokeStyle = '#ffffff'
    ctx.lineWidth = Math.max(2, cur.size * canvas.width)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.beginPath()
    ctx.moveTo(last.x * canvas.width, last.y * canvas.height)
    ctx.lineTo(p.x * canvas.width, p.y * canvas.height)
    ctx.stroke()
  }

  function onCanvasPointerUp() {
    const cur = curStrokeRef.current
    curStrokeRef.current = null
    const i = selectedRef.current
    if (!cur || i < 0 || i >= worksRef.current.length) return
    setWorks((prev) => {
      const next = [...prev]
      if (!next[i]) return prev
      next[i] = { ...next[i], edit: pushStroke(next[i].edit, cur) }
      return next
    })
  }

  function updateSelWork(patch: Partial<BoxWork>) {
    const i = selectedRef.current
    if (i < 0) return
    setWorks((prev) => {
      const next = [...prev]
      if (!next[i]) return prev
      next[i] = { ...next[i], ...patch }
      return next
    })
  }

  /** 保存文字备注（新增或编辑替换）；未点击选取位置时默认放在图片中央 */
  function saveTextNote() {
    const i = selectedRef.current
    if (!formText.trim() || i < 0 || i >= worksRef.current.length) return
    let pos = pendingText
    if (!pos) {
      const canvas = displayRef.current
      const b = canvas
        ? textNoteBounds({ x: 0, y: 0, text: formText.trim(), color: formColor, size: formSize }, canvas.width, canvas.height)
        : { w: 0.4, h: 0.12 }
      pos = { x: Math.max(0.02, (1 - b.w) / 2), y: Math.max(0.02, (1 - b.h) / 2) }
    }
    const note: TextNote = { x: pos.x, y: pos.y, text: formText.trim(), color: formColor, size: formSize }
    setWorks((prev) => {
      const next = [...prev]
      if (!next[i]) return prev
      const texts = [...next[i].edit.texts]
      if (editingTextIdx != null && editingTextIdx < texts.length) texts[editingTextIdx] = note
      else texts.push(note)
      next[i] = { ...next[i], edit: { ...next[i].edit, texts } }
      return next
    })
    setPendingText(null)
    setFormText('')
    setEditingTextIdx(null)
  }

  function deleteTextNote(idx: number) {
    const i = selectedRef.current
    const work = worksRef.current[i]
    if (!work) return
    updateSelWork({ edit: { ...work.edit, texts: work.edit.texts.filter((_, k) => k !== idx) } })
  }

  // ===== 框选指针交互（source 模式，作用于大图） =====
  function toNorm(e: React.PointerEvent): { x: number; y: number } {
    const rect = imgRef.current!.getBoundingClientRect()
    return {
      x: clamp((e.clientX - rect.left) / rect.width),
      y: clamp((e.clientY - rect.top) / rect.height),
    }
  }

  function onStagePointerDown(e: React.PointerEvent) {
    const el = e.target as HTMLElement
    const p = toNorm(e)
    if (el.dataset.handle && selected >= 0) {
      dragRef.current = { mode: el.dataset.handle as Handle, boxIdx: selected, startX: p.x, startY: p.y, orig: { ...boxes[selected] } }
    } else if (el.dataset.boxIdx) {
      const idx = Number(el.dataset.boxIdx)
      setSelected(idx)
      dragRef.current = { mode: 'move', boxIdx: idx, startX: p.x, startY: p.y, orig: { ...boxes[idx] } }
    } else {
      // 默认整图为题目区域：在未加工的默认全图框上直接拖新框 = 更新题目内容区域（替换而非新增）
      const isUntouchedFullBox = boxes.length === 1
        && boxes[0].x === 0 && boxes[0].y === 0 && boxes[0].w === 1 && boxes[0].h === 1
        && works[0] && works[0].edit.strokeIndex === 0 && works[0].edit.rotate === 0
        && !works[0].edit.whiten && works[0].edit.autoErase.length === 0 && !works[0].ocrText
      if (isUntouchedFullBox) {
        setWorks((prev) => {
          const next = [...prev]
          next[0] = { edit: newEditState(), ocrText: '', title: '' }
          return next
        })
        setSelected(0)
        dragRef.current = { mode: 'create', boxIdx: 0, startX: p.x, startY: p.y, orig: { x: p.x, y: p.y, w: 0, h: 0 } }
      } else {
        const idx = boxes.length
        setBoxes((prev) => [...prev, { x: p.x, y: p.y, w: 0, h: 0 }])
        setWorks((prev) => [...prev, { edit: newEditState(), ocrText: '', title: '' }])
        setDraftIds((prev) => [...prev, null])
        setSelected(idx)
        dragRef.current = { mode: 'create', boxIdx: idx, startX: p.x, startY: p.y, orig: { x: p.x, y: p.y, w: 0, h: 0 } }
      }
    }
    ;(e.target as HTMLElement).setPointerCapture?.(e.pointerId)
  }

  function onStagePointerMove(e: React.PointerEvent) {
    const d = dragRef.current
    if (!d) return
    const p = toNorm(e)
    const dx = p.x - d.startX
    const dy = p.y - d.startY
    setBoxes((prev) => {
      const next = [...prev]
      const b = { ...d.orig }
      if (d.mode === 'move') {
        b.x = clamp(d.orig.x + dx)
        b.y = clamp(d.orig.y + dy)
        b.x = Math.min(b.x, 1 - d.orig.w)
        b.y = Math.min(b.y, 1 - d.orig.h)
      } else if (d.mode === 'create') {
        b.x = Math.min(d.startX, p.x)
        b.y = Math.min(d.startY, p.y)
        b.w = Math.abs(dx)
        b.h = Math.abs(dy)
      } else {
        applyHandle(b, d.mode, dx, dy)
      }
      next[d.boxIdx] = b
      return next
    })
  }

  function onStagePointerUp() {
    const d = dragRef.current
    dragRef.current = null
    if (!d) return
    setBoxes((prev) => {
      const b = prev[d.boxIdx]
      if (d.mode === 'create' && (b.w < MIN_SIZE || b.h < MIN_SIZE)) {
        removeBoxAt(d.boxIdx)
        return prev
      }
      const next = [...prev]
      const b2 = { ...b }
      if (d.mode !== 'move') {
        if (b2.w < MIN_SIZE) b2.w = MIN_SIZE
        if (b2.h < MIN_SIZE) b2.h = MIN_SIZE
        next[d.boxIdx] = b2
      }
      return next
    })
  }

  function removeBoxAt(idx: number) {
    // 同步更新 ref，避免异步渲染间隙里"剩余 0 题"判断失效 / 草稿兜底误存
    boxesRef.current = boxesRef.current.filter((_, i) => i !== idx)
    worksRef.current = worksRef.current.filter((_, i) => i !== idx)
    draftIdsRef.current = draftIdsRef.current.filter((_, i) => i !== idx)
    setBoxes(boxesRef.current)
    setWorks(worksRef.current)
    setDraftIds(draftIdsRef.current)
    setSelected((s) => (s === idx ? -1 : s > idx ? s - 1 : s))
    if (selectedRef.current === idx) prevGeomRef.current = ''
  }

  /** 自动标题：学科 + 保存时刻（分钟级），不同时间保存天然可区分 */
  function autoTitle(): string {
    return `${subject?.name ?? ''}错题 ${dayjs().format('MMDD-HHmm')}`
  }

  /** 标题兜底：用户未填时自动生成「学科错题 MMDD-HHmm」 */
  function effectiveTitle(i: number): string {
    const t = worksRef.current[i]?.title?.trim()
    if (t) return t
    return `${autoTitle()}-${i + 1}`
  }

  function applyHandle(b: Box, h: Handle, dx: number, dy: number) {
    let { x, y, w, h: bh } = b
    if (h.includes('w')) { x = clamp(b.x + dx); w = b.w + (b.x - x) }
    if (h.includes('e')) { w = clamp(b.x + b.w + dx) - b.x }
    if (h.includes('n')) { y = clamp(b.y + dy); bh = b.h + (b.y - y) }
    if (h.includes('s')) { bh = clamp(b.y + b.h + dy) - b.y }
    if (w < 0) { x += w; w = -w }
    if (bh < 0) { y += bh; bh = -bh }
    b.x = x; b.y = y; b.w = Math.max(MIN_SIZE, w); b.h = Math.max(MIN_SIZE, bh)
  }

  // ===== OCR =====
  /** 自动框选语言：英语学科走英语聚类规则（行距更紧凑 + 题组正则） */
  function segmentLang(): SegmentLang {
    const n = subject?.name ?? ''
    return /英语|english/i.test(n) ? 'en' : 'zh'
  }

  /** OCR 自动框选：整图行级识别 → 聚类成题目框（替换当前全部框） */
  async function autoSegment() {
    if (ocrBusy || !baseBlobRef.current) return
    setOcrBusy(true)
    setOcrProgress('识别题目中…')
    try {
      const drawable = await loadDrawable(baseBlobRef.current)
      const { width, height } = drawableSize(drawable)
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      canvas.getContext('2d')!.drawImage(drawable, 0, 0)
      if (drawable instanceof ImageBitmap) drawable.close()
      const lines = await ocrDetectLines(canvas, (status, progress) =>
        setOcrProgress(ocrStatusLabel(status, progress)))
      const { boxes: seg, titles } = linesToQuestionBoxes(lines, width, height, segmentLang())
      if (seg.length === 0) {
        appAlert('未识别出题目结构，已保留手动框选；可在光线充足、页面平整时重试')
        return
      }
      setBoxes(seg)
      setWorks(seg.map((_, i) => ({ edit: newEditState(), ocrText: '', title: titles[i] ?? '' })))
      setDraftIds(seg.map(() => null))
      setSelected(0)
      prevGeomRef.current = ''
    } catch (e) {
      console.error(e)
      appAlert('自动框选失败（首次使用需联网下载 OCR 模型），可继续手动拖拽画框')
    } finally {
      setOcrBusy(false)
      setOcrProgress('')
    }
  }

  /** 立即把当前未保存的框存为草稿（自动框选替换前调用，避免丢失手工框选） */
  async function saveDraftsNow() {
    if (!assetParam || !user) return
    const bs = boxesRef.current
    if (bs.length === 0) return
    const s = setRef.current
    try {
      for (const id of draftIdsRef.current) { if (id) void draftRepo.delete(id) }
      for (let i = 0; i < bs.length; i++) {
        const sid = s.subjectId || subjects[0]?.id || 'sub-math'
        const d: Draft = {
          id: newId(),
          userId: user.id,
          sourceAssetId: assetParam,
          box: bs[i],
          subjectId: sid,
          categoryId: s.categoryId || undefined,
          gradeId: s.gradeId,
          questionTypeId: s.questionTypeId,
          errorReasonId: s.errorReasonId,
          questionDate: s.questionDate,
          status: 'pending',
          title: worksRef.current[i]?.title?.trim() || `${subjects.find((x) => x.id === sid)?.name ?? ''}错题 ${dayjs().format('MMDD-HHmm')}`,
          createdAt: new Date().toISOString(),
        }
        await draftRepo.put(d)
      }
    } catch (e) { console.error('草稿保存失败', e) }
  }

  async function runOCR() {
    if (ocrBusy || !composedRef.current || !selBox) return
    setOcrBusy(true)
    setOcrProgress('准备中…')
    try {
      const text = await ocrRecognize(composedRef.current, (status, progress) =>
        setOcrProgress(ocrStatusLabel(status, progress)))
      if (!text) {
        appAlert('未识别到文字，请确认图片清晰度。几何图形无法识别，请以原图为准。')
      } else {
        updateSelWork({ ocrText: text })
        const curTitle = worksRef.current[selectedRef.current]?.title ?? ''
        if (!curTitle.trim() || /错题 \d{4}-\d+$/.test(curTitle)) {
          const firstLine = text.split('\n')[0].replace(/\s+/g, ' ').slice(0, 12)
          if (firstLine) updateSelWork({ title: firstLine })
        }
      }
    } catch (e) {
      console.error(e)
      appAlert('OCR 识别失败：首次使用需联网下载中英文模型，请检查网络后重试')
    } finally {
      setOcrBusy(false)
      setOcrProgress('')
    }
  }

  // ===== 一键去手写 =====
  /** 检测当前选中框的手写/彩色笔迹：OCR 高置信度行作为印刷保护区 + 颜色分割 + 深色连通域 */
  async function runAutoErase() {
    if (eraseBusy || erasePreview || !composedRef.current || !selBox) return
    setEraseBusy(true)
    setEraseHint('')
    try {
      const composed = composedRef.current
      const cw = composed.width
      const ch = composed.height
      // OCR 行框是像素坐标，检测函数要归一化坐标——必须换算，否则保护区整体失效
      let protect: ProtectedBox[] = []
      try {
        const lines = await ocrDetectLines(composed)
        protect = lines
          .filter((l) => l.conf >= 60)
          .map((l) => ({
            x0: l.bbox.x0 / cw,
            y0: l.bbox.y0 / ch,
            x1: l.bbox.x1 / cw,
            y1: l.bbox.y1 / ch,
          }))
      } catch {
        // OCR 不可用（模型未缓存且离线等）
      }
      const darkEnabled = protect.length > 0
      const { rects } = detectInkRegions(composed, eraseStrength, protect, { darkEnabled })
      if (!darkEnabled) {
        // 无印刷保护区时不敢碰深色像素（会把题干当手写擦掉），只保留彩色通道
        setEraseHint('OCR 未识别到印刷文字，本次仅擦除彩色笔迹')
      }
      if (rects.length === 0) {
        appAlert('未检测到明显手写或彩色笔迹；可调高强度重试，或用橡皮擦手动处理')
        return
      }
      setErasePreview(rects)
    } catch (e) {
      console.error(e)
      appAlert('去手写检测失败，请重试或使用手动橡皮擦')
    } finally {
      setEraseBusy(false)
    }
  }

  /** 确认预览：追加进当前框的 autoErase（可多次叠加；撤销栈不受影响） */
  function confirmAutoErase() {
    if (!erasePreview || erasePreview.length === 0) { setErasePreview(null); return }
    const i = selectedRef.current
    const work = worksRef.current[i]
    if (!work) return
    updateSelWork({ edit: { ...work.edit, autoErase: [...work.edit.autoErase, ...erasePreview] } })
    setErasePreview(null)
  }

  /** 清除当前框的全部自动擦除（误擦时整体还原，不影响手动笔迹） */
  function clearAutoErase() {
    const i = selectedRef.current
    const work = worksRef.current[i]
    if (!work || work.edit.autoErase.length === 0) return
    setErasePreview(null)
    setEraseHint('')
    updateSelWork({ edit: { ...work.edit, autoErase: [] } })
  }

  // ===== 烘焙当前选中框 → processed / thumb / original 资产 =====
  async function bakeCurrentAssets(): Promise<{ processedAssetId: ID; thumbAssetId: ID; answerErased: boolean }> {
    const i = selectedRef.current
    const work = worksRef.current[i]
    const composed = composedRef.current!
    const display = displayRef.current!
    const final = document.createElement('canvas')
    final.width = display.width
    final.height = display.height
    const fctx = final.getContext('2d')!
    fctx.fillStyle = '#ffffff'
    fctx.fillRect(0, 0, final.width, final.height)
    fctx.drawImage(composed, 0, 0)
    fctx.lineCap = 'round'
    fctx.lineJoin = 'round'
    // 一键去手写区域：白色填充
    if (work.edit.autoErase.length > 0) {
      for (const r of work.edit.autoErase) {
        fctx.fillRect(r.x * final.width, r.y * final.height, r.w * final.width, r.h * final.height)
      }
    }
    for (const stroke of work.edit.strokes.slice(0, work.edit.strokeIndex)) drawStrokePath(fctx, stroke, final.width)
    if (work.edit.texts.length > 0) drawTextNotes(fctx, work.edit.texts, final.width, final.height)
    const processedBlob = await canvasToBlob(final)
    const now = new Date().toISOString()
    const processedAsset = {
      id: newId(), blob: processedBlob, width: final.width, height: final.height,
      mime: 'image/jpeg', kind: 'processed' as const, createdAt: now,
    }
    await assetRepo.put(processedAsset)
    const thumb = await makeThumbAsset(processedAsset)
    await assetRepo.put(thumb)
    return { processedAssetId: processedAsset.id, thumbAssetId: thumb.id, answerErased: work.edit.strokeIndex > 0 || work.edit.autoErase.length > 0 }
  }

  // ===== 保存当前选中的题（source 模式） =====
  async function saveCurrent() {
    if (!user || saving || isReedit || !selBox || !selWork) return
    if (!subjectId) { appAlert('学科必选'); return }
    setSaving(true)
    try {
      const { processedAssetId, thumbAssetId, answerErased } = await bakeCurrentAssets()
      const now = new Date().toISOString()
      // 原始未擦除图落库（原图对照 / 导出原始答案）
      let originalAssetId: ID | undefined
      if (cropBlobRef.current) {
        const drawable = await loadDrawable(cropBlobRef.current)
        const { width, height } = drawableSize(drawable)
        if (drawable instanceof ImageBitmap) drawable.close()
        const origAsset = {
          id: newId(), blob: cropBlobRef.current, width, height,
          mime: 'image/jpeg', kind: 'original' as const, createdAt: now,
        }
        await assetRepo.put(origAsset)
        originalAssetId = origAsset.id
      }
      const s = setRef.current
      const q: Question = {
        id: newId(),
        userId: user.id,
        subjectId,
        categoryId: s.categoryId || undefined,
        gradeId: s.gradeId,
        questionTypeId: s.questionTypeId,
        errorReasonId: s.errorReasonId,
        title: effectiveTitle(selected),
        questionDate: s.questionDate,
        status: 'learning',
        correctCount: 0,
        reviewCount: 0,
        nextReviewAt: today(), // R2：新题入库即进入待复习
        mainAssetId: processedAssetId,
        thumbAssetId,
        originalAssetId,
        auxAssetIds: [],
        answerErased,
        ocrText: selWork.ocrText.trim() || undefined,
        note: s.note.trim() || undefined,
        createdAt: now,
        updatedAt: now,
      }
      await questionRepo.put(q)
      const draftId = draftIds[selected]
      if (draftId) await draftRepo.delete(draftId)
      prevGeomRef.current = ''
      removeBoxAt(selected)
      // 保存成功后自动返回错题本列表；未保存的框由离开页面的草稿兜底保留
      navigate('/')
    } catch (e) {
      console.error(e)
      appAlert('保存失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  // ===== 保存全部框（source 模式） =====
  async function saveAll() {
    if (!user || saving || isReedit) return
    if (boxes.length === 0) { appAlert('请先在图上拖拽框选题目'); return }
    if (!subjectId) { appAlert('学科必选'); return }
    setSaving(true)
    try {
      const s = setRef.current
      const now0 = new Date().toISOString()
      const usedTitles = new Set<string>()
      for (let i = 0; i < boxes.length; i++) {
        setSelected(i)
        await rebuildForSelection(i)
        const { processedAssetId, thumbAssetId, answerErased } = await bakeCurrentAssetsAt(i)
        const work = worksRef.current[i]
        let title = effectiveTitle(i)
        while (usedTitles.has(title)) title = `${title}.${usedTitles.size}` // 同分钟批量保存时去重
        usedTitles.add(title)
        let originalAssetId: ID | undefined
        if (cropBlobRef.current) {
          const drawable = await loadDrawable(cropBlobRef.current)
          const { width, height } = drawableSize(drawable)
          if (drawable instanceof ImageBitmap) drawable.close()
          const origAsset = {
            id: newId(), blob: cropBlobRef.current, width, height,
            mime: 'image/jpeg', kind: 'original' as const, createdAt: now0,
          }
          await assetRepo.put(origAsset)
          originalAssetId = origAsset.id
        }
        const q: Question = {
          id: newId(),
          userId: user.id,
          subjectId,
          categoryId: s.categoryId || undefined,
          gradeId: s.gradeId,
          questionTypeId: s.questionTypeId,
          errorReasonId: s.errorReasonId,
          title,
          questionDate: s.questionDate,
          status: 'learning',
          correctCount: 0,
          reviewCount: 0,
          nextReviewAt: today(),
          mainAssetId: processedAssetId,
          thumbAssetId,
          originalAssetId,
          auxAssetIds: [],
          answerErased,
          ocrText: work.ocrText.trim() || undefined,
          note: s.note.trim() || undefined,
          createdAt: now0,
          updatedAt: now0,
        }
        await questionRepo.put(q)
        const draftId = draftIds[i]
        if (draftId) await draftRepo.delete(draftId)
      }
      navigate('/')
    } catch (e) {
      console.error(e)
      appAlert('批量保存失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  /** 按指定框烘焙资产（saveAll 用） */
  async function bakeCurrentAssetsAt(i: number): Promise<{ processedAssetId: ID; thumbAssetId: ID; answerErased: boolean }> {
    const work = worksRef.current[i]
    const composed = composedRef.current!
    const display = displayRef.current!
    const final = document.createElement('canvas')
    final.width = display.width
    final.height = display.height
    const fctx = final.getContext('2d')!
    fctx.fillStyle = '#ffffff'
    fctx.fillRect(0, 0, final.width, final.height)
    fctx.drawImage(composed, 0, 0)
    fctx.lineCap = 'round'
    fctx.lineJoin = 'round'
    // 一键去手写区域：白色填充
    if (work.edit.autoErase.length > 0) {
      for (const r of work.edit.autoErase) {
        fctx.fillRect(r.x * final.width, r.y * final.height, r.w * final.width, r.h * final.height)
      }
    }
    for (const stroke of work.edit.strokes.slice(0, work.edit.strokeIndex)) drawStrokePath(fctx, stroke, final.width)
    if (work.edit.texts.length > 0) drawTextNotes(fctx, work.edit.texts, final.width, final.height)
    const processedBlob = await canvasToBlob(final)
    const now = new Date().toISOString()
    const processedAsset = {
      id: newId(), blob: processedBlob, width: final.width, height: final.height,
      mime: 'image/jpeg', kind: 'processed' as const, createdAt: now,
    }
    await assetRepo.put(processedAsset)
    const thumb = await makeThumbAsset(processedAsset)
    await assetRepo.put(thumb)
    return { processedAssetId: processedAsset.id, thumbAssetId: thumb.id, answerErased: work.edit.strokeIndex > 0 || work.edit.autoErase.length > 0 }
  }

  // ===== 重新加工模式保存：替换主图 =====
  async function saveReedit() {
    if (!user || saving || !isReedit || !selWork) return
    if (!subjectId) { appAlert('学科必选'); return }
    setSaving(true)
    try {
      const { processedAssetId, thumbAssetId, answerErased } = await bakeCurrentAssets()
      const q = editingQuestionRef.current!
      const oldThumbId = q.thumbAssetId
      q.mainAssetId = processedAssetId
      q.thumbAssetId = thumbAssetId
      // 旧缩略图不再被引用，直接清理（避免孤儿堆积）
      if (oldThumbId && oldThumbId !== thumbAssetId) await assetRepo.delete(oldThumbId)
      q.answerErased = q.answerErased || answerErased
      const s = setRef.current
      q.title = selWork.title.trim() || q.title
      q.subjectId = subjectId
      q.categoryId = s.categoryId || undefined
      q.gradeId = s.gradeId
      q.questionTypeId = s.questionTypeId
      q.errorReasonId = s.errorReasonId
      q.questionDate = s.questionDate
      q.ocrText = selWork.ocrText.trim() || undefined
      // 内嵌模式：笔记由详情页「笔记」区负责编辑与保存，这里不覆盖
      if (!embeddedRef.current) q.note = s.note.trim() || undefined
      q.updatedAt = new Date().toISOString()
      await questionRepo.put(q)
      if (embeddedRef.current) embeddedRef.current.onSaved(q)
      else navigate(`/questions/${q.id}`)
    } catch (e) {
      console.error(e)
      appAlert('保存失败，请重试')
    } finally {
      setSaving(false)
    }
  }

  if (loadError && embeddedRef.current) return <p className="muted small">题图加载失败，请刷新后重试</p>
  if (!ready || !user) return <div className="page-loading">加载中…</div>

  // ===== 统一渲染：source（大图框选 + 加工面板）/ reedit（仅加工面板） =====
  const toolButtons = selBox && selWork && (
    <div className="editor-tools">
      <button className={`tool-btn${showOriginal ? ' active' : ''}`} onClick={() => setShowOriginal((v) => !v)} title="原图对照">
        <Eye size={18} /> 原图
      </button>
      <button className="tool-btn" onClick={() => updateSelWork({ edit: undoStroke(selWork.edit) })} disabled={selWork.edit.strokeIndex <= 0} title="撤销">
        <Undo2 size={18} /> 撤销
      </button>
      <button className="tool-btn" onClick={() => updateSelWork({ edit: redoStroke(selWork.edit) })} disabled={selWork.edit.strokeIndex >= selWork.edit.strokes.length} title="重做">
        <Redo2 size={18} /> 重做
      </button>
      <button className="tool-btn" onClick={() => updateSelWork({ edit: { ...selWork.edit, rotate: ((selWork.edit.rotate + 90) % 360) as EditState['rotate'] } })} title="旋转 90°">
        <RotateCw size={18} /> 旋转
      </button>
      <button className={`tool-btn${selWork.edit.whiten ? ' active' : ''}`} onClick={() => updateSelWork({ edit: { ...selWork.edit, whiten: !selWork.edit.whiten } })} title="纸张变白（背景白化，文字内容不变）">
        <Droplets size={18} /> {selWork.edit.whiten ? '原色' : '变白'}
      </button>
      <button className={`tool-btn${textMode ? ' active' : ''}`} onClick={() => { setTextMode((v) => !v); setPendingText(null); setEditingTextIdx(null) }} title="在图片上添加文字备注">
        <Type size={18} /> 文字
      </button>
      <div className="brush-slider">
        <Eraser size={16} />
        <input type="range" min={0.02} max={0.15} step={0.005} value={brushSize}
          onChange={(e) => setBrushSize(Number(e.target.value))} />
      </div>
      <button className={`tool-btn ocr-btn${ocrBusy ? ' busy' : ''}`} onClick={runOCR} disabled={ocrBusy} title="OCR 识别（中文/英文/数字/符号）">
        <ScanText size={18} /> {ocrBusy ? ocrProgress || '识别中…' : 'OCR 识别'}
      </button>
      <button className={`tool-btn ocr-btn${eraseBusy ? ' busy' : ''}`} onClick={runAutoErase} disabled={eraseBusy || !!erasePreview} title="自动检测手写/彩色笔迹，预览确认后一键擦除">
        <Wand2 size={18} /> {eraseBusy ? '检测中…' : '去手写'}
      </button>
      <div className="chip-row" style={{ margin: '6px 0 0' }}>
        <span className="muted small">擦除强度</span>
        {[[0, '保守'], [1, '标准'], [2, '激进']].map(([v, n]) => (
          <button key={v} className={`chip${eraseStrength === v ? ' active' : ''}`} onClick={() => setEraseStrength(v as 0 | 1 | 2)}>{n}</button>
        ))}
      </div>
      {erasePreview && (
        <div className="chip-row" style={{ margin: '6px 0 0' }}>
          <span className="muted small">红色区域将被擦除（{erasePreview.length} 处）{eraseHint ? ` · ${eraseHint}` : ''}</span>
          <button className="btn-primary" onClick={confirmAutoErase}>确认擦除</button>
          <button className="btn-ghost" onClick={() => { setErasePreview(null); setEraseHint('') }}>取消</button>
        </div>
      )}
      {selWork.edit.autoErase.length > 0 && (
        <div className="chip-row" style={{ margin: '6px 0 0' }}>
          <span className="muted small">已自动擦除 {selWork.edit.autoErase.length} 处</span>
          <button className="btn-ghost" onClick={clearAutoErase}>清除自动擦除</button>
        </div>
      )}
      {textMode && (
        <p className="muted small" style={{ margin: 0 }}>
          文字模式：点击空白处添加备注，点击已有文字可再次编辑
        </p>
      )}
      {selWork.edit.texts.length > 0 && (
        <div className="chip-row" style={{ margin: '6px 0 0' }}>
          {selWork.edit.texts.map((t, i) => (
            <span key={i} className="chip static">
              <span className="bar-dot" style={{ background: t.color }} />
              备注 {i + 1}
              <button className="chip-del" title="删除该备注" onClick={() => deleteTextNote(i)}>×</button>
            </span>
          ))}
        </div>
      )}
    </div>
  )

  // 锚点标记：显示在图片上点击的位置（编辑框本体经 Portal 固定屏幕底部，任何设备都可见）
  const textNoteMarker = textMode && pendingText && (
    <span
      className="text-note-marker"
      style={{ left: `${pendingText.x * 100}%`, top: `${pendingText.y * 100}%` }}
    />
  )

  // 文字备注编辑框：参照微信，点「文字」立即弹出，固定屏幕底部 + 键盘避让
  const textNoteSheet = textMode
    ? createPortal(
        <div
          className="text-note-overlay"
          style={kbInset > 0 ? { bottom: kbInset + 10 } : undefined}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <textarea
            className="note-input"
            value={formText}
            onChange={(e) => setFormText(e.target.value)}
            placeholder="输入备注内容（可换行）；点击图片可选取位置"
            rows={2}
            autoFocus
          />
          <div className="chip-row">
            {[['#111111', '黑'], ['#e11d48', '红'], ['#2563eb', '蓝'], ['#16a34a', '绿'], ['#d97706', '橙']].map(([c, n]) => (
              <button key={c} className={`chip${formColor === c ? ' active' : ''}`} onClick={() => setFormColor(c)}>
                <span className="bar-dot" style={{ background: c }} /> {n}
              </button>
            ))}
          </div>
          <div className="chip-row">
            {[[0.045, '小'], [0.06, '中'], [0.085, '大']].map(([s, n]) => (
              <button key={n} className={`chip${formSize === s ? ' active' : ''}`} onClick={() => setFormSize(s as number)}>字号 {n}</button>
            ))}
          </div>
          <div className="form-row inline">
            <button className="btn-primary" disabled={!formText.trim()} onClick={saveTextNote}>{editingTextIdx != null ? '保存修改' : '保存备注'}</button>
            <button className="btn-ghost" onClick={() => { setTextMode(false); setPendingText(null); setFormText(''); setEditingTextIdx(null) }}>完成</button>
          </div>
        </div>,
        document.body,
      )
    : null

  const editorForm = selBox && selWork && (
    <div className={isReedit ? 'editor-form' : 'panel editor-panel'}>
      {/* 标题在最上，OCR 题目文字紧随其下 */}
      <input className="title-input" value={selWork.title}
        onChange={(e) => updateSelWork({ title: e.target.value })} placeholder="错题标题" />
      <div className="ocr-text-wrap">
        <textarea
          className="note-input ocr-text"
          value={selWork.ocrText}
          onChange={(e) => updateSelWork({ ocrText: e.target.value })}
          placeholder={'OCR 识别的题目文字显示在此，可手动修正\n支持中文/英文/数字/符号；几何图形请以原图为准'}
          rows={3}
        />
        {selWork.ocrText.length > 0 && (
          <button className="ocr-clear-btn" title="一键清空识别文字"
            onClick={() => updateSelWork({ ocrText: '' })}>✕ 清空</button>
        )}
      </div>
      {isReedit && (
        <>
          <div className="chip-row">
            {subjects.map((s) => (
              <button key={s.id} className={`chip${subjectId === s.id ? ' active' : ''}`}
                style={subjectId === s.id ? { background: s.color, borderColor: s.color } : {}}
                onClick={() => { setSubjectId(s.id); setCategoryId('') }}>{s.name}</button>
            ))}
          </div>
          {subjCats.length > 0 && (
            <div className="chip-row">
              <button className={`chip${categoryId === '' ? ' active' : ''}`} onClick={() => setCategoryId('')}>未分类</button>
              {subjCats.map((c) => (
                <button key={c.id} className={`chip${categoryId === c.id ? ' active' : ''}`} onClick={() => setCategoryId(c.id)}>{c.name}</button>
              ))}
            </div>
          )}
          <VocabChipRow kind="grade" value={gradeId} onChange={setGradeId} />
          <VocabChipRow kind="qtype" value={questionTypeId} onChange={setQuestionTypeId} />
          <VocabChipRow kind="reason" value={errorReasonId} onChange={setErrorReasonId} />
          <div className="form-row inline">
            <label>日期</label>
            <input type="date" value={questionDate} onChange={(e) => setQuestionDate(e.target.value)} />
          </div>
          {!embedded && <textarea className="note-input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="笔记（可选）：错因、思路提示…" rows={2} />}
        </>
      )}
    </div>
  )

  if (isReedit) {
    return (
      <div className="editor-page">
        <div className="editor-canvas-wrap">
          <canvas
            ref={displayRef}
            className="editor-canvas"
            onPointerDown={onCanvasPointerDown}
            onPointerMove={onCanvasPointerMove}
            onPointerUp={onCanvasPointerUp}
            onPointerCancel={onCanvasPointerUp}
            style={{ touchAction: 'none', cursor: showOriginal ? 'default' : textMode ? 'text' : 'crosshair' }}
          />
          {showOriginal && cropUrl && <img className="editor-original" src={cropUrl} alt="原图" />}
          {textNoteMarker}
        </div>
        {toolButtons}
        {textNoteSheet}
        {embedded && (
          <button className="btn-ghost small" onClick={() => setFormOpen((v) => !v)}>
            {formOpen ? '收起题目信息' : '题目信息（学科 / 分类 / 标签 / 日期 / 标题）'}
          </button>
        )}
        {(!embedded || formOpen) && editorForm}
        <div className="form-row inline">
          <button className="btn-primary big" onClick={saveReedit} disabled={saving}>
            <Save size={16} /> {saving ? '保存中…' : '保存修改'}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="crop-page">
      <div className="crop-toolbar">
        <span className="crop-tip muted small">
          <ScanLine size={13} /> 在题目上拖拽画框 → 选中后下方直接加工，逐题或全部保存
        </span>
        <button
          className="btn-ghost"
          disabled={ocrBusy}
          onClick={async () => {
            if (!(await appConfirm('将按 OCR 重新识别题目并替换现有框；未保存的框会先存为草稿。继续吗？'))) return
            await saveDraftsNow()
            void autoSegment()
          }}
          title="OCR 识别题目结构，自动生成逐题框"
        >
          <ScanLine size={15} /> {ocrBusy ? (ocrProgress || '识别中…') : '自动框选'}
        </button>
        <button className="btn-ghost" onClick={() => navigate('/capture')}><Maximize2 size={15} /> 重新选图</button>
      </div>

      {/* 原图 + 框选 */}
      <div className="crop-stage" onPointerDown={onStagePointerDown} onPointerMove={onStagePointerMove} onPointerUp={onStagePointerUp} onPointerCancel={onStagePointerUp}>
        {imgUrl && (
          <div className="crop-img-wrap" ref={imgRef}>
            <img src={imgUrl} className="crop-img" alt="原图" draggable={false} />
            {boxes.map((b, i) => (
              <div
                key={i}
                data-box-idx={i}
                className={`crop-box${i === selected ? ' selected' : ''}`}
                style={{ left: `${b.x * 100}%`, top: `${b.y * 100}%`, width: `${b.w * 100}%`, height: `${b.h * 100}%` }}
              >
                <span className="crop-box-label">{i + 1}</span>
                <button
                  className="crop-box-del"
                  onPointerDown={(e) => { e.stopPropagation(); removeBoxAt(i) }}
                  title="移除此框（不保存该题）"
                ><Trash2 size={14} /></button>
                {i === selected && HANDLES.map((h) => (
                  <div key={h.key} data-handle={h.key} className="crop-handle" style={h.style} />
                ))}
              </div>
            ))}
          </div>
        )}
      </div>

      {boxes.length > 0 && (
        <div className="chip-row">
          {boxes.map((_, i) => (
            <button key={i} className={`chip${i === selected ? ' active' : ''}`} onClick={() => { prevGeomRef.current = ''; setSelected(i) }}>
              题 {i + 1}
            </button>
          ))}
        </div>
      )}

      {/* 选中框的加工区 */}
      {selBox && selWork && (
        <div className="panel editor-panel">
          <div className="editor-canvas-wrap">
            <canvas
              ref={displayRef}
              className="editor-canvas"
              onPointerDown={onCanvasPointerDown}
              onPointerMove={onCanvasPointerMove}
              onPointerUp={onCanvasPointerUp}
              onPointerCancel={onCanvasPointerUp}
              style={{ touchAction: 'none', cursor: showOriginal ? 'default' : textMode ? 'text' : 'crosshair' }}
            />
            {showOriginal && cropUrl && <img className="editor-original" src={cropUrl} alt="原图" />}
            {textNoteMarker}
          </div>
          {toolButtons}
          {textNoteSheet}
          {editorForm}
        </div>
      )}

      {/* 批量设置 */}
      <div className="crop-form">
        <div className="form-row">
          <label>学科（必选，批量应用）</label>
          <div className="chip-row">
            {subjects.map((s) => (
              <button key={s.id} className={`chip${subjectId === s.id ? ' active' : ''}`} style={subjectId === s.id ? { background: s.color, borderColor: s.color } : {}} onClick={() => { setSubjectId(s.id); setCategoryId('') }}>
                {s.name}
              </button>
            ))}
          </div>
        </div>
        {subjCats.length > 0 && (
          <div className="form-row">
            <label>分类（可选）</label>
            <div className="chip-row">
              <button className={`chip${categoryId === '' ? ' active' : ''}`} onClick={() => setCategoryId('')}>未分类</button>
              {subjCats.map((c) => (
                <button key={c.id} className={`chip${categoryId === c.id ? ' active' : ''}`} onClick={() => setCategoryId(c.id)}>{c.name}</button>
              ))}
            </div>
          </div>
        )}
        <VocabChipRow kind="grade" value={gradeId} onChange={setGradeId} />
        <VocabChipRow kind="qtype" value={questionTypeId} onChange={setQuestionTypeId} />
        <VocabChipRow kind="reason" value={errorReasonId} onChange={setErrorReasonId} />
        <div className="form-row inline">
          <label>日期</label>
          <input type="date" value={questionDate} onChange={(e) => setQuestionDate(e.target.value)} />
        </div>
        <div className="form-row inline">
          <button className="btn-primary" disabled={saving || selected < 0} onClick={saveCurrent}>
            <Save size={16} /> {saving ? '保存中…' : `保存本题（题 ${selected + 1}）`}
          </button>
          <button className="btn-primary" disabled={saving || boxes.length === 0} onClick={saveAll}>
            <SaveAll size={16} /> 保存全部 {boxes.length} 题
          </button>
        </div>
        <p className="muted small">离开页面时未保存的框会自动存为草稿，可在收题页继续</p>
      </div>
    </div>
  )
}

function clamp(v: number): number {
  return Math.max(0, Math.min(1, v))
}

function drawStrokePath(ctx: CanvasRenderingContext2D, stroke: Stroke, canvasW: number) {
  if (stroke.points.length === 0) return
  ctx.strokeStyle = '#ffffff' // 擦除 = 白色笔刷覆盖
  ctx.lineWidth = Math.max(2, stroke.size * canvasW)
  ctx.beginPath()
  ctx.moveTo(stroke.points[0].x * canvasW, stroke.points[0].y * ctx.canvas.height)
  for (const p of stroke.points.slice(1)) ctx.lineTo(p.x * canvasW, p.y * ctx.canvas.height)
  ctx.stroke()
}

async function cropBlobFromSource(blob: Blob, box: Box): Promise<Blob> {
  const drawable = await loadDrawable(blob)
  const { width, height } = drawableSize(drawable)
  const sx = Math.round(box.x * width)
  const sy = Math.round(box.y * height)
  const sw = Math.max(1, Math.round(box.w * width))
  const sh = Math.max(1, Math.round(box.h * height))
  const canvas = document.createElement('canvas')
  canvas.width = sw
  canvas.height = sh
  canvas.getContext('2d')!.drawImage(drawable, sx, sy, sw, sh, 0, 0, sw, sh)
  if (drawable instanceof ImageBitmap) drawable.close()
  return canvasToBlob(canvas)
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/jpeg', 0.85),
  )
}
