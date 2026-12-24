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

function requireSetup() {
  getToolsetConfig.mockResolvedValueOnce({
    name: 'tts',
    has_category: true,
    active_provider: 'local',
    providers: [
      {
        name: 'local',
        badge: '',
        tag: '',
        env_vars: [],
        post_setup: 'install-tts',
        requires_nous_auth: false,
        is_active: true,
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

  it('does not start an install when enabling a group with pending provider setup', async () => {
    backendRows = [row('tts', 'Text-to-Speech', false), row('video', 'Video', false)]
    requireSetup()

    renderActions()

    fireEvent.click(await screen.findByRole('switch', { name: 'See, hear and create' }))
    await screen.findByText('Failed to update See, hear and create')
    expect(setToolsetEnabled).not.toHaveBeenCalled()
  })

  it('preflights installs on Undo when restoring a disabled group', async () => {
    backendRows = [row('tts', 'Text-to-Speech', true)]
    renderActions()
    fireEvent.click(await screen.findByRole('switch', { name: 'See, hear and create' }))
    await waitFor(() => expect($notifications.get().some(note => note.action?.label === 'Undo')).toBe(true))
    requireSetup()
    $notifications
      .get()
      .find(note => note.action?.label === 'Undo')!
      .action!.onClick()
    await waitFor(() => expect($notifications.get().some(note => note.kind === 'error')).toBe(true))
    expect(setToolsetEnabled.mock.calls).toEqual([['tts', false]])
    expect(screen.getByRole('switch', { name: 'Text-to-Speech: Off' })).toBeTruthy()
  })

  it('keeps only successful group writes and retries without writing successful rows twice', async () => {
    backendRows = [row('tts', 'Text-to-Speech', false), row('video', 'Video', false)]
    setToolsetEnabled
      .mockImplementationOnce(async (name, enabled) => {
        backendRows = backendRows.map(row => (row.name === name ? { ...row, enabled } : row))

        return { enabled, name, ok: true }
      })
      .mockRejectedValueOnce(new Error('gateway down'))

    renderActions()

    fireEvent.click(await screen.findByRole('switch', { name: 'See, hear and create' }))
    const retry = await screen.findByRole('button', { name: 'Try again' })
    expect(screen.getByRole('switch', { name: 'Text-to-Speech: On' })).toBeTruthy()
    expect(screen.getByRole('switch', { name: 'Video: Off' })).toBeTruthy()
    fireEvent.click(retry)
    await waitFor(() => expect(setToolsetEnabled.mock.calls.map(([name]) => name)).toEqual(['tts', 'video', 'video']))
    await screen.findByRole('switch', { name: 'Text-to-Speech: On' })
    await screen.findByRole('switch', { name: 'Video: On' })
  })
})
