/* CNB Release 发布（v4.6.6）：令牌从 Git Credential Manager 取，绝不打印。
   用法：node tools/_cnb-release.cjs <owner/repo> <tag> <title> <notesFile> <asset...>
   幂等：同名 Release 已存在则复用；同名同大小附件跳过。 */
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const GIT = 'D:\\android-tools\\git\\cmd\\git.exe'
const API = 'https://api.cnb.cool'

function token() {
  const out = execFileSync(GIT, ['credential', 'fill'], {
    input: 'protocol=https\nhost=cnb.cool\n\n',
    encoding: 'utf8',
  })
  const line = out.split('\n').find((l) => l.startsWith('password='))
  if (!line) throw new Error('no credential for cnb.cool')
  return line.slice('password='.length).trim()
}

const [repo, tag, title, notesFile, ...assets] = process.argv.slice(2)
if (!repo || !tag) {
  console.error('usage: node _cnb-release.cjs <owner/repo> <tag> <title> <notesFile> <asset...>')
  process.exit(2)
}
const TOKEN = token()
const headers = { Authorization: 'Bearer ' + TOKEN, Accept: 'application/json' }

async function j(method, url, body) {
  const h = body === undefined
    ? headers
    : Object.assign({}, headers, { 'Content-Type': 'application/json' })
  const res = await fetch(API + url, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = text }
  return { status: res.status, data }
}

;(async () => {
  /* 1. 取/建 Release */
  let rel = await j('GET', `/${repo}/-/releases/tags/${encodeURIComponent(tag)}`)
  if (rel.status === 404) {
    const body = fs.existsSync(notesFile) ? fs.readFileSync(notesFile, 'utf8') : ''
    const created = await j('POST', `/${repo}/-/releases`, {
      tag_name: tag,
      name: title,
      body,
      target_commitish: 'main',
      prerelease: false,
      draft: false,
      make_latest: 'true',
    })
    if (created.status >= 300) {
      console.error('create release failed', created.status, JSON.stringify(created.data).slice(0, 400))
      process.exit(1)
    }
    rel = { status: 200, data: created.data }
    console.log('created release', tag)
  } else if (rel.status >= 300) {
    console.error('get release failed', rel.status, JSON.stringify(rel.data).slice(0, 300))
    process.exit(1)
  } else {
    console.log('release exists', tag)
  }

  const relId = rel.data && (rel.data.id || (rel.data.release && rel.data.release.id))
  if (!relId) {
    console.error('no release id in response')
    process.exit(1)
  }
  const existing = new Set(
    ((rel.data.assets || rel.data.release?.assets || []) || []).map((a) => a.name || a.asset_name),
  )

  /* 2. 逐个附件上传 */
  for (const a of assets) {
    const name = path.basename(a)
    const size = fs.statSync(a).size
    if (existing.has(name)) {
      console.log('skip (exists)', name)
      continue
    }
    const urlRes = await j('POST', `/${repo}/-/releases/${relId}/asset-upload-url`, {
      asset_name: name,
      size,
      overwrite: true,
      ttl: 0,
    })
    if (urlRes.status >= 300) {
      console.error('upload-url failed', name, urlRes.status, JSON.stringify(urlRes.data).slice(0, 300))
      process.exit(1)
    }
    const d = urlRes.data || {}
    const putUrl = d.upload_url || d.url || (d.data && d.data.upload_url)
    const verifyUrl = d.verify_url || (d.data && d.data.verify_url) || ''
    if (!putUrl) {
      console.error('no upload_url for', name, JSON.stringify(d).slice(0, 300))
      process.exit(1)
    }
    const buf = fs.readFileSync(a)
    const put = await fetch(putUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: buf,
    })
    if (put.status >= 300) {
      console.error('PUT failed', name, put.status, (await put.text()).slice(0, 200))
      process.exit(1)
    }
    if (verifyUrl) {
      /* verify_url 已含 ?ttl=0；必须保留 /<owner>/<repo> 前缀，只取 path+search */
      const u = new URL(String(verifyUrl))
      const v = await j('POST', u.pathname + u.search)
      if (v.status >= 300) {
        console.error('verify failed', name, v.status, JSON.stringify(v.data).slice(0, 300))
        process.exit(1)
      }
    }
    console.log('uploaded', name, (size / 1048576).toFixed(2) + 'MB')
  }

  /* 3. 回读核对 */
  const after = await j('GET', `/${repo}/-/releases/tags/${encodeURIComponent(tag)}`)
  const list = (after.data && (after.data.assets || after.data.release?.assets)) || []
  console.log('--- release assets ---')
  for (const a of list) console.log('-', a.name || a.asset_name, a.size)
  console.log('page: https://cnb.cool/' + repo + '/-/releases/tag/' + tag)
})().catch((e) => {
  console.error('FATAL', e && e.message ? e.message : String(e))
  process.exit(1)
})
