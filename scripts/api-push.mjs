// 应急推送：直连 github.com 被墙时，通过 api.github.com 的 Git Data API 创建提交
// 用法: GH_TOKEN=xxx node scripts/api-push.mjs <baseCommitSha> "<commit message>"
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'

const [, , baseSha, message] = process.argv
const token = process.env.GH_TOKEN
if (!token || !baseSha || !message) {
  console.error('用法: GH_TOKEN=xxx node scripts/api-push.mjs <baseSha> "<message>"')
  process.exit(1)
}

const owner = 'carina901024-commits'
const repo = 'jianwei-zhizhu'
const api = `https://api.github.com/repos/${owner}/${repo}`
const headers = {
  Authorization: `token ${token}`,
  'Content-Type': 'application/json',
  'User-Agent': 'cuotiben-api-push',
}

async function apiPost(url, body, tries = 4) {
  for (let i = 1; i <= tries; i++) {
    try {
      const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
      const json = await res.json()
      if (!res.ok) throw new Error(`${res.status}: ${JSON.stringify(json).slice(0, 300)}`)
      return json
    } catch (e) {
      if (i === tries) throw e
      console.log(`  网络抖动，${i * 5}s 后重试（${i}/${tries - 1}）`)
      await new Promise((r) => setTimeout(r, i * 5000))
    }
  }
}

const base = execFileSync('git', ['rev-parse', baseSha], { encoding: 'utf8' }).trim()
const baseTree = execFileSync('git', ['rev-parse', `${baseSha}^{tree}`], { encoding: 'utf8' }).trim()
const files = execFileSync('git', ['diff', '--name-only', `${baseSha}..HEAD`], { encoding: 'utf8' })
  .trim().split('\n').filter(Boolean)
console.log(`基点 ${base.slice(0, 8)}，待推送文件 ${files.length} 个`)

// 1. 创建 blobs
const treeEntries = []
for (const f of files) {
  const content = fs.readFileSync(f).toString('base64')
  const blob = await apiPost(`${api}/git/blobs`, { content, encoding: 'base64' })
  treeEntries.push({ path: f.replaceAll('\\', '/'), mode: '100644', type: 'blob', sha: blob.sha })
  console.log(`  blob ✓ ${f}`)
}

// 2. 创建 tree（继承基点树，仅覆盖变更文件）
const tree = await apiPost(`${api}/git/trees`, { base_tree: baseTree, tree: treeEntries })

// 3. 创建 commit
const commit = await apiPost(`${api}/git/commits`, { message, tree: tree.sha, parents: [base] })
console.log(`commit ✓ ${commit.sha.slice(0, 8)}`)

// 4. 快进 main
const res = await fetch(`${api}/git/refs/heads/main`, {
  method: 'PATCH',
  headers,
  body: JSON.stringify({ sha: commit.sha, force: false }),
})
if (!res.ok) throw new Error(`update ref → ${res.status}: ${JSON.stringify(await res.json()).slice(0, 300)}`)
console.log('refs/heads/main ✓ 已更新')
