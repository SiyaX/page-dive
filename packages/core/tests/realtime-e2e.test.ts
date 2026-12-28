import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { OpenAIClient } from '../../llms/src/OpenAIClient.js'
import { PageAgentCore } from '../src/PageAgentCore.js'

function createSseResponse(
	chunks: { text: string; delayMs?: number; onSend?: () => void }[]
): Response {
	const encoder = new TextEncoder()
	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			for (const chunk of chunks) {
				if (chunk.delayMs) {
					await new Promise((r) => setTimeout(r, chunk.delayMs))
				}
				chunk.onSend?.()
				controller.enqueue(encoder.encode(chunk.text))
			}
			controller.close()
		},
	})
	return new Response(stream, {
		status: 200,
		headers: { 'Content-Type': 'text/event-stream' },
	})
}

function sseDelta(
	content: string,
	finishReason: string | null = null,
	usage?: Record<string, number>
) {
	const payload: any = {
		choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finishReason }],
	}
	if (usage) payload.usage = usage
	return `data: ${JSON.stringify(payload)}\n\n`
}

function createFakePageController() {
	const calls: { action: string; args: any[]; at: number }[] = []
	let settledCalls = 0
	const metaByIndex = new Map<number, any>([
		[
			1,
			{
				index: 1,
				tagName: 'input',
				type: 'text',
				text: 'Search',
				isPassword: false,
				isSensitiveInput: false,
				isSubmitControl: false,
				isSingleLineInput: true,
				isConnected: true,
			},
		],
		[
			2,
			{
				index: 2,
				tagName: 'input',
				type: 'password',
				text: 'Password',
				isPassword: true,
				isSensitiveInput: true,
				isSubmitControl: false,
				isSingleLineInput: true,
				isConnected: true,
			},
		],
	])

	return {
		calls,
		get settledCalls() {
			return settledCalls
		},
		async showMask() {},
		async hideMask() {},
		async cleanUpHighlights() {},
		async updateTree() {
			return '[1]<input type=text />'
		},
		async getLastUpdateTime() {
			return Date.now()
		},
		async getBrowserState() {
			return {
				url: 'https://demo.local/app',
				title: 'Demo',
				header: 'Current Page: [Demo](https://demo.local/app)',
				content: '[1]<input type=text />\n[2]<input type=password value=[REDACTED] />',
				footer: '[End of page]',
			}
		},
		async getElementMeta(index: number) {
			return metaByIndex.get(index) ?? null
		},
		async waitForDomSettled() {
			settledCalls++
		},
		async clickElement(index: number) {
			calls.push({ action: 'click', args: [index], at: performance.now() })
			return { success: true, message: `✅ Clicked element (${index}).` }
		},
		async inputText(index: number, text: string) {
			calls.push({ action: 'inputText', args: [index, text], at: performance.now() })
			return { success: true, message: `✅ Input text (${text}) into element (${index}).` }
		},
		async selectOption(index: number, text: string) {
			calls.push({ action: 'selectOption', args: [index, text], at: performance.now() })
			return { success: true, message: `✅ Selected (${text}).` }
		},
		async scroll(opts: any) {
			calls.push({ action: 'scroll', args: [opts], at: performance.now() })
			return { success: true, message: '✅ Scrolled page by 800px.' }
		},
		async scrollHorizontally(opts: any) {
			calls.push({ action: 'scrollHorizontally', args: [opts], at: performance.now() })
			return { success: true, message: '✅ Scrolled horizontally.' }
		},
		async executeJavascript(script: string) {
			calls.push({ action: 'executeJavascript', args: [script], at: performance.now() })
			return { success: true, message: '✅ Executed.' }
		},
		dispose() {},
	}
}

describe('Phase 1 E2E: OpenAIClient.stream() SSE Parsing', () => {
	it('streams incremental deltas, parses usage, and flags length truncation', async () => {
		const mockFetch = async () =>
			createSseResponse([
				{ text: sseDelta('click #5\n') },
				{
					text: sseDelta('@memory partial', 'length', {
						prompt_tokens: 10,
						completion_tokens: 5,
						total_tokens: 15,
					}),
				},
				{ text: 'data: [DONE]\n\n' },
			])

		const client = new OpenAIClient({
			baseURL: 'https://mock.local/v1',
			model: 'gpt-4o-mini',
			apiKey: 'test-key',
			temperature: 0,
			maxRetries: 0,
			disableNamedToolChoice: false,
			customFetch: mockFetch as any,
		})

		const chunks: string[] = []
		const gen = client.stream([{ role: 'user', content: 'hi' }])
		let finalResult: any
		while (true) {
			const next = await gen.next()
			if (next.done) {
				finalResult = next.value
				break
			}
			if (next.value.delta) chunks.push(next.value.delta)
		}

		assert.deepEqual(chunks, ['click #5\n', '@memory partial'])
		assert.equal(finalResult.truncated, true)
		assert.equal(finalResult.finishReason, 'length')
		assert.equal(finalResult.usage.totalTokens, 15)
	})
})

describe('Phase 1 E2E: PageAgentCore Realtime Mode', () => {
	it('dispatches first action line BEFORE trailing @memory finishes streaming (Action-First overlap)', async () => {
		const pc = createFakePageController()
		let turn = 0
		let memoryChunkSentAt = 0

		const mockFetch = async () => {
			turn++
			if (turn === 1) {
				return createSseResponse([
					{ text: sseDelta('type #1 "wireless"\n') },
					{
						text: sseDelta('@memory Typed search query into #1\n', 'stop', {
							prompt_tokens: 50,
							completion_tokens: 12,
							total_tokens: 62,
						}),
						delayMs: 120,
						onSend: () => {
							memoryChunkSentAt = performance.now()
						},
					},
					{ text: 'data: [DONE]\n\n' },
				])
			}
			return createSseResponse([
				{ text: sseDelta('done "Search query entered"\n', 'stop') },
				{ text: 'data: [DONE]\n\n' },
			])
		}

		const agent = new PageAgentCore({
			baseURL: 'https://mock.local/v1',
			model: 'gpt-4o-mini',
			apiKey: 'test-key',
			realtime: true,
			customFetch: mockFetch as any,
			pageController: pc as any,
		})

		const result = await agent.execute('Search for wireless')
		assert.equal(result.success, true)
		assert.equal(result.data, 'Search query entered')
		assert.equal(pc.calls.length, 1)
		assert.equal(pc.calls[0].action, 'inputText')
		assert.deepEqual(pc.calls[0].args, [1, 'wireless'])

		// Action must have executed BEFORE the delayed @memory + [DONE] finished streaming!
		assert.ok(
			pc.calls[0].at < memoryChunkSentAt,
			`Expected action (${pc.calls[0].at}) to run before @memory stream ended (${memoryChunkSentAt})`
		)

		// And trailing @memory must still be recorded in history
		const firstStep = result.history.find((e) => e.type === 'step') as any
		assert.equal(firstStep.reflection.memory, 'Typed search query into #1')
		assert.ok(pc.settledCalls >= 1, 'Expected dynamic waitForDomSettled instead of fixed sleep')
	})

	it('executes 1ms Instant Commands with zero LLM fetch calls', async () => {
		const pc = createFakePageController()
		let fetchCalls = 0
		const mockFetch = async () => {
			fetchCalls++
			throw new Error('LLM should not be called for instant commands')
		}

		const agent = new PageAgentCore({
			baseURL: 'https://mock.local/v1',
			model: 'gpt-4o-mini',
			apiKey: 'test-key',
			realtime: true,
			customFetch: mockFetch as any,
			pageController: pc as any,
		})

		const t0 = performance.now()
		const result = await agent.execute('scroll down 2')
		const elapsed = performance.now() - t0

		assert.equal(result.success, true)
		assert.equal(fetchCalls, 0)
		assert.equal(pc.calls.length, 1)
		assert.equal(pc.calls[0].action, 'scroll')
		assert.ok(elapsed < 50, `Expected instant command <50ms, got ${elapsed}ms`)
	})

	it('gates password field input via SafetyGate and scrubs secret from history & activity', async () => {
		const pc = createFakePageController()
		let turn = 0
		let confirmCalled = false
		const activities: any[] = []

		const mockFetch = async () => {
			turn++
			if (turn === 1) {
				return createSseResponse([
					{ text: sseDelta('type #2 "MyTopSecret99!"\n', 'stop') },
					{ text: 'data: [DONE]\n\n' },
				])
			}
			return createSseResponse([
				{ text: sseDelta('done "Password entered"\n', 'stop') },
				{ text: 'data: [DONE]\n\n' },
			])
		}

		const agent = new PageAgentCore({
			baseURL: 'https://mock.local/v1',
			model: 'gpt-4o-mini',
			apiKey: 'test-key',
			realtime: true,
			safety: {
				enabled: true,
				onConfirm: async (req) => {
					confirmCalled = true
					assert.equal(req.verdict.category, 'password')
					assert.ok(!JSON.stringify(req.input).includes('MyTopSecret99!'))
					return true
				},
			},
			customFetch: mockFetch as any,
			pageController: pc as any,
		})

		agent.addEventListener('activity', (e) => activities.push((e as CustomEvent).detail))

		const result = await agent.execute('Enter my password')
		assert.equal(result.success, true)
		assert.equal(confirmCalled, true)
		// Real DOM input still receives the real secret
		assert.deepEqual(pc.calls[0].args, [2, 'MyTopSecret99!'])
		// History and activities must NEVER contain the raw password
		const step1 = result.history.find((e) => e.type === 'step') as any
		assert.ok(!JSON.stringify(step1.action).includes('MyTopSecret99!'))
		assert.ok(JSON.stringify(step1.action).includes('[redacted 14 chars: password]'))
		assert.ok(!JSON.stringify(activities).includes('MyTopSecret99!'))
	})

	it('discards half-written truncated command when finish_reason is length', async () => {
		const pc = createFakePageController()
		let turn = 0

		const mockFetch = async () => {
			turn++
			if (turn === 1) {
				// Truncated mid-line without newline! Must NOT execute `type #1 "10`
				return createSseResponse([
					{ text: sseDelta('type #1 "10', 'length') },
					{ text: 'data: [DONE]\n\n' },
				])
			}
			return createSseResponse([
				{ text: sseDelta('done "Recovered cleanly"\n', 'stop') },
				{ text: 'data: [DONE]\n\n' },
			])
		}

		const agent = new PageAgentCore({
			baseURL: 'https://mock.local/v1',
			model: 'gpt-4o-mini',
			apiKey: 'test-key',
			realtime: true,
			customFetch: mockFetch as any,
			pageController: pc as any,
		})

		const result = await agent.execute('Type 1000 into field 1')
		assert.equal(result.success, true)
		assert.equal(pc.calls.length, 0, 'Truncated half-written command must never execute')
	})
})
