import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { Printer, ArrowLeft } from 'lucide-react'
import { paperRepo } from '../db/repo'
import { AssetImage } from '../components/AssetImage'
import { appAlert } from '../components/Dialogs'
import type { Paper } from '../types'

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
  const [paper, setPaper] = useState<Paper | null>(null)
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

  /** 单题切换呈现方式：图片 / OCR 文字（写回练习卷，持久保留） */
  async function setItemMode(index: number, useText: boolean) {
    if (!paper) return
    const items = paper.items.map((it, i) => (i === index ? { ...it, useOcrText: useText } : it))
    const next = { ...paper, items }
    setPaper(next)
    await paperRepo.put(next)
  }

  // 卷面内容：屏幕实例（等比缩放）与打印实例（无缩放）共用
  const sheetBody = (
    <>
      <header className="a4-header">
        <h1>{paper.title}</h1>
        <div className="a4-meta">
          <span>姓名：__________</span>
          <span>日期：{paper.createdAt.slice(0, 10)}</span>
          <span>共 {paper.items.length} 题</span>
        </div>
      </header>

      {paper.items.length === 0 && <p className="muted">此卷没有题目</p>}

      {paper.items.map((item, i) => {
        const useText = !!item.useOcrText && !!item.ocrText
        return (
          <section className="a4-question" key={item.questionId + '-' + i}>
            <div className="a4-q-head">
              <b>{i + 1}.</b> <span>{item.title}</span>
            </div>

            {/* 呈现方式切换（仅屏幕可见，不打印） */}
            <div className="a4-mode-toggle no-print">
              <button className={`mode-btn${!useText ? ' active' : ''}`}
                onClick={() => setItemMode(i, false)}>🖼️ 图片</button>
              <button className={`mode-btn${useText ? ' active' : ''}`}
                disabled={!item.ocrText}
                title={item.ocrText ? '使用 OCR 识别的题目文字' : '该题未做过 OCR 识别'}
                onClick={() => setItemMode(i, true)}>📝 OCR 文字</button>
            </div>

            {useText ? (
              <div className="a4-q-text">{item.ocrText}</div>
            ) : (
              <div className="a4-q-image" style={{ width: `${Math.round(item.scale * 100)}%` }}>
                <AssetImage assetId={item.assetId} alt={item.title} />
                {!item.ocrText && item.useOcrText && (
                  <p className="a4-answer-label">该题未做过 OCR 识别，已回退为图片</p>
                )}
              </div>
            )}

            {item.includeAnswer && item.originalAssetId && (
              <div className="a4-q-image original" style={{ width: `${Math.round(item.scale * 100)}%` }}>
                <p className="a4-answer-label">原始图（含手写答案）</p>
                <AssetImage assetId={item.originalAssetId} alt="原始答案" />
              </div>
            )}
            <div className="a4-blank" style={{ height: `${item.blankMm}mm` }} />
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
