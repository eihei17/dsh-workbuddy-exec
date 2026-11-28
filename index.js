// workbuddy-exec: DSH tool plugin that runs one WorkBuddy (CodeBuddy CLI) turn.
// Plain ESM, no @deepseek-ai imports: the tool spec is passed to ctx.tools.register
// exactly as the host expects it (same shape dsh-connect-workbuddy uses).
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const name = 'workbuddy-exec'
export const inject = ['tools']

const CLI_CANDIDATES = [
  'D:\\codebuddy\\WorkBuddy\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy',
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
  path.join('C:\\', 'Program Files', 'WorkBuddy', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy'),
  '/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy',
  '/opt/WorkBuddy/resources/app.asar.unpacked/cli/bin/codebuddy',
]

function findCliBin() {
  if (process.env.WORKBUDDY_CLI_BIN) return process.env.WORKBUDDY_CLI_BIN
  for (const candidate of CLI_CANDIDATES) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate
    } catch {}
  }
  return ''
}

const VAULT_ROOT = process.env.WORKBUDDY_VAULT_ROOT
  || path.join(os.homedir(), '.dsh', 'workbuddy-vault')
const RUNS_DIR = process.env.WORKBUDDY_RUNS_DIR
  || path.join(os.homedir(), '.dsh', 'workbuddy-runs')
const EXPERTS_ROOT = path.join(os.homedir(), '.workbuddy', 'plugins', 'marketplaces', 'experts', 'plugins')
const CODEBUDDY_PROJECTS = path.join(os.homedir(), '.codebuddy', 'projects')
const MODES = ['read', 'write', 'plan']
const MODEL_CHOICES = [
  'auto',
  'hy4std',
  'hy4flash-free',
  'hy4flash',
  'deepseek-v4.1-flash',
  'glm-5.4',
  'glm-5.3',
  'glm-5.3-flash',
  'glm-5.2',
  'space-bunny',
  'minimax-m3.1-flash',
  'kimi-k3.1-pro',
  'kimi-k3-1',
  'kimi-k2.8-preview',
  'deepseek-v4-pro',
  'step-5-preview',
  'mimo-v2.6-pro',
]
let defaultModel = ''
const MAX_TIMEOUT_SEC = 1800
const MAX_TURNS = 100
const MAX_REPLY = 60000

function findNode() {
  if (process.env.WORKBUDDY_NODE) return { exe: process.env.WORKBUDDY_NODE, electron: false }
  const versions = path.join(os.homedir(), '.workbuddy', 'binaries', 'node', 'versions')
  try {
    const dirs = fs.readdirSync(versions).sort().reverse()
    for (const d of dirs) {
      const exe = path.join(versions, d, 'node.exe')
      if (fs.existsSync(exe)) return { exe, electron: false }
    }
  } catch {}
  // DSH host is Electron; ELECTRON_RUN_AS_NODE turns the same binary into node.
  return { exe: process.execPath, electron: true }
}

function readToken() {
  if (process.env.WORKBUDDY_AUTH_TOKEN) return process.env.WORKBUDDY_AUTH_TOKEN
  try {
    for (const region of fs.readdirSync(VAULT_ROOT)) {
      const dir = path.join(VAULT_ROOT, region)
      if (!fs.statSync(dir).isDirectory()) continue
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith('.json')) continue
        const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
        const token = parsed?.auth?.accessToken
        if (typeof token === 'string' && token.length > 0) return token
      }
    }
  } catch {}
  return ''
}

function resolveExpert(expert) {
  if (!expert) return { ok: true, dir: '', agent: '' }
  const dir = path.join(EXPERTS_ROOT, expert)
  const manifest = path.join(dir, '.codebuddy-plugin', 'plugin.json')
  if (!fs.existsSync(manifest)) return { ok: false, reason: `找不到专家 ${expert}（${manifest}）` }
  const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  const agent = typeof parsed.agentName === 'string' && parsed.agentName !== ''
    ? parsed.agentName
    : Array.isArray(parsed.agents) && typeof parsed.agents[0] === 'string'
      ? path.basename(parsed.agents[0], '.md')
      : expert
  return { ok: true, dir, agent }
}

function gitStatus(cwd) {
  try {
    const out = execFileSync('git', ['-C', cwd, 'status', '--porcelain=v1', '-z'], {
      encoding: 'utf8', timeout: 15000, windowsHide: true,
    })
    const map = new Map()
    const parts = out.split('\0')
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i]
      if (entry.length < 4) continue
      const code = entry.slice(0, 2)
      const file = entry.slice(3)
      map.set(file, code)
      if (code[0] === 'R' || code[0] === 'C') i++
    }
    return map
  } catch {
    return null
  }
}

function walkFiles(root, limit = 5000) {
  const out = new Map()
  let count = 0
  const skip = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next'])
  const visit = (dir, rel, depth) => {
    if (count >= limit || depth > 4) return
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (count >= limit) return
      const childRel = rel ? path.join(rel, entry.name) : entry.name
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (skip.has(entry.name)) continue
        visit(full, childRel, depth + 1)
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(full)
          out.set(childRel, { size: st.size, mtimeMs: st.mtimeMs })
          count++
        } catch {}
      }
    }
  }
  visit(root, '', 0)
  return out
}

function diffSnapshots(before, after) {
  if (before === null || after === null) return []
  const changes = []
  for (const [file, code] of after) {
    const old = before.get(file)
    if (old === undefined) changes.push({ path: file, status: code, kind: 'new' })
    else if (old !== code) changes.push({ path: file, status: code, kind: 'changed' })
  }
  for (const file of before.keys()) if (!after.has(file)) changes.push({ path: file, status: 'D', kind: 'deleted' })
  return changes
}

function diffMtimes(before, after, startedAt) {
  const changes = []
  for (const [file, st] of after) {
    const old = before.get(file)
    if (old === undefined) {
      if (st.mtimeMs >= startedAt - 3000) changes.push({ path: file, status: '??', kind: 'new', size: st.size })
    } else if (st.mtimeMs > old.mtimeMs && st.mtimeMs >= startedAt - 3000) {
      changes.push({ path: file, status: 'M', kind: 'changed', size: st.size })
    }
  }
  return changes
}

function findSessionLog(sessionId) {
  if (!sessionId) return ''
  const stack = [{ dir: CODEBUDDY_PROJECTS, depth: 0 }]
  while (stack.length > 0) {
    const { dir, depth } = stack.pop()
    if (depth > 3) continue
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { stack.push({ dir: full, depth: depth + 1 }); continue }
      if (entry.name === `${sessionId}.jsonl`) return full
    }
  }
  return ''
}

function readSessionAccounting(sessionId) {
  const file = findSessionLog(sessionId)
  if (!file) return { file: '', credit: null, model: '', usage: null }
  let credit = 0
  let model = ''
  let usage = null
  try {
    const text = fs.readFileSync(file, 'utf8')
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (row.type === 'message' && row.role === 'assistant') {
        const raw = row.providerData?.rawUsage
        if (raw && typeof raw.credit === 'number') credit += raw.credit
        if (!model && typeof row.providerData?.model === 'string') model = row.providerData.model
        if (raw) usage = raw
      }
    }
  } catch {}
  return { file, credit, model, usage }
}

function redact(text, token) {
  if (!token) return text
  return String(text).split(token).join('***')
}

function writeRunRecord(record) {
  try {
    fs.mkdirSync(RUNS_DIR, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const file = path.join(RUNS_DIR, `${stamp}-${record.session_id || 'nosession'}.json`)
    fs.writeFileSync(file, JSON.stringify(record, null, 2), 'utf8')
    fs.appendFileSync(path.join(RUNS_DIR, 'index.jsonl'), JSON.stringify({
      at: record.started_at, ok: record.ok, session_id: record.session_id, cwd: record.working_dir,
      model: record.model, tokens_in: record.tokens_in, tokens_out: record.tokens_out,
      credit: record.credit, elapsed_ms: record.elapsed_ms, changed: record.changed_files.length,
      file,
    }) + '\n', 'utf8')
    return file
  } catch {
    return ''
  }
}

function result(partial) {
  return {
    ok: partial.ok === true,
    reply: partial.reply ?? '',
    session_id: partial.session_id ?? '',
    model: partial.model ?? '',
    mode: partial.mode ?? 'read',
    permission_mode: partial.permission_mode ?? '',
    working_dir: partial.working_dir ?? '',
    elapsed_ms: partial.elapsed_ms ?? 0,
    num_turns: partial.num_turns ?? 0,
    tokens_in: partial.tokens_in ?? 0,
    tokens_out: partial.tokens_out ?? 0,
    cache_read_tokens: partial.cache_read_tokens ?? 0,
    credit: typeof partial.credit === 'number' ? partial.credit : -1,
    changed_files: partial.changed_files ?? [],
    tools: partial.tools ?? [],
    denied_tools: partial.denied_tools ?? [],
    run_record: partial.run_record ?? '',
    transcript: partial.transcript ?? '',
    command: partial.command ?? '',
    error: partial.error ?? '',
  }
}

export function runWorkBuddy(args, execution) {
  const startedAt = Date.now()
  const startedIso = new Date(startedAt).toISOString()
  const task = typeof args.task === 'string' ? args.task.trim() : ''
  if (task === '') return Promise.resolve(result({ ok: false, error: 'task 不能为空' }))

  const mode = typeof args.mode === 'string' ? args.mode : 'read'
  if (!MODES.includes(mode)) {
    return Promise.resolve(result({ ok: false, error: `mode 只能是 ${MODES.join(' / ')}` }))
  }
  const sessionCwd = execution?.agent?.session?.header?.cwd
  const requestedCwd = typeof args.cwd === 'string' && args.cwd.trim() !== '' ? args.cwd.trim() : ''
  const cwd = requestedCwd || (typeof sessionCwd === 'string' && sessionCwd !== '' ? sessionCwd : process.cwd())
  if (!path.isAbsolute(cwd) || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    return Promise.resolve(result({ ok: false, error: `cwd 不是已存在的绝对目录：${cwd}` }))
  }
  const timeoutSec = Math.max(10, Math.min(MAX_TIMEOUT_SEC, Number(args.timeout_secs) || 600))
  const maxTurns = Math.max(1, Math.min(MAX_TURNS, Number(args.max_turns) || 30))
  const model = (typeof args.model === 'string' ? args.model.trim() : '') || defaultModel
  const sessionId = typeof args.session_id === 'string' ? args.session_id.trim() : ''
  const expertId = typeof args.expert === 'string' ? args.expert.trim() : ''
  const permissionMode = mode === 'read' ? 'dontAsk' : mode === 'write' ? 'acceptEdits' : 'plan'

  const expert = resolveExpert(expertId)
  if (!expert.ok) return Promise.resolve(result({ ok: false, error: expert.reason }))

  const token = readToken()
  if (!token) return Promise.resolve(result({ ok: false, error: '没有 WorkBuddy 访问令牌：vault 里没有 auth.accessToken，也没设 WORKBUDDY_AUTH_TOKEN' }))
  const node = findNode()
  const cliBin = findCliBin()
  if (!cliBin) {
    return Promise.resolve(result({ ok: false, error: '找不到 WorkBuddy CLI：请设置 WORKBUDDY_CLI_BIN，指向 WorkBuddy 安装目录下 resources/app.asar.unpacked/cli/bin/codebuddy' }))
  }

  const cliArgs = [
    cliBin, '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--max-turns', String(maxTurns),
    '--permission-mode', permissionMode,
  ]
  if (model) cliArgs.push('--model', model)
  if (sessionId) cliArgs.push('--session-id', sessionId)
  if (expert.dir) cliArgs.push('--plugin-dir', expert.dir, '--agent', expert.agent)

  const env = {
    ...process.env,
    CODEBUDDY_AUTH_TOKEN: token,
    CODEBUDDY_FORCE_LITE_WB_BUNDLE: '1',
    CODEBUDDY_SKIP_GIT_BASH_CHECK: '1',
    CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS: '1',
  }
  if (node.electron) env.ELECTRON_RUN_AS_NODE = '1'

  const gitBefore = gitStatus(cwd)
  const snapBefore = gitBefore === null ? walkFiles(cwd) : null

  return new Promise((resolve) => {
    const child = spawn(node.exe, cliArgs, {
      cwd, env, shell: false, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let buffer = ''
    let stderr = ''
    const assistant = []
    const toolCounts = new Map()
    const denied = []
    let resultFrame = null
    let settled = false
    let timer = null

    const finish = (error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try { child.stdin.end() } catch {}
      setTimeout(() => { try { child.kill() } catch {} }, 1500).unref?.()

      const elapsed = Date.now() - startedAt
      const session = resultFrame?.session_id || sessionId || ''
      const accounting = readSessionAccounting(session)
      const usage = resultFrame?.usage ?? accounting.usage ?? {}
      const gitAfter = gitBefore === null ? null : gitStatus(cwd)
      const snapAfter = snapBefore === null ? null : walkFiles(cwd)
      const changed = gitBefore !== null && gitAfter !== null
        ? diffSnapshots(gitBefore, gitAfter)
        : diffMtimes(snapBefore ?? new Map(), snapAfter ?? new Map(), startedAt)

      const failure = resultFrame?.is_error === true
        ? ((typeof resultFrame.result === 'string' && resultFrame.result.trim() !== '') ? resultFrame.result.trim() : '')
          || (Array.isArray(resultFrame.errors) ? resultFrame.errors.filter((item) => typeof item === 'string').join('; ') : '')
          || redact(stderr.trim(), token).slice(-1500)
          || 'CLI 报告失败'
        : ''

      const value = result({
        ok: error === '' && resultFrame !== null && resultFrame.is_error !== true,
        reply: redact(assistant.join('\n').trim(), token).slice(0, MAX_REPLY),
        session_id: session,
        model: accounting.model || (resultFrame?.modelUsage ? Object.keys(resultFrame.modelUsage)[0] ?? '' : ''),
        mode,
        permission_mode: permissionMode,
        working_dir: cwd,
        elapsed_ms: elapsed,
        num_turns: typeof resultFrame?.num_turns === 'number' ? resultFrame.num_turns : 0,
        tokens_in: usage.input_tokens ?? 0,
        tokens_out: usage.output_tokens ?? 0,
        cache_read_tokens: usage.cache_read_input_tokens ?? 0,
        credit: typeof accounting.credit === 'number' ? accounting.credit : -1,
        changed_files: changed.slice(0, 200),
        tools: [...toolCounts.entries()].slice(0, 20).map(([name, count]) => ({ name, count })),
        denied_tools: denied,
        transcript: accounting.file,
        command: `node ${cliBin} -p --input-format stream-json --output-format stream-json --verbose --max-turns ${maxTurns} --permission-mode ${permissionMode}${model ? ` --model ${model}` : ''}${session ? ` --session-id ${session}` : ''}${expert.dir ? ` --plugin-dir ${expert.dir} --agent ${expert.agent}` : ''}`,
        error: error || failure,
      })
      value.started_at = startedIso
      value.credit_source = accounting.credit === null ? 'unavailable' : 'session_log'
      value.run_record = writeRunRecord(value)
      resolve(value)
    }

    timer = setTimeout(() => finish(`WorkBuddy 超过 ${timeoutSec}s 未完成`), timeoutSec * 1000)

    child.stdin.on('error', () => {})
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { stderr += chunk })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      if (buffer.length > 16 * 1024 * 1024) { finish('CLI 输出帧过大'); return }
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        let frame
        try { frame = JSON.parse(trimmed) } catch { continue }
        if (frame.type === 'control_request') {
          const toolName = frame.request?.tool_name ?? ''
          if (toolName) denied.push(toolName)
          const id = frame.request_id
          if (id) {
            const mustInterrupt = toolName === 'ExitPlanMode'
            try {
              child.stdin.write(JSON.stringify({
                type: 'control_response',
                response: {
                  subtype: 'success', request_id: id,
                  response: { allowed: false, reason: 'workbuddy-exec runs unattended; no human is at the terminal', ...(mustInterrupt ? { interrupt: true } : {}) },
                },
              }) + '\n')
            } catch {}
          }
          continue
        }
        if (frame.type === 'assistant') {
          const blocks = Array.isArray(frame.message?.content) ? frame.message.content : Array.isArray(frame.content) ? frame.content : []
          for (const block of blocks) {
            if (block.type === 'text' && typeof block.text === 'string') assistant.push(block.text)
            else if (block.type === 'tool_use' && typeof block.name === 'string') toolCounts.set(block.name, (toolCounts.get(block.name) ?? 0) + 1)
          }
          continue
        }
        if (frame.type === 'result') {
          resultFrame = frame
          if (frame.is_error === true && typeof frame.result === 'string' && frame.result !== '') assistant.push(frame.result)
          finish('')
        }
      }
    })

    child.on('error', (err) => finish(`启动 CLI 失败：${err.message}`))
    child.on('exit', (code) => {
      if (!settled) finish(code === 0 ? (resultFrame ? '' : 'CLI 已退出但没有 result 帧') : `CLI 退出码 ${code}${stderr ? `：${redact(stderr.slice(-500), token)}` : ''}`)
    })

    try {
      child.stdin.write(JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: task }] },
      }) + '\n')
    } catch (err) {
      finish(`写入 stdin 失败：${err.message}`)
    }

    const signal = execution?.signal
    if (signal) {
      if (signal.aborted) finish('调用被取消')
      else signal.addEventListener('abort', () => finish('调用被取消'), { once: true })
    }
  })
}

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    reply: { type: 'string' },
    session_id: { type: 'string' },
    model: { type: 'string' },
    mode: { type: 'string' },
    permission_mode: { type: 'string' },
    working_dir: { type: 'string' },
    elapsed_ms: { type: 'number' },
    num_turns: { type: 'number' },
    tokens_in: { type: 'number' },
    tokens_out: { type: 'number' },
    cache_read_tokens: { type: 'number' },
    credit: { type: 'number' },
    credit_source: { type: 'string' },
    changed_files: {
      type: 'array',
      items: {
        type: 'object',
        properties: { path: { type: 'string' }, status: { type: 'string' }, kind: { type: 'string' }, size: { type: 'number' } },
        required: ['path', 'status', 'kind'],
        additionalProperties: true,
      },
    },
    tools: {
      type: 'array',
      items: { type: 'object', properties: { name: { type: 'string' }, count: { type: 'number' } }, required: ['name', 'count'], additionalProperties: false },
    },
    denied_tools: { type: 'array', items: { type: 'string' } },
    run_record: { type: 'string' },
    transcript: { type: 'string' },
    command: { type: 'string' },
    error: { type: 'string' },
    started_at: { type: 'string' },
  },
  required: ['ok', 'reply', 'session_id', 'model', 'mode', 'permission_mode', 'working_dir', 'elapsed_ms', 'num_turns', 'tokens_in', 'tokens_out', 'cache_read_tokens', 'credit', 'credit_source', 'changed_files', 'tools', 'denied_tools', 'run_record', 'transcript', 'command', 'error', 'started_at'],
  additionalProperties: false,
}

function fmtNumber(n) { return Number(n).toLocaleString('en-US') }

function render(_args, value) {
  const v = value
  if (!v.ok) {
    return [{ type: 'text', text: `WorkBuddy 调用失败：${v.error || '(未给出原因)'}\n工作目录：${v.working_dir || '(未定)'}` }]
  }
  const lines = []
  lines.push('## WorkBuddy 结果', '', v.reply || '(空回复)', '')
  lines.push('## 花费与用量')
  lines.push(`- 模型：${v.model || '(CLI 未报告)'}`)
  lines.push(`- Tokens：输入 ${fmtNumber(v.tokens_in)}（缓存命中 ${fmtNumber(v.cache_read_tokens)}）/ 输出 ${fmtNumber(v.tokens_out)}`)
  lines.push(`- 积分：${v.credit >= 0 ? v.credit : '未取到（CLI 会话日志未写入 credit）'}`)
  lines.push(`- 耗时：${(v.elapsed_ms / 1000).toFixed(1)}s；轮数：${v.num_turns}`)
  lines.push(`- CLI 会话：${v.session_id || '(无)'}`)
  lines.push(`- 权限模式：${v.permission_mode}`)
  lines.push('')
  lines.push('## 文件变化')
  if (v.changed_files.length === 0) lines.push('- 未检测到文件变化')
  else for (const f of v.changed_files) lines.push(`- ${f.status} ${f.path}${f.size !== undefined ? `（${f.size} B）` : ''}`)
  lines.push('')
  lines.push('## 痕迹')
  lines.push(`- 工作目录：${v.working_dir}`)
  lines.push(`- 运行记录：${v.run_record || '(写入失败)'}`)
  lines.push(`- CLI 会话记录：${v.transcript || '(未找到)'}`)
  lines.push(`- 命令：${v.command}`)
  if (v.denied_tools.length > 0) lines.push(`- 被拒绝的工具：${v.denied_tools.join(', ')}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

export function apply(ctx, config) {
  defaultModel = typeof config?.model === 'string' ? config.model.trim() : ''
  ctx.tools.register({
    name: 'workbuddy_run',
    description: '把一个自包含任务交给本机 WorkBuddy（CodeBuddy CLI）跑一轮完整 agent：它自己读文件、改文件、跑命令，返回结论、tokens、积分与文件变化。默认只读（mode=read）；写文件要显式 mode=write。每次调用真实消耗 WorkBuddy 额度，调用后会把运行记录写到 ~/.dsh/workbuddy-runs/。',
    timeoutMs: 1_860_000,
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '完整任务描述；WorkBuddy 看不到本会话，必须自包含（目标、范围、验收标准）。' },
        cwd: { type: 'string', description: '工作目录（绝对路径）；不传用本会话 cwd。文件读写都发生在这里。' },
        mode: { type: 'string', enum: ['read', 'write', 'plan'], description: 'read=只读（dontAsk，默认）；write=允许改文件（acceptEdits）；plan=先出计划。' },
        model: {
          type: 'string',
          enum: MODEL_CHOICES,
          description: `每次可自行选择，不传则用默认${defaultModel ? `（当前 ${defaultModel}，免费）` : '（CLI 的 auto）'}。免费档：hy4flash-free（实测 0 积分）；付费档示例：glm-5.3-flash（实测约 0.38 积分/次）、deepseek-v4-pro、kimi-k3.1-pro。auto 由 CLI 自己路由，不保证免费。`,
        },
        expert: { type: 'string', description: '可选专家 id（如 godot-game-script-engineer），会加载该专家插件并以对应 agent 运行。' },
        timeout_secs: { type: 'number', description: '墙钟超时秒数，默认 600，上限 1800。' },
        max_turns: { type: 'number', description: 'agent 轮数上限，默认 30，上限 100。' },
        session_id: { type: 'string', description: '可选：续接已有 CLI 会话 id。' },
      },
      required: ['task'],
    },
    output: { schema: OUTPUT_SCHEMA, render },
    async execute(args, execution) {
      return runWorkBuddy(typeof args === 'object' && args !== null ? args : {}, execution)
    },
  })
}
