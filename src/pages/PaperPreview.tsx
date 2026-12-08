import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { Printer, ArrowLeft } from 'lucide-react'
import { paperRepo, questionRepo } from '../db/repo'
import { AssetImage } from '../components/AssetImage'
import { appAlert } from '../components/Dialogs'
import { useAppStore } from '../store/appStore'
import type { ID, Paper } from '../types'

// ===== 练习卷预览：A4 纵向 / 打印 / 另存 PDF =====
// R14：A4 纵向，左右 10mm，单栏；答题空白按 mm 计
// 屏幕上按视口宽度等比缩放卷面以适应手机/iPad/PC；打印时还原真实 A4 尺寸
// 主屏幕独立模式（iOS PWA）不支持 window.print()：自动转浏览器打开并自动唤起打印

const A4_WIDTH_PX = 794 // 210mm ≈ 794px @96dpi

function isStandaloneMode(): boolean {
  return window.matchMedia?.('(display-mode: standalone)').matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true
}

export function PaperPreview() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [sp] = useSearchParams()
  const { subjects, vocabs } = useAppStore()
  const reasons = vocabs.filter((v) => v.kind === 'reason') // 系统设置的“错误原因”词库
  const [paper, setPaper] = useState<Paper | null>(null)
  // 题目元信息（科目/日期/已选错因）：按 questionId 回查原题；原题已删则留空供手写
  const [qmeta, setQmeta] = useState<Record<string, { subject?: string; date?: string; reasonId?: ID }>>({})
  const wrapRef = useRef<HTMLDivElement>(null)
  const sheetRef = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(1)
  const [wrapHeight, setWrapHeight] = useState<number | undefined>(undefined)

  useEffect(() => {
    if (!id) return
    paperRepo.get(id).then((p) => {
      if (!p) { navigate('/papers', { replace: true }); return }
      setPaper(p)
    })
  }, [id, navigate])

  // 回查每题的科目与日期（旧卷快照不含这两项，按原题补全）
  useEffect(() => {
    if (!paper) return
    let cancelled = false
    ;(async () => {
      const ids = [...new Set(paper.items.map((it) => it.questionId))]
      const metas: Record<string, { subject?: string; date?: string; reasonId?: ID }> = {}
      for (const qid of ids) {
        const q = await questionRepo.get(qid).catch(() => undefined)
        if (q && !cancelled) {
          metas[qid] = { subject: subjects.find((s) => s.id === q.subjectId)?.name, date: q.questionDate, reasonId: q.errorReasonId }
        }
      }
      if (!cancelled) setQmeta(metas)
    })()
    return () => { cancelled = true }
  }, [paper, subjects])

  /** 打印入口：浏览器用打印管线；独立模式（iOS PWA 不支持 window.print）
   *  改为应用内生成 PDF 文件 → 系统分享面板（存储到文件 / 打印 / 拷贝） */
  const [pdfBusy, setPdfBusy] = useState(false)
  const handlePrint = useCallback(async () => {
    if (!isStandaloneMode()) {
      window.print()
      return
    }
    const el = document.querySelector('.print-a4 .a4-sheet') as HTMLElement | null
    if (!el) { appAlert('卷面尚未渲染完成，请稍候重试'); return }
    setPdfBusy(true)
    try {
      const { generatePaperPdf } = await import('../services/pdf')
      const blob = await generatePaperPdf(el, paper?.title ?? '练习卷')
      const file = new File([blob], `${(paper?.title ?? '练习卷').replace(/[\\/:*?"<>|]/g, '_')}.pdf`, { type: 'application/pdf' })
      const navShare = (navigator as Navigator & {
        canShare?: (d: { files: File[] }) => boolean
        share?: (d: { files: File[]; title?: string }) => Promise<void>
      })
      if (navShare.canShare?.({ files: [file] }) && navShare.share) {
        await navShare.share({ files: [file], title: paper?.title ?? '练习卷' })
      } else {
        // 分享面板不可用：退化为下载 / 新窗口打开
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = file.name
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(() => URL.revokeObjectURL(url), 60000)
      }
    } catch (e) {
      if ((e as Error)?.name !== 'AbortError') {
        appAlert('PDF 生成失败：' + (e instanceof Error ? e.message : String(e)) + '\n可改用 Safari 浏览器打开本页后使用「打印 / 另存 PDF」。')
      }
    } finally {
      setPdfBusy(false)
    }
  }, [paper])

  // 从旧流程转跳过来（print=1）时，自动唤起打印（浏览器模式）
  useEffect(() => {
    if (sp.get('print') === '1' && !isStandaloneMode() && paper) {
      const t = setTimeout(() => { try { window.print() } catch { /* 忽略 */ } }, 800)
      return () => clearTimeout(t)
    }
  }, [sp, paper])

  /** 卷面等比缩放：容器宽 / A4 实宽（不超过 1，不放大） */
  const fitScale = useCallback(() => {
    const avail = (wrapRef.current?.clientWidth ?? window.innerWidth) - 16
    setScale(Math.max(0.3, Math.min(1, avail / A4_WIDTH_PX)))
  }, [])

  useEffect(() => {
    fitScale()
    window.addEventListener('resize', fitScale)
    window.addEventListener('orientationchange', fitScale)
    return () => {
      window.removeEventListener('resize', fitScale)
      window.removeEventListener('orientationchange', fitScale)
    }
  }, [fitScale])

  // 内容（图片加载、题数变化）导致卷面高度变化时，补偿容器高度避免大片空白
  useEffect(() => {
    const sheet = sheetRef.current
    if (!sheet || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      setWrapHeight(sheet.offsetHeight * scale)
    })
    ro.observe(sheet)
    return () => ro.disconnect()
  }, [scale, paper])

  useEffect(() => {
    const sheet = sheetRef.current
    if (sheet) setWrapHeight(sheet.offsetHeight * scale)
  }, [scale, paper])

  if (!paper) return <div className="page-loading">加载中…</div>

  // 卷头汇总：科目与错题日期取自各题原题去重（原题已删则不计入）
  const metas = paper.items.flatMap((it) => { const m = qmeta[it.questionId]; return m ? [m] : [] })
  const subjectsText = [...new Set(metas.map((m) => m.subject).filter(Boolean))].join('、')
  const dates = [...new Set(metas.map((m) => m.date).filter(Boolean))].sort()
  const dateRange = dates.length === 0 ? '' : dates[0] === dates[dates.length - 1] ? dates[0] : `${dates[0]} ~ ${dates[dates.length - 1]}`

  // 卷面内容：屏幕实例（等比缩放）与打印实例（无缩放）共用
  const sheetBody = (
    <>
      <header className="a4-header">
        <h1>{paper.title}</h1>
        <div className="a4-meta">
          <span>姓名：__________</span>
          <span>科目：{subjectsText}</span>
          <span>错题日期：{dateRange}</span>
          <span>共 {paper.items.length} 题</span>
        </div>
      </header>

      {paper.items.length === 0 && <p className="muted">此卷没有题目</p>}

      {paper.items.map((item, i) => {
        const useText = !!item.useOcrText && !!item.ocrText
        const meta = qmeta[item.questionId]
        // 题图宽度重标定：卡片右列可用宽(~141mm)比旧版题图区(~181mm)窄，
        // 按基准比放大 scale 使打印物理尺寸与旧版一致；超出右列时封顶铺满
        const imgPct = Math.min(100, Math.round(((item.scale * 181 + 8.5) / 150) * 100))
        return (
          <section className="a4-card" key={item.questionId + '-' + i}>
            {/* 左信息列：科目 / 日期 / 错因分析 / 知识点（供手写补全） */}
            <div className="a4-card-left">
              {reasons.length > 0 && (
                <div className="a4-reasons">
                  <div className="a4-block-label">错因分析</div>
                  <ul>
                    {reasons.map((r, k) => (
                      <li key={r.id}><span>{k + 1}、{r.name}</span><span className={`a4-checkbox${meta?.reasonId === r.id ? ' on' : ''}`} /></li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="a4-knowledge">
                <div className="a4-block-label">知识点</div>
                <div className="a4-knowledge-lines" />
              </div>
            </div>

            {/* 右题目区：题目来源=错题标题；题目区域=框选的图片 或 OCR 识别内容 */}
            <div className="a4-card-right">
              <div className="a4-source">
                <span className="a4-source-tag">第 {i + 1} 题</span>
                <span className="a4-source-pill">题目来源：{item.title}</span>
              </div>

              {useText ? (
                <div className="a4-q-text">{item.ocrText}</div>
              ) : (
                <div className="a4-q-image" style={{ width: `${imgPct}%` }}>
                  <AssetImage assetId={item.assetId} alt={item.title} />
                  {!item.ocrText && item.useOcrText && (
                    <p className="a4-answer-label">该题未做过 OCR 识别，已回退为图片</p>
                  )}
                </div>
              )}

              {item.includeAnswer && item.originalAssetId && (
                <div className="a4-q-image original" style={{ width: `${imgPct}%` }}>
                  <p className="a4-answer-label">原始图（含手写答案）</p>
                  <AssetImage assetId={item.originalAssetId} alt="原始答案" />
                </div>
              )}

              <div className="a4-answer-box">
                <span className="a4-answer-tab">备注</span>
                <div className="a4-answer-space" style={{ minHeight: `${item.blankMm * 2}mm` }} />
              </div>
            </div>
          </section>
        )
      })}
    </>
  )

  return (
    <div className="preview-page">
      <div className="preview-toolbar no-print">
        <button className="btn-ghost" onClick={() => history.back()}><ArrowLeft size={15} /> 返回</button>
        <span className="muted small">历史卷已自动保存（快照固化，源题删除不影响）</span>
        <button className="btn-primary" onClick={handlePrint} disabled={pdfBusy} aria-busy={pdfBusy}>
          <Printer size={16} /> {isStandaloneMode() ? (pdfBusy ? '生成 PDF 中…' : '生成 PDF') : '打印 / 另存 PDF'}
        </button>
      </div>

      {/* 屏幕实例：等比缩放适配屏幕 */}
      <div className="a4-scale-wrap" ref={wrapRef} style={{ height: wrapHeight }}>
        <div className="a4-sheet" ref={sheetRef} style={{ transform: `scale(${scale})` }}>
          {sheetBody}
        </div>
      </div>

      {/* 打印实例：无缩放无变换，专供打印/另存 PDF 渲染管线（部分移动内核打印 transform 缩放内容会输出空白） */}
      <div className="print-a4">
        <div className="a4-sheet">{sheetBody}</div>
      </div>
    </div>
  )
}
