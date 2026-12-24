import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { onTestFinished, test, vi } from 'vitest'

import type { InstallStamp, PayloadRuntime } from './install-stamp'
import {
  bundledPayload,
  hermesxPayload,
  installIdForRoot,
  payloadPythonPath,
  payloadTicketRuntime
} from './payload-backend'

function stamp(runtime: PayloadRuntime, payload: InstallStamp['payload'] = 'bundled'): InstallStamp {
  return {
    schemaVersion: 1,
    commit: 'a'.repeat(40),
    commitDate: null,
    branch: null,
    builtAt: null,
    dirty: false,
    source: 'ci',
    distribution: 'desktop-app',
    updateMechanism: 'external',
    baseVersion: null,
    displayVersion: null,
    distance: null,
    payload,
    runtime,
    tag: 'v1.0.0'
  }
}

function officialBundle() {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), 'hermesx-runtime-'))
  onTestFinished(() => fs.rmSync(resources, { recursive: true, force: true }))
  const root = path.join(resources, 'agent-payload')
  const runtime = {
    repoDir: 'hermes-agent',
    toolsDir: 'tools',
    storePython: 'tools/bin/python3',
    sitePackages: 'venv/site-packages',
    commands: { hermes: 'bin/hermes' }
  }
  const release = {
    ...stamp(runtime),
    commit: '064c0c9df2d1df27a813b5978bcd11fd757dcb2d',
    baseVersion: '1.1.0',
    displayVersion: '1.1.0',
    tag: 'v1.1.0',
    updateMechanism: 'electron-updater'
  }
  for (const dir of [runtime.repoDir, runtime.sitePackages, 'tools/bin', 'bin']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true })
  }
  for (const file of [runtime.commands.hermes, runtime.storePython]) {
    fs.writeFileSync(path.join(root, file), 'fixture', { mode: 0o700 })
  }
  const writeStamp = (overrides = {}) =>
    fs.writeFileSync(
      path.join(root, runtime.repoDir, 'install-stamp.json'),
      JSON.stringify({ ...release, ...overrides })
    )

  return { resources, root, runtime, writeStamp }
}

test('Hermesx uses the official 1.1.0 launcher and ticket interpreter only for the matching build', () => {
  const { resources, root, runtime, writeStamp } = officialBundle()
  writeStamp()
  const payload = hermesxPayload(resources)
  assert.equal(payload.shim, path.join(root, runtime.commands.hermes))
  assert.equal(payloadTicketRuntime(payload).ticketCommand, path.join(root, runtime.storePython))
  for (const overrides of [{ baseVersion: '1.2.0' }, { commit: 'b'.repeat(40) }, { payload: 'bootstrap' }]) {
    writeStamp(overrides)
    assert.throws(() => hermesxPayload(resources), /Hermes Agent 1\.1\.0.*Hermesx/)
  }
})

test('Hermesx reports how to repair a missing or incomplete official install before spawning', () => {
  const { resources, root, runtime, writeStamp } = officialBundle()
  const check = () =>
    assert.throws(() => hermesxPayload(resources), /[Rr]einstall Hermes Agent 1\.1\.0.*\/Applications/)
  check()
  for (const field of Object.keys(runtime)) {
    writeStamp({ runtime: { ...runtime, [field]: undefined } })
    check()
  }
  writeStamp({ runtime: { ...runtime, commands: { hermes: 'bin/hermes', extra: 42 } } })
  check()
  writeStamp({ runtime: { ...runtime, commands: {} } })
  check()
  writeStamp({ runtime: { ...runtime, sitePackages: 'absent' } })
  check()
  writeStamp({ runtime: { ...runtime, storePython: '../other/python' } })
  check()
  writeStamp()
  fs.unlinkSync(path.join(root, runtime.storePython))
  check()
})

test('bundled launch paths come from build metadata without filesystem access', () => {
  const runtime: PayloadRuntime = {
    repoDir: 'source-tree',
    toolsDir: 'binary-store',
    storePython: 'binary-store/custom-python/python',
    sitePackages: 'dependencies/lib/python3.14/site-packages',
    commands: { hermes: 'commands/run-hermes', custom: 'commands/custom' }
  }

  const probe = vi.spyOn(fs, 'existsSync').mockImplementation(() => {
    throw new Error('runtime probe')
  })

  const read = vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
    throw new Error('runtime read')
  })

  try {
    for (const resources of ['/not-created/resources', '/relocated app/resources']) {
      const result = bundledPayload(resources, stamp(runtime))
      assert.ok(result)
      assert.equal(result.storePython, path.join(resources, 'agent-payload', runtime.storePython))
      assert.equal(result.sitePackages, path.join(resources, 'agent-payload', runtime.sitePackages))
      assert.equal(result.shim, result.commands.hermes)
      assert.equal(result.commands.custom, path.join(resources, 'agent-payload', runtime.commands.custom))
    }

    assert.equal(probe.mock.calls.length, 0)
    assert.equal(read.mock.calls.length, 0)
    assert.equal(bundledPayload('/resources', stamp(runtime, 'light')), null)
    assert.equal(bundledPayload('/resources', stamp(runtime, 'bootstrap')), null)
    assert.equal(bundledPayload('/resources', null), null)
  } finally {
    probe.mockRestore()
    read.mockRestore()
  }
})

test('ticket minting runs the payload python, never the CLI shim', () => {
  const payload = {
    storePython: '/p/tools/python',
    repoDir: '/p/repo',
    sitePackages: '/p/venv/site-packages',
    shim: '/p/bin/hermes'
  }

  const runtime = payloadTicketRuntime(payload, {}, 'win32')

  assert.equal(runtime.ticketCommand, payload.storePython)
  assert.notEqual(runtime.ticketCommand, payload.shim)
  assert.deepEqual(runtime.ticketEnv, { PYTHONPATH: payloadPythonPath(payload) })
})

test('the ticket bridge caches bytecode where the POSIX bin launchers do, outside the bundle', () => {
  const payload = {
    storePython: '/App.app/p/tools/python',
    repoDir: '/App.app/p/repo',
    sitePackages: '/App.app/p/site'
  }

  const prefix = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = 'darwin') =>
    payloadTicketRuntime(payload, env, platform).ticketEnv.PYTHONPYCACHEPREFIX

  assert.equal(prefix({ HOME: '/Users/u' }), '/Users/u/.cache/hermes-pycache')
  assert.equal(prefix({ HOME: '/home/u' }, 'linux'), '/home/u/.cache/hermes-pycache')
  assert.equal(prefix({ HOME: '/Users/u', XDG_CACHE_HOME: '/Users/u/xdg' }), '/Users/u/xdg/hermes-pycache')
  assert.equal(prefix({ HOME: '/Users/u', PYTHONPYCACHEPREFIX: '/Users/u/mine' }), '/Users/u/mine')
  assert.equal(
    prefix({ HOME: '/Users/u', PYTHONPYCACHEPREFIX: '', XDG_CACHE_HOME: '' }),
    '/Users/u/.cache/hermes-pycache'
  )
  // A baked Windows payload reads its own pycs from a read-only tree, as its launcher does.
  assert.equal(prefix({ LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32'), undefined)
})

// ─── update channel helpers ─────────────────────────────────────────

test('installIdForRoot matches the Python install id (sha16 of the canonical path)', () => {
  // sha256('/home/u/.hermes/hermes-agent')[:16] — recomputed independently.
  assert.equal(
    installIdForRoot('/home/u/.hermes/hermes-agent'),
    createHash('sha256').update('/home/u/.hermes/hermes-agent', 'utf8').digest('hex').slice(0, 16)
  )
  // The canonicalizer output is what gets hashed (symlinked homes).
  assert.equal(
    installIdForRoot('/link/hermes-agent', () => '/real/hermes-agent'),
    installIdForRoot('/real/hermes-agent')
  )
})

test('bundled core code precedes the dependencies, as the bin launchers order them', () => {
  assert.equal(
    payloadPythonPath({ repoDir: 'payload/hermes-agent', sitePackages: 'payload/venv/site-packages' }),
    ['payload/hermes-agent', 'payload/venv/site-packages'].join(path.delimiter)
  )
})
