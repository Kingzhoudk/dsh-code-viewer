/**
 * Offline self-test for dsh-code-viewer.
 *
 *   node scripts/selftest.mjs
 *
 * Covers the workspace search / file-index / replace helpers and their HTTP
 * dispatch (no DSH host needed), then evaluates the browser bundle with a stub
 * module loader to prove it still parses and exports `apply`.
 *
 * No dependencies, no network, temporary fixtures only.
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

import { apply, handle, ignoredPathsIn, indexWorkspaceFiles, readStatusTree, replaceWorkspace, searchWorkspace } from '../index.js'

let failed = 0
let passed = 0

/** Run one async assertion block and keep going after a failure. */
async function test(name, body) {
  try {
    await body()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error instanceof Error ? error.stack : error)
  }
}

/** Build one throwaway workspace with text, binary, large and ignored files. */
async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'codeide-selftest-'))
  await mkdir(join(root, 'src'), { recursive: true })
  await mkdir(join(root, 'docs'), { recursive: true })
  await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true })
  await mkdir(join(root, '.git'), { recursive: true })
  await writeFile(join(root, 'a.txt'), 'alpha beta\nalpha again\nGamma\n')
  await writeFile(join(root, 'src', 'b.js'), 'const alpha = 1\n// alpha two\nnone\n')
  await writeFile(join(root, 'docs', 'readme.md'), 'Beta alpha\n')
  await writeFile(join(root, 'node_modules', 'pkg', 'x.js'), 'alpha\n')
  await writeFile(join(root, '.git', 'config'), 'alpha\n')
  await writeFile(join(root, 'bin.dat'), Buffer.concat([Buffer.from([0x61, 0x6c, 0x70, 0x68, 0x61, 0x00]), Buffer.from('alpha')]))
  await writeFile(join(root, 'big.txt'), `${'x'.repeat(2 * 1024 * 1024 + 16)}\nalpha\n`)
  await writeFile(join(root, 'empty.txt'), '')
  return root
}

/** A minimal fake ServerResponse collecting the JSON body. */
function fakeResponse() {
  return {
    statusCode: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers },
    setHeader(name, value) { this.headers = { ...this.headers, [name]: value } },
    end(text = '') { this.body = text },
  }
}

/** A minimal fake IncomingMessage; `body` is serialized as the request stream. */
function fakeRequest(url, method = 'GET', body = undefined) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    url,
    method,
    headers: { host: 'localhost' },
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
  }
}

/** A connection stub that admits every request, like an authenticated page. */
const admitted = { requestRejection: () => undefined }

/** Dispatch one request through the real handler and decode its JSON answer. */
async function dispatch(url, method = 'GET', body = undefined, connection = admitted) {
  const res = fakeResponse()
  await handle(fakeRequest(url, method, body), res, connection)
  return { status: res.statusCode, body: res.body === '' ? null : JSON.parse(res.body) }
}

/** Total matches across a search response. */
function matchCount(result) {
  return result.files.reduce((sum, file) => sum + file.matches.length, 0)
}

/** Sorted relative paths of a search response. */
function searchedPaths(result) {
  return result.files.map((file) => file.path).sort()
}

const base = await makeFixture()
const replaceRoot = await makeFixture()

try {
  await test('search: literal query finds matches and skips ignored, binary and large files', async () => {
    const result = await searchWorkspace(base, { query: 'alpha' })
    assert.equal(result.totalMatches, 5)
    assert.equal(matchCount(result), 5)
    assert.deepEqual(searchedPaths(result), ['a.txt', 'docs/readme.md', 'src/b.js'])
    assert.equal(result.truncated, false)
    for (const file of result.files) {
      for (const match of file.matches) {
        assert.ok(match.line >= 1)
        assert.ok(match.column >= 1)
        assert.ok(match.text.includes('alpha'))
      }
    }
  })

  await test('search: case sensitivity and whole-word flags', async () => {
    const insensitive = await searchWorkspace(base, { query: 'ALPHA' })
    assert.equal(insensitive.totalMatches, 5)
    const sensitive = await searchWorkspace(base, { query: 'ALPHA', caseSensitive: true })
    assert.equal(sensitive.totalMatches, 0)
    const wordMiss = await searchWorkspace(base, { query: 'alph', wholeWord: true })
    assert.equal(wordMiss.totalMatches, 0)
    const wordHit = await searchWorkspace(base, { query: 'alpha', wholeWord: true })
    assert.equal(wordHit.totalMatches, 5)
  })

  await test('search: regex mode', async () => {
    const result = await searchWorkspace(base, { query: 'alp.a', regex: true })
    assert.equal(result.totalMatches, 5)
    await assert.rejects(() => searchWorkspace(base, { query: '(', regex: true }), /invalid regular expression/u)
  })

  await test('search: include glob narrows the file set', async () => {
    const jsOnly = await searchWorkspace(base, { query: 'alpha', includeGlobs: ['src/**'], includeMatchers: [/^src\/.*$/u] })
    assert.deepEqual(searchedPaths(jsOnly), ['src/b.js'])
    assert.equal(jsOnly.totalMatches, 2)
  })

  await test('search: Node fallback returns the same answer as rg', async () => {
    const result = await searchWorkspace(base, { query: 'alpha', forceNode: true })
    assert.equal(result.engine, 'node')
    assert.equal(result.totalMatches, 5)
    assert.deepEqual(searchedPaths(result), ['a.txt', 'docs/readme.md', 'src/b.js'])
  })

  await test('search: max truncates and says so', async () => {
    const result = await searchWorkspace(base, { query: 'alpha', max: 2 })
    assert.equal(result.totalMatches, 2)
    assert.equal(result.truncated, true)
  })

  await test('files: index lists workspace files and skips ignored directories', async () => {
    const result = await indexWorkspaceFiles(base, { max: 100 })
    assert.deepEqual(result.files, ['a.txt', 'big.txt', 'bin.dat', 'docs/readme.md', 'empty.txt', 'src/b.js'])
    assert.equal(result.truncated, false)
    const node = await indexWorkspaceFiles(base, { max: 100, forceNode: true })
    assert.deepEqual(node.files, result.files)
  })

  await test('files: index truncates at max', async () => {
    const result = await indexWorkspaceFiles(base, { max: 2 })
    assert.equal(result.files.length, 2)
    assert.equal(result.truncated, true)
  })

  await test('replace: replaces every occurrence and reports counts', async () => {
    const result = await replaceWorkspace(replaceRoot, { query: 'alpha', replacement: 'ALPHA' })
    assert.equal(result.totalReplacements, 5)
    assert.deepEqual(result.changed.map((file) => file.rel).sort(), ['a.txt', 'docs/readme.md', 'src/b.js'])
    assert.ok(result.changed.every((file) => file.count > 0))
    const a = await readFile(join(replaceRoot, 'a.txt'), 'utf8')
    assert.equal(a, 'ALPHA beta\nALPHA again\nGamma\n')
    const ignored = await readFile(join(replaceRoot, 'node_modules', 'pkg', 'x.js'), 'utf8')
    assert.equal(ignored, 'alpha\n')
    const git = await readFile(join(replaceRoot, '.git', 'config'), 'utf8')
    assert.equal(git, 'alpha\n')
  })

  await test('replace: a single file is scoped correctly', async () => {
    const result = await replaceWorkspace(replaceRoot, { query: 'ALPHA', replacement: 'alpha', file: 'a.txt' })
    assert.equal(result.totalReplacements, 2)
    assert.deepEqual(result.changed, [{ rel: 'a.txt', count: 2 }])
    assert.equal(await readFile(join(replaceRoot, 'a.txt'), 'utf8'), 'alpha beta\nalpha again\nGamma\n')
  })

  await test('replace: binary, large and missing targets are skipped with reasons', async () => {
    const binary = await replaceWorkspace(replaceRoot, { query: 'alpha', replacement: 'x', file: 'bin.dat' })
    assert.deepEqual(binary.skipped, [{ rel: 'bin.dat', reason: 'binary' }])
    const large = await replaceWorkspace(replaceRoot, { query: 'alpha', replacement: 'x', file: 'big.txt' })
    assert.deepEqual(large.skipped.map((entry) => entry.reason), ['large'])
    const missing = await replaceWorkspace(replaceRoot, { query: 'alpha', replacement: 'x', file: 'nope.txt' })
    assert.deepEqual(missing.skipped.map((entry) => entry.reason), ['not-found'])
  })

  await test('dispatch: /search, /files and POST /replace answer JSON', async () => {
    const search = await dispatch(`/plugins/code-viewer/search?path=${encodeURIComponent(base)}&q=alpha`)
    assert.equal(search.status, 200)
    assert.equal(search.body.totalMatches, 5)
    const files = await dispatch(`/plugins/code-viewer/files?path=${encodeURIComponent(base)}&max=10`)
    assert.equal(files.status, 200)
    assert.ok(Array.isArray(files.body.files))
    const replaced = await dispatch(
      `/plugins/code-viewer/replace?path=${encodeURIComponent(replaceRoot)}`,
      'POST',
      { q: 'Gamma', replacement: 'delta' },
    )
    assert.equal(replaced.status, 200)
    assert.equal(replaced.body.totalReplacements, 1)
  })

  await test('git: only ignored directories and files are reported', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'codeide-git-'))
    const plain = await mkdtemp(join(tmpdir(), 'codeide-plain-'))
    try {
      execFileSync('git', ['init', '-q', '.'], { cwd: repo })
      await mkdir(join(repo, 'ignored-dir', 'nested'), { recursive: true })
      await mkdir(join(repo, 'kept-dir'), { recursive: true })
      await mkdir(join(repo, 'untracked-dir'), { recursive: true })
      await writeFile(join(repo, '.gitignore'), 'ignored-dir/\nignored.log\n')
      await writeFile(join(repo, 'ignored-dir', 'a.txt'), 'x\n')
      await writeFile(join(repo, 'ignored-dir', 'nested', 'b.txt'), 'x\n')
      await writeFile(join(repo, 'kept-dir', 'c.txt'), 'x\n')
      await writeFile(join(repo, 'ignored.log'), 'log\n')
      await writeFile(join(repo, 'untracked-dir', 'd.txt'), 'x\n')
      execFileSync('git', ['add', '.gitignore', 'kept-dir/c.txt'], { cwd: repo })

      const result = await ignoredPathsIn(repo)
      assert.equal(result.ok, true)
      assert.deepEqual(result.dirs, ['ignored-dir'])
      assert.deepEqual(result.files, ['ignored.log'])

      const sub = await ignoredPathsIn(join(repo, 'kept-dir'))
      assert.equal(sub.ok, true)
      assert.deepEqual(sub.dirs, [])
      assert.deepEqual(sub.files, [])

      const routed = await dispatch(`/plugins/code-viewer/ignoredPaths?path=${encodeURIComponent(repo)}`)
      assert.equal(routed.status, 200)
      assert.deepEqual(routed.body.dirs, ['ignored-dir'])
      assert.deepEqual(routed.body.files, ['ignored.log'])

      const absent = await dispatch(`/plugins/code-viewer/ignoredPaths?path=${encodeURIComponent(plain)}`)
      assert.equal(absent.status, 200)
      assert.equal(absent.body.ok, false)
      assert.equal(absent.body.repo, false)
    } finally {
      await rm(repo, { recursive: true, force: true })
      await rm(plain, { recursive: true, force: true })
    }
  })

  await test('git: status and ignored paths work for repository roots and subdirectories', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'codeide-tree-'))
    try {
      const setup = ['init', '-q', '.']
      execFileSync('git', setup, { cwd: repo })
      execFileSync('git', ['config', 'user.email', 'a@b.c'], { cwd: repo })
      execFileSync('git', ['config', 'user.name', 'a'], { cwd: repo })
      await mkdir(join(repo, 'src', 'sub', 'ignored-dir'), { recursive: true })
      await writeFile(join(repo, 'src', 'sub', '.gitignore'), '*.log\nignored-dir/\n')
      await writeFile(join(repo, 'top.txt'), 'top\n')
      await writeFile(join(repo, 'src', 'b.txt'), 'b\n')
      await writeFile(join(repo, 'src', 'sub', 'a.txt'), 'a\n')
      await writeFile(join(repo, '中文 目录.txt'), 'cn\n')
      await writeFile(join(repo, 'src', 'sub', 'ignored.log'), 'log\n')
      await writeFile(join(repo, 'src', 'sub', 'ignored-dir', 'x.txt'), 'x\n')
      execFileSync('git', ['add', '-A'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo })
      await writeFile(join(repo, 'top.txt'), 'top2\n')
      await writeFile(join(repo, 'src', 'b.txt'), 'b2\n')
      await writeFile(join(repo, 'src', 'sub', 'a.txt'), 'a2\n')
      await writeFile(join(repo, '中文 目录.txt'), 'cn2\n')
      await writeFile(join(repo, 'src', 'sub', 'new.txt'), 'new\n')

      const rootStatus = await dispatch(`/plugins/code-viewer/status?path=${encodeURIComponent(repo)}`)
      assert.equal(rootStatus.status, 200)
      assert.deepEqual(rootStatus.body.files.map((file) => file.path).sort(), [
        'src/b.txt', 'src/sub/a.txt', 'src/sub/new.txt', 'top.txt', '中文 目录.txt',
      ])

      const subPath = join(repo, 'src', 'sub')
      const subStatus = await dispatch(`/plugins/code-viewer/status?path=${encodeURIComponent(subPath)}`)
      assert.equal(subStatus.status, 200)
      assert.deepEqual(subStatus.body.files, [
        { path: 'a.txt', status: ' M' },
        { path: 'new.txt', status: '??' },
      ])

      const rootIgnored = await dispatch(`/plugins/code-viewer/ignoredPaths?path=${encodeURIComponent(repo)}`)
      assert.equal(rootIgnored.status, 200)
      assert.deepEqual(rootIgnored.body, {
        ok: true, repo: true, dirs: ['src/sub/ignored-dir'], files: ['src/sub/ignored.log'],
      })
      const subIgnored = await dispatch(`/plugins/code-viewer/ignoredPaths?path=${encodeURIComponent(subPath)}`)
      assert.equal(subIgnored.status, 200)
      assert.deepEqual(subIgnored.body, {
        ok: true, repo: true, dirs: ['ignored-dir'], files: ['ignored.log'],
      })

      // The long-name spelling of the same directory must give the same answer
      // (mkdtemp under Windows tmpdir often hands back the 8.3 short spelling).
      const longRepo = await realpath(repo)
      const subLong = join(longRepo, 'src', 'sub')
      assert.deepEqual((await readStatusTree(subLong)).map((file) => file.path), ['a.txt', 'new.txt'])
      assert.deepEqual(await ignoredPathsIn(subLong), {
        ok: true, repo: true, dirs: ['ignored-dir'], files: ['ignored.log'],
      })
      assert.equal((await ignoredPathsIn(longRepo)).ok, true)

      if (process.platform === 'win32') {
        // Forward slashes, a lowercase drive letter and different folder case
        // are all the same Windows directory.
        const alias = longRepo.replace(/\\/gu, '/').replace(/^[A-Z]:/u, (drive) => drive.toLowerCase())
        const aliasStatus = await dispatch(`/plugins/code-viewer/status?path=${encodeURIComponent(alias)}`)
        assert.equal(aliasStatus.status, 200)
        assert.deepEqual(aliasStatus.body.files.map((file) => file.path).sort(), rootStatus.body.files.map((file) => file.path).sort())
        const aliasIgnored = await dispatch(`/plugins/code-viewer/ignoredPaths?path=${encodeURIComponent(`${alias}/SRC/Sub`)}`)
        assert.equal(aliasIgnored.status, 200)
        assert.deepEqual(aliasIgnored.body, {
          ok: true, repo: true, dirs: ['ignored-dir'], files: ['ignored.log'],
        })
      }
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  await test('git: commit file lists and patch headers keep Chinese and space-bearing paths', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'codeide-commit-'))
    try {
      execFileSync('git', ['init', '-q', '.'], { cwd: repo })
      execFileSync('git', ['config', 'user.email', 'a@b.c'], { cwd: repo })
      execFileSync('git', ['config', 'user.name', 'a'], { cwd: repo })
      await mkdir(join(repo, '中文 目录'), { recursive: true })
      await mkdir(join(repo, 'dir b'), { recursive: true })
      const paths = ['中文 目录/说明 文件.txt', 'dir b/x.txt', 'plain.txt']
      for (const path of paths) await writeFile(join(repo, path), 'one\n')
      execFileSync('git', ['add', '-A'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', '中文提交'], { cwd: repo })
      for (const path of paths) await writeFile(join(repo, path), 'one\ntwo\n')
      execFileSync('git', ['add', '-A'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', '中文修改'], { cwd: repo })

      const log = await dispatch(`/plugins/code-viewer/log?path=${encodeURIComponent(repo)}&limit=5`)
      assert.equal(log.status, 200)
      assert.equal(log.body.commits[0].subject, '中文修改')
      const commit = await dispatch(`/plugins/code-viewer/commit?path=${encodeURIComponent(repo)}&hash=${log.body.commits[0].hash}`)
      assert.equal(commit.status, 200)
      assert.deepEqual(commit.body.files.map((file) => file.path).sort(), [...paths].sort())
      for (const file of commit.body.files) {
        assert.equal(file.additions, 1)
        assert.ok(commit.body.patch.includes(`diff --git a/${file.path} b/${file.path}\n`), `patch header for ${file.path}`)
        assert.ok(commit.body.patch.includes(`+++ b/${file.path}\n`) || commit.body.patch.includes(`+++ b/${file.path}\t\n`),
          `patch +++ line for ${file.path}`)
      }
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  await test('dispatch: bad input is a 4xx, not a 500', async () => {
    const badRegex = await dispatch(`/plugins/code-viewer/search?path=${encodeURIComponent(base)}&q=%28&regex=1`)
    assert.equal(badRegex.status, 400)
    const missingQuery = await dispatch(`/plugins/code-viewer/search?path=${encodeURIComponent(base)}`)
    assert.equal(missingQuery.status, 400)
    const escape = await dispatch(`/plugins/code-viewer/search?path=${encodeURIComponent(base)}&q=alpha&include=${encodeURIComponent('../etc')}`)
    assert.equal(escape.status, 400)
  })

  await test('dispatch: the connection fence runs first and its status is the answer', async () => {
    let calls = 0
    const refusing = {
      requestRejection(request) {
        calls += 1
        assert.equal(request.headers.host, 'localhost')
        return 403
      },
    }
    const read = await dispatch(`/plugins/code-viewer/search?path=${encodeURIComponent(base)}&q=alpha`, 'GET', undefined, refusing)
    assert.equal(read.status, 403)
    assert.equal(read.body, null)
    // A method the route does not serve is still refused by the fence, not by 405.
    const post = await dispatch(`/plugins/code-viewer/search?path=${encodeURIComponent(base)}`, 'POST', {}, refusing)
    assert.equal(post.status, 403)
    // An unauthenticated request (401) is answered the same way.
    const unauthenticated = await dispatch('/plugins/code-viewer/files', 'GET', undefined, { requestRejection: () => 401 })
    assert.equal(unauthenticated.status, 401)
    assert.equal(calls, 2)
  })

  await test('dispatch: no connection service refuses instead of serving the surface', async () => {
    const res = fakeResponse()
    await handle(fakeRequest(`/plugins/code-viewer/search?path=${encodeURIComponent(base)}&q=alpha`), res, undefined)
    assert.equal(res.statusCode, 401)
    assert.deepEqual(JSON.parse(res.body), { error: 'connection service unavailable' })
  })

  await test('route handler: falls back to web-server admission when connection has no requestRejection', async () => {
    const routes = []
    const pluginCtx = {
      effect: (fn) => fn(),
      webServer: { register: (route) => { routes.push(route); return () => {} } },
      get: (key) => (key === 'connection' ? {} : undefined),
    }
    apply(pluginCtx)
    assert.equal(routes.length, 1)
    const res = fakeResponse()
    const req = fakeRequest('/plugins/code-viewer/nope')
    routes[0].handler(req, res)
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(res.statusCode, 404)
    assert.deepEqual(JSON.parse(res.body), { error: 'unknown endpoint' })
  })

  await test('client bundle: evaluates with a stub loader and exports apply', async () => {
    const code = await readFile(new URL('../client.js', import.meta.url), 'utf8')
    const loaded = []
    const previousWindow = globalThis.window
    globalThis.window = { __ModuleLoader__: { load: (entry) => { loaded.push(entry) } } }
    try {
      vm.runInThisContext(code, { filename: 'client.js' })
      assert.equal(loaded.length, 1)
      const stub = {
        createElement: () => null,
        useCallback: (fn) => fn,
        useEffect: () => undefined,
        useMemo: (fn) => fn(),
        useRef: (value) => ({ current: value }),
        useState: (value) => [value, () => undefined],
      }
      const exported = loaded[0].factory((id) => {
        if (id === 'react') return stub
        throw new Error(`unexpected require: ${id}`)
      })
      assert.equal(typeof exported.apply, 'function')
      for (const service of ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'shortcuts', 'sessions', 'remote']) {
        assert.ok(exported.inject.includes(service), `inject is missing ${service}`)
      }
      assert.ok(exported.inject.includes('remote:workspaceFiles'),
        'inject must use the colon associated-service key for workspaceFiles')
      const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
      assert.ok(manifest.dsh.client.external.includes('@deepseek-ai/dsh-client-ui-sidebar-terminal/client'),
        'client external must declare the shipped sidebar terminal UI')
    } finally {
      globalThis.window = previousWindow
    }
  })

  await test('client panel: renders editor, search and palette states with stub hooks', async () => {
    const code = await readFile(new URL('../client.js', import.meta.url), 'utf8')
    const loaded = []
    const previousWindow = globalThis.window
    const previousDocument = globalThis.document
    let script = []
    let cursor = 0
    const stub = {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useCallback: (fn) => fn,
      useEffect: () => undefined,
      useMemo: (fn) => fn(),
      useRef: (value) => ({ current: value }),
      useState: (value) => [cursor < script.length ? script[cursor++] : value, () => undefined],
    }
    globalThis.window = {
      __ModuleLoader__: { load: (entry) => { loaded.push(entry) } },
      confirm: () => true,
      addEventListener() {},
      removeEventListener() {},
    }
    globalThis.document = {
      activeElement: null,
      body: { classList: {}, style: {} },
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
      head: { appendChild() {} },
      addEventListener() {},
      removeEventListener() {},
    }
    try {
      vm.runInThisContext(code, { filename: 'client.js' })
      let Panel = null
      // The built-in ui-code-viewer already owns `codeViewer`; a duplicate
      // namespace+locale registration must fail here just as it does live.
      const localePairs = new Set(['codeViewer:en', 'codeViewer:zh'])
      const pluginCtx = {
        effect(fn) { fn() },
        locale: {
          register(ns, lang) {
            const pair = `${ns}:${lang}`
            if (localePairs.has(pair)) throw new Error(`locale namespace "${ns}" already has locale "${lang}"`)
            localePairs.add(pair)
            return () => { localePairs.delete(pair) }
          },
          bind: () => (key) => key,
        },
        sidebarRightTabs: { register() {} },
        slots: {
          inject: (name, fn) => fn(),
          register: (spec, component) => { Panel = component; return () => {} },
        },
        shortcuts: { platform: 'windows', register() {} },
        sidebarRight: {
          commandTarget: () => undefined,
          openTabs: { getSnapshot: () => [] },
          openTabFromTarget() {},
          isExpanded: () => true,
          toggleExpanded() {},
          focus() {},
        },
        sessions: {},
        remote: { workspaceFiles: {} },
      }
      loaded[0].factory((id) => {
        if (id === 'react') return stub
        if (id === '@deepseek-ai/dsh-client-ui-sidebar-terminal/client') return { apply() {}, inject: ['slots', 'webTerminals'] }
        throw new Error(`unexpected require: ${id}`)
      }).apply(pluginCtx)
      assert.equal(typeof Panel, 'function')
      assert.ok(localePairs.has('codeIde:en') && localePairs.has('codeIde:zh'),
        'the plugin registers its own codeIde locale namespace without colliding with the built-in codeViewer')
      const props = {
        t: (key) => key,
        sessionId: 's1',
        useSessions: (selector) => selector({ byId: { s1: { cwd: '/w' } } }),
        useTabInfo: () => ({ tab: { id: 'tab-1' } }),
        inputActions: {},
      }
      const tab = { id: 1, path: 'src/a.js', name: 'a.js', snapshot: {} }
      const doc = { status: 'ready', path: 'src/a.js', text: 'const a = 1\n', lines: 2, eof: true, bytes: 12 }
      const search = {
        status: 'ready', query: 'alpha', replacement: 'x', regex: false, caseSensitive: false, word: false,
        include: '', files: [{ path: 'a.txt', matches: [{ line: 1, column: 1, text: 'alpha beta' }] }],
        totalMatches: 1, truncated: false, engine: 'rg', error: null, report: null, replacing: false, ranQuery: 'alpha',
      }
      const baseStates = [
        'files', null, { '': true }, {}, { status: 'idle' }, { status: 'idle' }, { status: 'idle' },
        { status: 'idle' }, null, [], null, false, 'render', true, 0, true, 260, 200, true, null,
        false, '', null, 'idle', null, null, null, {}, false, [], null, search, null,
        { status: 'ready', cwd: '/w', files: ['a.txt', 'src/a.js'], truncated: false, error: null },
      ]
      const render = (states, renderProps = props) => {
        script = states
        cursor = 0
        const tree = Panel(renderProps)
        assert.equal(tree.props.className, 'dcv-root')
        return tree
      }
      const countClass = (node, needle) => {
        if (node === null || typeof node !== 'object') return 0
        if (Array.isArray(node)) return node.reduce((sum, child) => sum + countClass(child, needle), 0)
        const className = node.props === undefined || node.props === null ? undefined : node.props.className
        const own = typeof className === 'string' && className.includes(needle) ? 1 : 0
        return own + countClass(node.children, needle)
      }
      render(baseStates)
      const editorStates = [...baseStates]
      editorStates[1] = { path: 'src/a.js', name: 'a.js' }
      editorStates[4] = doc
      editorStates[21] = 'const a = 1\n'
      editorStates[22] = 1
      editorStates[29] = [tab]
      editorStates[30] = 1
      render(editorStates)
      const searchStates = [...baseStates]
      searchStates[0] = 'search'
      render(searchStates)
      const paletteStates = [...editorStates]
      paletteStates[32] = { mode: 'files', query: 'a', index: 0 }
      render(paletteStates)
      const previewStates = [...editorStates]
      previewStates[29] = [{ ...tab, preview: true }]
      render(previewStates)
      const tabMenuStates = [...editorStates]
      tabMenuStates[25] = { x: 12, y: 12, kind: 'tab', id: 1 }
      render(tabMenuStates)
      const commandStates = [...baseStates]
      commandStates[32] = { mode: 'commands', query: 'save', index: 0 }
      commandStates[33] = { status: 'idle', cwd: null, files: [], truncated: false, error: null }
      render(commandStates)
      const dirStates = [...baseStates, { cwd: '/w', ok: true, dirs: new Set(['node_modules']), files: new Set(['debug.log']) }]
      dirStates[3] = {
        '': {
          status: 'ready', truncated: false,
          entries: [
            { name: 'node_modules', type: 'directory' },
            { name: 'src', type: 'directory' },
            { name: 'debug.log', type: 'file' },
          ],
        },
      }
      dirStates[11] = true
      const dirTree = render(dirStates)
      assert.equal(countClass(dirTree, 'is-git-ignored'), 2)

      const collect = (node, predicate, out = []) => {
        if (node === null || node === undefined || typeof node !== 'object') return out
        if (Array.isArray(node)) { for (const child of node) collect(child, predicate, out); return out }
        if (predicate(node)) out.push(node)
        collect(node.children, predicate, out)
        return out
      }
      const rowElements = (tree) => collect(tree, node => typeof node.props?.className === 'string'
        && node.props.className.split(' ').includes('dcv-row'))
      const treeStates = [...baseStates]
      treeStates[2] = { '': true, src: true }
      treeStates[3] = {
        '': {
          status: 'ready', truncated: false,
          entries: [{ name: 'src', type: 'directory' }, { name: 'a.txt', type: 'file' }],
        },
        src: {
          status: 'ready', truncated: false,
          entries: [{ name: 'a.js', type: 'file' }, { name: 'z.js', type: 'file' }],
        },
      }

      // New entries edit in place inside their folder, not in a strip above the tree.
      const newStates = [...treeStates]
      newStates[26] = { mode: 'new-file', parent: 'src', value: '', isDir: false }
      const newRows = rowElements(render(newStates))
      const newInlineIndex = newRows.findIndex(row => row.props.className.includes('dcv-inlineRow'))
      assert.ok(newInlineIndex > 0, 'new-entry field is inside the tree')
      assert.ok(newRows[newInlineIndex - 1].props.className.includes('dcv-dir'), 'new-entry field follows its folder row')
      assert.equal(newRows[newInlineIndex].props.style.paddingLeft, 18 + 12, 'new file aligns under src')
      assert.equal(newRows[newInlineIndex].children.includes(null), true)

      // Rename replaces the entry row at the same depth.
      const renameStates = [...treeStates]
      renameStates[26] = { mode: 'rename', parent: 'src', from: 'src/a.js', value: 'a.js', isDir: false }
      const renameRows = rowElements(render(renameStates))
      const renameInlineIndex = renameRows.findIndex(row => row.props.className.includes('dcv-inlineRow'))
      assert.ok(renameInlineIndex > 0, 'rename field is inside the tree')
      assert.ok(renameRows[renameInlineIndex - 1].props.className.includes('dcv-dir'), 'rename field sits after its folder row')
      assert.equal(renameRows[renameInlineIndex].props.style.paddingLeft, 18 + 12, 'rename aligns with sibling files')
      assert.equal(renameRows.filter(row => row.props.className.includes('dcv-file') && !row.props.className.includes('dcv-inlineRow')).length, 2,
        'a.js is replaced in place, not duplicated')

      // Directory references use the composer's folder grammar and chip appearance.
      let captured = null
      pluginCtx.sessions.binding = () => ({
        ctx: {
          get: () => undefined,
          bail: (_ctx, _event, request) => { captured = request; return true },
        },
      })
      props.inputActions = { captureInsertion: () => ({ from: 0, to: 0 }), insertText: () => true }
      const menuFor = (path) => {
        const menuStates = [...baseStates]
        menuStates[25] = { x: 12, y: 12, kind: 'dir', path }
        const menuTree = render(menuStates)
        const item = collect(menuTree, node => node.props?.role === 'menuitem'
          && node.children?.[0]?.children?.[0] === 'menu.reference')[0]
        assert.ok(item, 'directory menu has a reference item')
        item.props.onClick()
        return captured.reference
      }
      assert.deepEqual(menuFor('src'), {
        source: 'reference', ref: '@src/', label: 'src/', appearance: 'folder', clipboardText: '@src/',
      })
      assert.deepEqual(menuFor('a b'), {
        source: 'reference', ref: '@"a b/"', label: 'a b/', appearance: 'folder', clipboardText: '@"a b/"',
      })

      // DSH 0.3.0-rc.4 registers its terminal UI in a slot but exports only
      // apply/inject from the client entry. Without LazyTerminalBody the dock
      // must drive webTerminals itself instead of offering the unavailable notice.
      pluginCtx.get = (service) => (service === 'webTerminals' ? { view() {}, close() {} } : undefined)
      try {
        const dockTree = render([...baseStates])
        const dockNode = collect(dockTree, node => typeof node.type === 'function' && node.type.name === 'TerminalDock')[0]
        assert.ok(dockNode, 'the panel renders the command-line dock')
        const chosen = dockNode.type(dockNode.props)
        assert.equal(typeof chosen.type, 'function')
        assert.equal(chosen.type.name, 'LegacyTerminalDock', 'hosts without LazyTerminalBody use the bundled xterm/text dock')
        const fallbackTree = chosen.type(chosen.props)
        assert.equal(fallbackTree.props.className, 'dcv-term')
        assert.equal(fallbackTree.props['data-code-viewer-terminal'], 'idle')
        assert.ok(countClass(fallbackTree, 'dcv-termScreen') > 0, 'fallback dock renders the text terminal surface')
      } finally {
        delete pluginCtx.get
      }

      // Windows working directories: drive-letter path with backslashes.
      const winProps = {
        ...props,
        useSessions: (selector) => selector({ byId: { s1: { cwd: 'C:\\work\\repo' } } }),
      }
      const winStates = [...baseStates]
      winStates[3] = treeStates[3]
      const winTree = render(winStates, winProps)
      const paneTitle = collect(winTree, node => node.props?.className === 'dcv-paneTitle')[0]
      assert.equal(paneTitle.children[0], 'repo', 'the tree header shows only the last Windows folder name')

      // Copying an absolute path must not mix separators on Windows.
      const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
      const copied = []
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { clipboard: { writeText: async (text) => { copied.push(text) } } },
      })
      try {
        const fileMenuStates = [...winStates]
        fileMenuStates[25] = { x: 12, y: 12, kind: 'file', path: 'src/a.js' }
        const fileMenuTree = render(fileMenuStates, winProps)
        const copyAbs = collect(fileMenuTree, node => node.props?.role === 'menuitem'
          && node.children?.[0]?.children?.[0] === 'menu.copyAbsPath')[0]
        assert.ok(copyAbs, 'file menu has a copy-absolute-path item')
        copyAbs.props.onClick()
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(copied, ['C:\\work\\repo\\src\\a.js'])
      } finally {
        if (previousNavigator === undefined) delete globalThis.navigator
        else Object.defineProperty(globalThis, 'navigator', previousNavigator)
      }

      // Commit view: the patch header Git writes for a path with Chinese text
      // and spaces, and for a directory whose name contains " b/", must line
      // up with the file list so the split diff renders.
      const patch = [
        'diff --git a/中文 目录/说明 文件.txt b/中文 目录/说明 文件.txt',
        'index 0000001..0000002 100644',
        '--- a/中文 目录/说明 文件.txt\t',
        '+++ b/中文 目录/说明 文件.txt\t',
        '@@ -1 +1,2 @@',
        ' one',
        '+two',
        'diff --git a/dir b/x.txt b/dir b/x.txt',
        '--- a/dir b/x.txt\t',
        '+++ b/dir b/x.txt\t',
        '@@ -1 +1 @@',
        '-old',
        '+new',
        '',
      ].join('\n')
      const commitFiles = [
        { path: '中文 目录/说明 文件.txt', additions: 1, deletions: 0 },
        { path: 'dir b/x.txt', additions: 1, deletions: 1 },
      ]
      const commitData = {
        hash: 'abcdef0123456789', subject: 'update', author: 'a', email: 'a@b.c', date: 0, parents: [],
        files: commitFiles, patch, truncated: false,
      }
      const gitStates = [...baseStates]
      gitStates[0] = 'graph'
      gitStates[7] = { status: 'ready', hash: 'abcdef0123456789', data: commitData }
      const firstCommitTree = render(gitStates)
      assert.equal(countClass(firstCommitTree, 'dcv-splitTable'), 1, 'the Chinese/space file shows its split diff')
      const firstText = JSON.stringify(firstCommitTree)
      assert.ok(firstText.includes('"children":["two"]'), 'the diff rows carry the added line')
      assert.ok(firstText.includes('"children":["one"]'), 'the diff rows carry the context line')
      const secondStates = [...gitStates]
      secondStates[8] = 'dir b/x.txt'
      const secondCommitTree = render(secondStates)
      assert.equal(countClass(secondCommitTree, 'dcv-splitTable'), 1, 'a directory named "dir b" still selects its diff block')
      const secondText = JSON.stringify(secondCommitTree)
      assert.ok(secondText.includes('"children":["old"]') && secondText.includes('"children":["new"]'), 'the second file block is the one shown')
      assert.ok(!secondText.includes('"children":["two"]'), 'the first file block is not shown for the second file')
    } finally {
      globalThis.window = previousWindow
      globalThis.document = previousDocument
    }
  })

  // The replacement fixture must still be loadable after the tests above.
  await test('fixture: replacement did not corrupt file metadata', async () => {
    const info = await stat(join(replaceRoot, 'a.txt'))
    assert.ok(info.size > 0)
  })
} finally {
  await rm(base, { recursive: true, force: true })
  await rm(replaceRoot, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
