import { useCallback, useEffect, useState } from 'react'
import { RefreshCw, ShieldCheck, Trash2, Images, Loader2 } from 'lucide-react'
import {
  estimateStorage, formatBytes, sumAssets, requestPersistentStorage, isPersistent,
  findOrphanAssets, deleteOrphans, compressBatch, compressCandidates, kindLabel,
} from '../services/storage'
import type { BrowserEstimate, ByteStats, CompressSummary } from '../services/storage'
import { describeStorageError } from '../services/storage'
import type { CompressOptions } from '../services/image'

// ===== 设置 > 数据管理：存储占用估算 + 图片体积管理 =====
// 文案区分：浏览器估算值（站点总用量，非仅本应用） vs 本应用 assets 精确统计

interface Preset {
  name: string
  maxSide: number
  quality: number
  desc: string
}

const PRESETS: Preset[] = [
  { name: '标准（推荐）', maxSide: 1600, quality: 0.75, desc: '题目文字清晰，体积明显减小' },
  { name: '高清', maxSide: 2000, quality: 0.82, desc: '接近当前画质，节省有限' },
  { name: '省空间', maxSide: 1200, quality: 0.6, desc: '体积最小，屏幕查看够用，打印略降' },
]

export function StoragePanel() {
  const [est, setEst] = useState<BrowserEstimate | null>(null)
  const [estLoading, setEstLoading] = useState(true)
  const [assetStats, setAssetStats] = useState<ByteStats | null>(null)
  const [persistent, setPersistent] = useState<boolean | null>(null)
  const [persistMsg, setPersistMsg] = useState('')
  const [orphans, setOrphans] = useState<{ id: string; bytes: number; kind: string }[] | null>(null)
  const [cleaning, setCleaning] = useState(false)

  // 压缩设置
  const [presetIdx, setPresetIdx] = useState(0)
  const [keepOriginal, setKeepOriginal] = useState(true)
  const [candidate, setCandidate] = useState<{ ids: string[]; estimatedSavings: number } | null>(null)
  const [compressing, setCompressing] = useState<{ done: number; total: number } | null>(null)
  const [summary, setSummary] = useState<CompressSummary | null>(null)
  const [error, setError] = useState('')

  const preset = PRESETS[presetIdx]

  const refresh = useCallback(async () => {
    setEstLoading(true)
    setError('')
    try {
      setEst(await estimateStorage())
      setAssetStats(await sumAssets())
      setOrphans(await findOrphanAssets())
      setCandidate(null) // 参数或数据变化后需重算
    } catch (e) {
      setError(describeStorageError(e))
    } finally {
      setEstLoading(false)
    }
  }, [])

  // 页面打开时加载一次
  useEffect(() => { refresh(); isPersistent().then(setPersistent) }, [refresh])

  // 压缩候选与预计可释放空间（估算值）——数据或参数变化时重算
  useEffect(() => {
    let alive = true
    compressCandidates({ maxSide: preset.maxSide, quality: preset.quality })
      .then((r) => { if (alive) setCandidate(r) })
      .catch(() => { if (alive) setCandidate({ ids: [], estimatedSavings: 0 }) })
    return () => { alive = false }
  }, [preset.maxSide, preset.quality, assetStats])

  async function onRequestPersist() {
    const r = await requestPersistentStorage()
    setPersistent(r.granted)
    setPersistMsg(
      r.supported
        ? r.granted
          ? '浏览器已批准：本站数据将被标记为「持久化」，降低被浏览器自动清理的风险。这仍不是备份，也不能阻止您手动清除数据。'
          : '浏览器未批准持久化（可能因为站点权限或浏览模式）。数据仍按当前方式保存，建议定期导出备份。'
        : '当前浏览器不支持该能力。',
    )
  }

  async function onStartCompress() {
    const ids = candidate?.ids ?? []
    if (ids.length === 0) { alert('当前设置下没有需要压缩的图片'); return }
    if (!confirm(`将对 ${ids.length} 张图片生成压缩衍生图并更新所有引用。\n${keepOriginal ? '压缩前的旧图会保留（可随时恢复）。' : '注意：旧图将被删除，压缩前的画质无法恢复。'}\n预计可释放空间为估算值。确定开始吗？`)) return
    setCompressing({ done: 0, total: ids.length })
    setSummary(null)
    setError('')
    try {
      const s = await compressBatch(
        ids,
        { maxSide: preset.maxSide, quality: preset.quality, keepOriginal },
        { onProgress: (p) => setCompressing({ done: p.done, total: p.total }) },
      )
      setSummary(s)
    } catch (e) {
      setError(describeStorageError(e))
    } finally {
      setCompressing(null)
      refresh() // 压缩完成刷新统计
    }
  }

  async function onCleanOrphans() {
    if (!orphans || orphans.length === 0) return
    if (!confirm(`将删除 ${orphans.length} 张未被任何题目/草稿/练习卷引用的图片，释放约 ${formatBytes(orphans.reduce((s, o) => s + o.bytes, 0))}。确定吗？`)) return
    setCleaning(true)
    try {
      const r = await deleteOrphans(orphans.map((o) => o.id))
      alert(`清理完成：删除 ${r.deleted} 张，跳过 ${r.failed} 张（已被引用，已保护）`)
    } catch (e) {
      alert(describeStorageError(e))
    } finally {
      setCleaning(false)
      refresh()
    }
  }

  const percent = est?.supported && est.quota ? est.percent : null
  const orphanBytes = orphans?.reduce((s, o) => s + o.bytes, 0) ?? 0

  return (
    <div className="storage-panel">
      {/* 存储占用估算 */}
      <div className="storage-card">
        <div className="storage-head">
          <b>存储占用</b>
          <button className="btn-ghost small" onClick={refresh} disabled={estLoading} aria-label="刷新存储占用估算">
            {estLoading ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />} 刷新估算
          </button>
        </div>

        {estLoading && !est ? (
          <p className="muted small" role="status">正在读取存储信息…</p>
        ) : est?.supported ? (
          <div className="storage-rows">
            <div className="storage-row">
              <span>浏览器站点总用量（估算值，含同源缓存等其他数据，非仅本应用）</span>
              <b>{formatBytes(est.usage ?? 0)}</b>
            </div>
            <div className="storage-row">
              <span>浏览器配额（估算值，浏览器动态调整，非保证值）</span>
              <b>{formatBytes(est.quota ?? 0)}</b>
            </div>
            <div className="storage-row">
              <span>占用百分比（基于以上两个估算值）</span>
              <b>{percent}%</b>
            </div>
            <div className="mastery-bar"><div style={{ width: `${percent}%` }} /></div>
            <div className="storage-row app-exact">
              <span>本应用图片精确统计（assets 逐个求和，精确值）</span>
              <b>{assetStats ? `${assetStats.count} 张 · ${formatBytes(assetStats.bytes)}` : '统计中…'}</b>
            </div>
            {assetStats && assetStats.byKind.length > 0 && (
              <details className="kind-details">
                <summary className="muted small">查看图片占用明细</summary>
                <div className="storage-rows">
                  {assetStats.byKind.map((k) => (
                    <div className="storage-row" key={k.kind}>
                      <span>{kindLabel(k.kind)}</span>
                      <b className="muted small">{k.count} 张 · {formatBytes(k.bytes)}</b>
                    </div>
                  ))}
                </div>
              </details>
            )}
          </div>
        ) : (
          <p className="muted small" role="status">
            {est?.reason ?? '存储信息暂不可用'}。图片精确统计仍可用：{assetStats ? `${assetStats.count} 张 · ${formatBytes(assetStats.bytes)}` : '统计中…'}
          </p>
        )}

        <div className="persist-row">
          <button className="btn-ghost small" onClick={onRequestPersist} aria-label="申请持久化存储保护">
            <ShieldCheck size={14} /> 申请减少浏览器自动清理风险
          </button>
          {persistent !== null && <span className="muted small">{persistent ? '当前为持久化存储 ✓' : '当前为普通存储'}</span>}
          {persistMsg && <p className="muted small" role="status">{persistMsg}</p>}
        </div>
      </div>

      {/* 图片体积管理 */}
      <div className="storage-card">
        <div className="storage-head">
          <b>图片体积管理</b>
          <button
            className="btn-ghost small"
            onClick={onCleanOrphans}
            disabled={cleaning || !orphans || orphans.length === 0}
            aria-label="清理未被引用的图片资源"
          >
            {cleaning ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
            清理未引用资源{orphans && orphans.length > 0 ? `（${orphans.length} 张 · ${formatBytes(orphanBytes)}）` : ''}
          </button>
        </div>
        <p className="muted small">
          压缩会生成新的衍生图并自动更新题目、练习卷快照、复习页的全部引用；不会修改已有原图内容。
          {orphans && orphans.length > 0 && ` 检测到 ${orphans.length} 张未被引用的旧图（多为历史版本），可安全清理。`}
        </p>

        <div className="compress-presets" role="radiogroup" aria-label="压缩预设">
          {PRESETS.map((p, i) => (
            <button
              key={p.name}
              className={`preset-btn${presetIdx === i ? ' active' : ''}`}
              onClick={() => setPresetIdx(i)}
              aria-pressed={presetIdx === i}
            >
              <b>{p.name}</b>
              <span>长边 ≤ {p.maxSide}px · 质量 {Math.round(p.quality * 100)}%</span>
              <span className="muted small">{p.desc}</span>
            </button>
          ))}
        </div>

        <label className="switch-row">
          <input type="checkbox" checked={keepOriginal} onChange={(e) => setKeepOriginal(e.target.checked)} />
          保留压缩前的旧图（可随时恢复；关闭可多省空间，但旧画质无法恢复）
        </label>

        <div className="compress-estimate">
          <Images size={14} />
          {candidate
            ? <>预计处理 <b>{candidate.ids.length}</b> 张，预计可释放约 <b>{formatBytes(candidate.estimatedSavings)}</b>（<u>估算值</u>，实际取决于图片内容）</>
            : <>正在统计可压缩图片…</>}
        </div>

        {compressing && (
          <div className="compress-progress" role="status" aria-live="polite">
            <Loader2 size={14} className="spin" />
            压缩中 {compressing.done}/{compressing.total}…
            <div className="review-progress-bar"><div style={{ width: `${Math.round((compressing.done / Math.max(1, compressing.total)) * 100)}%` }} /></div>
          </div>
        )}

        <button className="btn-primary" onClick={onStartCompress} disabled={!!compressing || (candidate?.ids.length ?? 0) === 0}>
          开始压缩以节省空间
        </button>

        {summary && (
          <div className="compress-summary" role="status" aria-live="polite">
            <b>压缩完成</b>
            <span>成功 {summary.success} 张 · 跳过 {summary.skipped} 张（已足够小）· 失败 {summary.failed} 张</span>
            <span>释放空间约 {formatBytes(summary.savedBytes)}（按压缩前后实际字节差精确计算）</span>
            {summary.failures.length > 0 && (
              <ul className="muted small">
                {summary.failures.slice(0, 5).map((f) => <li key={f.id}>失败原因：{f.error}（原图已保留）</li>)}
                {summary.failures.length > 5 && <li>… 共 {summary.failures.length} 条失败</li>}
              </ul>
            )}
          </div>
        )}

        {error && <p className="storage-error" role="alert">{error}</p>}
      </div>
    </div>
  )
}
