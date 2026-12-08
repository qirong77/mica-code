import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const runFile = promisify(execFile)
const desktopRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
const repoRoot = resolve(desktopRoot, '../..')
const runtimeEntry = join(desktopRoot, 'out/server/index.mjs')
const serviceEntry = join(repoRoot, 'apps/session-service/src/main.ts')
const children = new Set()
let temporaryRoot

async function freePort() {
  const server = createServer()
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  await new Promise((resolveClose) => server.close(resolveClose))
  return port
}

function cleanEnvironment(home) {
  const env = { ...process.env }
  delete env.MICA_SESSION_SERVICE_URL
  delete env.MICA_SESSION_SERVICE_TOKEN
  delete env.MICA_SESSION_SERVICE_EXPECTED_TARGET
  delete env.MICA_DESKTOP_PORT
  env.MICA_HOME = home
  env.MICA_DESKTOP_HOST = '127.0.0.1'
  return env
}

function start(command, args, options, readyPattern) {
  const child = spawn(command, args, {
    ...options,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  children.add(child)
  let output = ''
  if (!readyPattern) {
    const collect = (chunk) => {
      output += chunk.toString()
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    return { child, ready: Promise.resolve(), output: () => output }
  }
  const ready = new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`Timed out waiting for ${command}\n${output}`)), 20_000)
    const collect = (chunk) => {
      output += chunk.toString()
      if (readyPattern.test(output)) {
        clearTimeout(timer)
        resolveReady()
      }
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      rejectReady(new Error(`${command} exited early (${signal || code})\n${output}`))
    })
  })
  return { child, ready, output: () => output }
}

async function stop(child) {
  if (!child || child.exitCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([
    new Promise((resolveExit) => child.once('exit', resolveExit)),
    new Promise((resolveTimeout) => setTimeout(resolveTimeout, 5000))
  ])
  if (child.exitCode === null) child.kill('SIGKILL')
  children.delete(child)
}

async function requestJson(url, init) {
  const response = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers || {})
    },
    signal: AbortSignal.timeout(15_000)
  })
  const text = await response.text()
  let body
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    throw new Error(`${url} returned non-JSON (HTTP ${response.status}): ${text.slice(0, 500)}`)
  }
  return { status: response.status, body }
}

async function invoke(runtimeUrl, remoteMachine, channel, payload) {
  const result = await requestJson(
    `${runtimeUrl}/remote-runtime/${remoteMachine}/api/invoke`,
    {
      method: 'POST',
      body: JSON.stringify({ channel, payload })
    }
  )
  assert.equal(result.status, 200, `${channel} HTTP ${result.status}: ${JSON.stringify(result.body)}`)
  assert.equal(result.body.ok, true, `${channel}: ${JSON.stringify(result.body)}`)
  return result.body.result
}

async function waitFor(label, check, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`)
}

async function writeHome(home, machineId, machineName, serviceUrl, workspace) {
  await mkdir(join(home, 'plugin-settings'), { recursive: true })
  await mkdir(workspace, { recursive: true })
  await writeFile(
    join(home, 'machine.json'),
    `${JSON.stringify({
      version: 1,
      id: machineId,
      name: machineName,
      createdAt: new Date().toISOString(),
      previousIds: []
    }, null, 2)}\n`
  )
  await writeFile(
    join(home, 'plugin-settings/mica-server.json'),
    `${JSON.stringify({ serverUrl: serviceUrl, machineName })}\n`
  )
}

async function main() {
  assert.ok(existsSync(runtimeEntry), 'Build the desktop app before running this verification')
  temporaryRoot = await mkdtemp(join(tmpdir(), 'mica-machine-relay-'))
  const servicePort = await freePort()
  const portA = await freePort()
  const portB = await freePort()
  const homeA = join(temporaryRoot, 'home-a')
  const homeB = join(temporaryRoot, 'home-b')
  const workspaceA = join(temporaryRoot, 'workspace-a')
  const workspaceB = join(temporaryRoot, 'workspace-b')
  const machineA = '11111111-1111-4111-8111-111111111111'
  const machineB = '22222222-2222-4222-8222-222222222222'
  const serviceUrl = `http://127.0.0.1:${servicePort}/`
  await writeHome(homeA, machineA, 'Relay A', serviceUrl, workspaceA)
  await writeHome(homeB, machineB, 'Relay B', serviceUrl, workspaceB)

  await runFile('git', ['init', '-q'], { cwd: workspaceB })
  await runFile('git', ['config', 'user.name', 'Relay Test'], { cwd: workspaceB })
  await runFile('git', ['config', 'user.email', 'relay@example.test'], { cwd: workspaceB })
  await writeFile(join(workspaceB, 'README.md'), 'relay verification\n')

  const service = start(
    'bun',
    [serviceEntry],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(servicePort),
        DATA_ROOT: join(temporaryRoot, 'service-data'),
        USER_ID: 'relay-verification'
      }
    },
    null
  )
  await waitFor('Session Service health', async () => {
    const response = await fetch(`${serviceUrl}health`)
    return response.ok
  })
  for (const [machineId, machineName] of [
    [machineA, 'Relay A'],
    [machineB, 'Relay B']
  ]) {
    const registered = await requestJson(`${serviceUrl}v1/machines/register`, {
      method: 'POST',
      body: JSON.stringify({ machineId, machineName })
    })
    assert.equal(registered.status, 200, JSON.stringify(registered.body))
  }

  const runtimeA = start(
    process.execPath,
    [runtimeEntry, '--host', '127.0.0.1', '--port', String(portA)],
    { cwd: desktopRoot, env: cleanEnvironment(homeA) },
    /\[mica-desktop\] ready/
  )
  let runtimeB = start(
    process.execPath,
    [runtimeEntry, '--host', '127.0.0.1', '--port', String(portB)],
    { cwd: desktopRoot, env: cleanEnvironment(homeB) },
    /\[mica-desktop\] ready/
  )
  await Promise.all([runtimeA.ready, runtimeB.ready])
  void service.ready.catch(() => undefined)
  const originA = `http://127.0.0.1:${portA}`

  await waitFor('both relay agents online', async () => {
    const listed = await requestJson(`${serviceUrl}v1/machines`)
    return listed.body?.data?.machines?.filter((machine) => machine.online).length === 2
  })

  const envB = await requestJson(`${originA}/remote-runtime/${machineB}/api/env`)
  assert.equal(envB.status, 200, JSON.stringify(envB.body))
  assert.equal(envB.body.platform, process.platform)

  const created = await invoke(originA, machineB, 'files:create', {
    directory: workspaceB,
    name: 'remote-result.txt',
    type: 'file'
  })
  assert.equal(created.path, join(workspaceB, 'remote-result.txt'))
  await invoke(originA, machineB, 'files:write', {
    path: created.path,
    content: 'written through A from B\n'
  })
  const read = await invoke(originA, machineB, 'files:read', { path: created.path })
  assert.equal(read.content, 'written through A from B\n')
  assert.equal(existsSync(join(workspaceA, 'remote-result.txt')), false)

  const git = await invoke(originA, machineB, 'git:status', { cwd: workspaceB })
  assert.equal(git.error, null)
  assert.equal(git.status.root, await realpath(workspaceB))
  assert.ok(git.status.branch)

  const eventsResponse = await fetch(
    `${originA}/remote-runtime/${machineB}/api/events`,
    { signal: AbortSignal.timeout(15_000) }
  )
  assert.equal(eventsResponse.status, 200)
  const reader = eventsResponse.body.getReader()
  const decoder = new TextDecoder()
  let eventText = ''
  const readEvents = async () => {
    while (!eventText.includes('ui-state:changed')) {
      const { value, done } = await reader.read()
      if (done) throw new Error(`Remote event stream ended early: ${eventText}`)
      eventText += decoder.decode(value, { stream: true })
    }
  }
  const eventRead = readEvents()
  await invoke(originA, machineB, 'ui-state:patch', {
    relayVerification: { at: Date.now(), machine: machineB }
  })
  await eventRead
  await reader.cancel().catch(() => undefined)

  await stop(runtimeB.child)
  await waitFor('B offline', async () => {
    const listed = await requestJson(`${serviceUrl}v1/machines`)
    return listed.body?.data?.machines?.find((machine) => machine.machineId === machineB)?.online === false
  })
  const offline = await requestJson(`${originA}/remote-runtime/${machineB}/api/env`)
  assert.equal(offline.status, 503, JSON.stringify(offline.body))
  assert.equal(offline.body.code, 'machine_offline')

  runtimeB = start(
    process.execPath,
    [runtimeEntry, '--host', '127.0.0.1', '--port', String(portB)],
    { cwd: desktopRoot, env: cleanEnvironment(homeB) },
    /\[mica-desktop\] ready/
  )
  await runtimeB.ready
  await waitFor('B online after restart', async () => {
    const listed = await requestJson(`${serviceUrl}v1/machines`)
    return listed.body?.data?.machines?.find((machine) => machine.machineId === machineB)?.online === true
  })
  const recovered = await requestJson(`${originA}/remote-runtime/${machineB}/api/env`)
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body))

  console.log(JSON.stringify({
    ok: true,
    sessionService: serviceUrl,
    machineA,
    machineB,
    verified: [
      'remote file write/read on B',
      'Git status on B',
      'SSE update through A to B',
      'explicit offline error',
      'automatic recovery after B restart'
    ]
  }, null, 2))
}

try {
  await main()
} finally {
  for (const child of [...children]) await stop(child).catch(() => undefined)
  if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true })
}
