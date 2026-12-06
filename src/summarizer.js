// LLM summarizer for handoff packets.
//
// Tries each configured provider in order and returns the first success. The
// chain exists because the whole point of a handoff is often that one harness
// has run out of credit, so a single point of failure would defeat the feature.

import { SUMMARY_SYSTEM } from './packet.js'

export class Summarizer {
  constructor(config) {
    this.providers = (config.summarizer?.providers || []).filter((p) => p.baseUrl && p.model)
    this.temperature = config.summarizer?.temperature ?? 0.2
  }

  get available() {
    return this.providers.length > 0
  }

  /**
   * @returns {Promise<{ok: boolean, text?: string, provider?: string, error?: string}>}
   */
  async summarize(transcript, { system } = {}) {
    if (!this.available) return { ok: false, error: 'no summarizer provider configured' }
    if (!transcript || transcript.trim() === '') return { ok: false, error: 'empty transcript' }

    const errors = []
    for (const provider of this.providers) {
      try {
        const text = await callProvider(provider, transcript, system, this.temperature)
        if (text && text.trim() !== '') return { ok: true, text, provider: provider.name || provider.model }
        errors.push(`${label(provider)}: empty response`)
      } catch (err) {
        errors.push(`${label(provider)}: ${err.message}`)
      }
    }
    return { ok: false, error: errors.join('; ') }
  }
}

function label(provider) {
  return provider.name || provider.model
}

async function callProvider(provider, transcript, system, temperature) {
  const base = provider.baseUrl.replace(/\/+$/, '')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), provider.timeoutMs ?? 90000)

  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
        ...(provider.headers || {}),
      },
      body: JSON.stringify({
        model: provider.model,
        temperature,
        messages: [
          { role: 'system', content: system || SUMMARY_SYSTEM },
          { role: 'user', content: transcript },
        ],
      }),
    })

    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`HTTP ${res.status} ${body.slice(0, 200)}`)
    }

    const json = await res.json()
    const text = json?.choices?.[0]?.message?.content
    if (typeof text !== 'string') throw new Error('response had no choices[0].message.content')
    return text
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`timed out after ${provider.timeoutMs ?? 90000}ms`)
    throw err
  } finally {
    clearTimeout(timer)
  }
}
