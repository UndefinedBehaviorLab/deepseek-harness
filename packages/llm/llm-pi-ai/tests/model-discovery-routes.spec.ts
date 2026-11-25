import { afterEach, describe, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '../src/index.ts'
import { resolveProfiles } from '../src/config.ts'
import type { PiAiProviderProfile } from '../src/config.ts'
import { memoryAuth } from './auth-double.ts'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

/** Discovery route over a fixed gateway endpoint. */
function profile(overrides: Partial<PiAiProviderProfile> = {}): PiAiProviderProfile {
  return {
    api: 'anthropic-messages',
    baseURL: 'http://gateway.example',
    apiKeyEnv: 'PI_TEST_KEY',
    discoverModels: true,
    discoveryApi: 'openai-completions',
    discoveryBaseURL: 'http://gateway.example/v1',
    ...overrides,
  }
}

function adapterOf(
  overrides: Partial<PiAiProviderProfile> = {},
  onDiscoveryFailure?: (provider: string, error: unknown) => void,
): PiAiAdapter {
  const resolved = resolveProfiles({ gateway: profile(overrides) })
  return new PiAiAdapter({
    profiles: () => resolved,
    resolveApiKey: () => Promise.resolve('gateway-token'),
    auth: memoryAuth(),
    ...onDiscoveryFailure === undefined ? {} : { onDiscoveryFailure },
  })
}

function listing(): Response {
  return new Response(JSON.stringify({
    data: [
      { id: 'anthropic/claude-sonnet-5', display_name: 'Claude Sonnet 5', context_length: 200000, max_output_tokens: 64000, input_modalities: ['text', 'image'] },
      { id: 'deepseek/deepseek-v5', display_name: 'DeepSeek V5', context_length: 1000000, max_output_tokens: 128000 },
      { display_name: 'No id' },
    ],
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

describe('endpoint discovery for a configured route', () => {
  it('accepts a discovery route without a static models list', () => {
    const resolved = resolveProfiles({ gateway: profile() })
    expect(resolved.get('gateway')?.discoverModels).toBe(true)
    expect(resolved.get('gateway')?.discoveryTtlMs).toBe(60_000)
  })

  it('refuses discovery beside a models list or without an endpoint and protocol', () => {
    expect(() => resolveProfiles({ gateway: profile({ models: [{ id: 'x' }] }) }))
      .toThrow(/sets both discoverModels and models/)
    const { api: _api, ...withoutApi } = profile()
    expect(() => resolveProfiles({ gateway: withoutApi }))
      .toThrow(/discoverModels without api/)
    const { baseURL: _baseURL, ...withoutBaseURL } = profile()
    expect(() => resolveProfiles({ gateway: withoutBaseURL }))
      .toThrow(/discoverModels without baseURL/)
    expect(() => resolveProfiles({ gateway: profile({ discoveryReasoningEfforts: {} }) }))
      .toThrow(/empty discoveryReasoningEfforts/)
    const { discoverModels: _discoverModels, ...withoutDiscovery } = profile()
    expect(() => resolveProfiles({ gateway: { ...withoutDiscovery, discoveryReasoningEfforts: { low: 'low' } } }))
      .toThrow(/discoveryReasoningEfforts without discoverModels/)
  })

  it('lists and resolves discovered models, reading the endpoint once', async () => {
    const fetch = vi.fn(async () => listing())
    vi.stubGlobal('fetch', fetch)
    const adapter = adapterOf()

    const models = await adapter.listModels('gateway')
    expect(models.map(model => model.id)).toEqual([
      'anthropic/claude-sonnet-5',
      'deepseek/deepseek-v5',
    ])
    expect(models[0]).toMatchObject({
      provider: 'gateway',
      name: 'anthropic/claude-sonnet-5',
      inputModalities: ['text', 'image'],
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('http://gateway.example/v1/models')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer gateway-token')

    const resolved = await adapter.resolveModel('gateway', 'deepseek/deepseek-v5')
    expect(resolved.context?.contextWindow).toBe(1000000)
    expect(resolved.name).toBe('deepseek/deepseek-v5')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('applies model overrides to discovered models, including reasoning efforts', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => listing()))
    const adapter = adapterOf({
      modelOverrides: {
        'anthropic/claude-sonnet-5': {
          name: 'Claude Sonnet 5',
          reasoningEfforts: { off: null, low: 'low', high: 'high' },
        },
      },
    })

    const resolved = await adapter.resolveModel('gateway', 'anthropic/claude-sonnet-5')
    expect(resolved.name).toBe('Claude Sonnet 5')
    expect(resolved.reasoning?.efforts.map(effort => effort.id)).toEqual(
      expect.arrayContaining(['low', 'high']),
    )
  })

  it('applies route-level discovery reasoning to every discovered model', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => listing()))
    const adapter = adapterOf({
      reasoning: 'low',
      discoveryReasoningEfforts: { off: null, low: 'low', medium: 'medium', high: 'high' },
    })

    const resolved = await adapter.resolveModel('gateway', 'deepseek/deepseek-v5')
    expect(resolved.reasoning?.efforts.map(effort => effort.id)).toEqual(
      expect.arrayContaining(['low', 'medium', 'high']),
    )
    expect(resolved.reasoning?.defaultEffort).toBe('low')
  })

  it('refreshes an expired discovery result', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    const fetch = vi.fn(async () => listing())
    vi.stubGlobal('fetch', fetch)
    const adapter = adapterOf({ discoveryTtlMs: 1000 })

    await adapter.listModels('gateway')
    vi.setSystemTime(1001)
    await adapter.listModels('gateway')
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('reports a failed listing once and offers no models', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 503 })))
    const failures: string[] = []
    const adapter = adapterOf({}, (provider) => { failures.push(provider) })

    expect(await adapter.listModels('gateway')).toEqual([])
    expect(failures).toEqual(['gateway'])
    await expect(adapter.resolveModel('gateway', 'anthropic/claude-sonnet-5'))
      .rejects.toBeInstanceOf(LlmError)
  })
})
