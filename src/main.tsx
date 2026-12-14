/// <reference types="vite/client" />
import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import App from './App'
import './theme.css'

// ===== GitHub Pages 深链接修复（SPA 404 回退的另一半） =====
// public/404.html 在直达/刷新命中 404 时，把完整地址存入 sessionStorage
// 并回到应用入口。应用启动后在这里读取并还原完整路径（replaceState，
// 不触发重新加载），使 /study、/stats、/questions/:id 等页面不再丢失。
const REDIRECT_KEY = 'spa-redirect-path'

function consumeRedirect(): string | null {
  try {
    const saved = sessionStorage.getItem(REDIRECT_KEY)
    if (saved) sessionStorage.removeItem(REDIRECT_KEY)
    return saved
  } catch {
    return null // sessionStorage 不可用（隐私模式等）时静默降级
  }
}

/** 还原 404 回退保存的深链接。仅当保存的地址属于当前部署 base 时执行。 */
function restoreDeepLink(base: string): void {
  const full = consumeRedirect()
  if (!full || !full.startsWith(base)) return
  const inner = full.slice(base.length - 1) // 形如 '/study' 的路由内路径
  if (inner === '/' || inner === '') return
  window.history.replaceState(null, '', full)
}

/** basename 取 vite 配置的 base（生产 '/jianwei-zhizhu/'，开发 '/'）。
 *  此前 BrowserRouter 未设 basename，生产构建下站内导航会把 URL 推到
 *  根路径（如 /study），刷新即 404；设置 basename 后 URL 始终保留部署前缀。 */
const base = import.meta.env.BASE_URL
restoreDeepLink(base)

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <BrowserRouter basename={base}>
      <App />
    </BrowserRouter>
  </React.StrictMode>,
)
