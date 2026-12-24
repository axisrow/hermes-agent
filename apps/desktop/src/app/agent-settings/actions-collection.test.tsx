import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { queryClient } from '@/lib/query-client'
import { $notifications, clearNotifications } from '@/store/notifications'
import type { ToolsetConfig, ToolsetInfo } from '@/types/hermes'

import { ActionsCollection } from './collection-page'

const row = (name: string, label: string, enabled: boolean): ToolsetInfo => ({
  configured: true,
  description: '',
  enabled,
  label,
  name,
  tools: [`${name}_tool`]
})

// What a backend that still lists them sends: the context engine and the Discord adapter's toolsets.
const BACKEND_ROWS = [
  row('web', 'Web Search', true),
  row('tts', 'Text-to-Speech', false),
  row('context_engine', 'Context Engine', false),
  row('discord', 'Discord (read/participate)', false),
  row('discord_admin', 'Discord Server Admin', false)
]

let backendRows = BACKEND_ROWS
const getToolsetConfig = vi.fn(async (name: string): Promise<ToolsetConfig> => ({
  name,
  has_category: false,
  providers: [],
  active_provider: null
}))
const setToolsetEnabled = vi.fn(async (name: string, enabled: boolean) => {
  backendRows = backendRows.map(row => (row.name === name ? { ...row, enabled } : row))

  return { enabled, name, ok: true }
})

vi.mock('@/api/toolsets', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getToolsets: vi.fn(async () => backendRows),
  getToolsetConfig: (name: string) => getToolsetConfig(name),
  setToolsetEnabled: (name: string, enabled: boolean) => setToolsetEnabled(name, enabled)
}))
vi.mock('../settings/config-settings', () => ({ ConfigSettings: () => null }))
vi.mock('./settings-editor', () => ({ AgentToolKeys: () => null }))

afterEach(() => {
  cleanup()
  queryClient.clear()
  clearNotifications()
  backendRows = BACKEND_ROWS
  getToolsetConfig.mockReset()
  setToolsetEnabled.mockReset()
})

function renderActions() {
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ActionsCollection owner={{ connectionId: 'local', profile: 'default' }} />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

function missingCuaDriver() {
  getToolsetConfig.mockResolvedValueOnce({
    name: 'computer_use',
    has_category: true,
    active_provider: null,
    providers: [
      {
        name: 'cua-driver (background)',
        badge: '',
        tag: '',
        env_vars: [],
        post_setup: 'cua_driver',
        requires_nous_auth: false,
        is_active: false,
        status: 'needs_setup'
      }
    ]
  })
}

describe('Agent › Actions', () => {
  it('never lists the context engine or the Discord toolsets, and Turn all on leaves them alone', async () => {
    renderActions()

    await screen.findByText('Text-to-Speech')
    expect(screen.queryByText('Context Engine')).toBeNull()
    expect(screen.queryByText(/^Discord/)).toBeNull()
    expect(screen.getByRole('switch', { name: 'Web Search: On' })).toBeTruthy()
    expect(screen.getByRole('switch', { name: 'Text-to-Speech: Off' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Turn all on' }))

    await waitFor(() => expect(setToolsetEnabled).toHaveBeenCalled())
    expect(setToolsetEnabled.mock.calls.map(([name]) => name)).toEqual(['tts'])
  })

  it('enables ready Edge TTS even when the unused xAI provider needs sign-in', async () => {
    backendRows = [row('tts', 'Text-to-Speech', false)]
    const common = { badge: '', tag: '', env_vars: [], requires_nous_auth: false }
    getToolsetConfig.mockResolvedValueOnce({
      name: 'tts',
      has_category: true,
      active_provider: 'Microsoft Edge TTS',
      providers: [
        { ...common, name: 'Microsoft Edge TTS', is_active: true, post_setup: null, status: 'ready' },
        { ...common, name: 'xAI TTS', is_active: false, post_setup: 'xai_grok', status: 'needs_auth' }
      ]
    })
    renderActions()
    fireEvent.click(await screen.findByRole('switch', { name: 'See, hear and create' }))
    await screen.findByRole('switch', { name: 'Text-to-Speech: On' })
    expect(setToolsetEnabled.mock.calls).toEqual([['tts', true]])
  })

  it('does not start an install when enabling a group with a missing CUA driver', async () => {
    backendRows = [row('computer_use', 'Computer Use', false), row('web', 'Web Search', false)]
    missingCuaDriver()

    renderActions()

    fireEvent.click(await screen.findByRole('switch', { name: 'Browse, work and automate' }))
    await screen.findByText('Failed to update Browse, work and automate')
    expect(setToolsetEnabled).not.toHaveBeenCalled()
  })

  it('preflights installs on Undo when restoring a disabled group', async () => {
    backendRows = [row('computer_use', 'Computer Use', true)]
    renderActions()
    fireEvent.click(await screen.findByRole('switch', { name: 'Browse, work and automate' }))
    await waitFor(() => expect($notifications.get().some(note => note.action?.label === 'Undo')).toBe(true))
    missingCuaDriver()
    $notifications
      .get()
      .find(note => note.action?.label === 'Undo')!
      .action!.onClick()
    await waitFor(() => expect($notifications.get().some(note => note.kind === 'error')).toBe(true))
    expect(setToolsetEnabled.mock.calls).toEqual([['computer_use', false]])
    expect(screen.getByRole('switch', { name: 'Computer Use: Off' })).toBeTruthy()
  })

  it.each(['rejected', 'acknowledged but not saved'])(
    'retries only the missing group write when it was %s',
    async failure => {
      backendRows = [row('tts', 'Text-to-Speech', false), row('video', 'Video', false)]
      setToolsetEnabled.mockImplementationOnce(async (name, enabled) => {
        backendRows = backendRows.map(row => (row.name === name ? { ...row, enabled } : row))

        return { enabled, name, ok: true }
      })

      if (failure === 'rejected') {
        setToolsetEnabled.mockRejectedValueOnce(new Error('gateway down'))
      } else {
        setToolsetEnabled.mockResolvedValueOnce({ name: 'video', enabled: true, ok: true })
      }

      renderActions()

      fireEvent.click(await screen.findByRole('switch', { name: 'See, hear and create' }))
      const retry = await screen.findByRole('button', { name: 'Try again' })
      expect(screen.getByRole('switch', { name: 'Text-to-Speech: On' })).toBeTruthy()
      expect(screen.getByRole('switch', { name: 'Video: Off' })).toBeTruthy()
      fireEvent.click(retry)
      await waitFor(() => expect(setToolsetEnabled.mock.calls.map(([name]) => name)).toEqual(['tts', 'video', 'video']))
      await screen.findByRole('switch', { name: 'Text-to-Speech: On' })
      await screen.findByRole('switch', { name: 'Video: On' })
    }
  )
})
