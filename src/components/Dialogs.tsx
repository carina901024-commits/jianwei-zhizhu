import { useEffect, useState } from 'react'

// ===== 应用内确认/提示对话框 =====
// 替换原生 confirm()/alert()：iOS 主屏幕独立 App 会静默吞掉原生对话框（点击"无效"），
// 自绘对话框在 PWA 与浏览器中行为一致。Host 需在应用根部挂载一次。

type Resolve = (v: boolean) => void
type Mode = 'confirm' | 'alert'
let push: ((msg: string, resolve: Resolve, mode: Mode) => void) | null = null

/** 应用内确认（替代原生 confirm）。Host 未挂载时兜底走原生。 */
export function appConfirm(message: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (!push) { resolve(window.confirm(message)); return }
    push(message, resolve, 'confirm')
  })
}

/** 应用内提示（替代原生 alert） */
export function appAlert(message: string): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!push) { window.alert(message); resolve(); return }
    push(message, () => resolve(), 'alert')
  })
}

export function DialogHost() {
  const [dialog, setDialog] = useState<{ msg: string; mode: Mode; resolve: Resolve } | null>(null)

  useEffect(() => {
    push = (msg, resolve, mode) => setDialog({ msg, resolve, mode })
    return () => { push = null }
  }, [])

  const close = (v: boolean) => {
    dialog?.resolve(v)
    setDialog(null)
  }

  if (!dialog) return null
  return (
    <div className="app-dialog-mask" role="dialog" aria-modal="true" aria-label={dialog.mode === 'alert' ? '提示' : '确认操作'}>
      <div className="app-dialog">
        <p className="app-dialog-msg">{dialog.msg}</p>
        <div className="app-dialog-btns">
          {dialog.mode === 'confirm' && (
            <button className="btn-ghost" onClick={() => close(false)}>取消</button>
          )}
          <button className="btn-primary" onClick={() => close(true)} autoFocus>确定</button>
        </div>
      </div>
    </div>
  )
}
