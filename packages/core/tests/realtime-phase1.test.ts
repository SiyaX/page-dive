import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
	flatTreeToString,
	isSensitiveFieldAttributes,
} from '../../page-controller/src/dom/index.js'
import { waitForDomSettled } from '../../page-controller/src/utils/domSettled.js'
import {
	SafetyGate,
	isAffirmativeConfirmation,
	scrubSensitiveText,
} from '../src/safety/safetyGate.js'
import { parseCommandLine } from '../src/stream/grammar.js'
import { matchInstantCommand } from '../src/stream/instant.js'
import { StreamGuard, StreamLineParser } from '../src/stream/streamGuard.js'

describe('Phase 1: Action-First Command Grammar', () => {
	it('parses built-in single-line commands accurately', () => {
		assert.deepEqual(parseCommandLine('click #5'), {
			kind: 'action',
			raw: 'click #5',
			toolName: 'click_element_by_index',
			input: { index: 5 },
		})

		assert.deepEqual(parseCommandLine('type #3 "hello \\"world\\""'), {
			kind: 'action',
			raw: 'type #3 "hello \\"world\\""',
			toolName: 'input_text',
			input: { index: 3, text: 'hello "world"' },
		})

		assert.deepEqual(parseCommandLine('select #4 "United States"'), {
			kind: 'action',
			raw: 'select #4 "United States"',
			toolName: 'select_dropdown_option',
			input: { index: 4, text: 'United States' },
		})

		assert.deepEqual(parseCommandLine('scroll down 2 #10'), {
			kind: 'action',
			raw: 'scroll down 2 #10',
			toolName: 'scroll',
			input: { down: true, num_pages: 2, index: 10 },
		})

		assert.deepEqual(parseCommandLine('scroll left 350'), {
			kind: 'action',
			raw: 'scroll left 350',
			toolName: 'scroll_horizontally',
			input: { right: false, pixels: 350 },
		})

		assert.deepEqual(parseCommandLine('done "Found 3 items"'), {
			kind: 'action',
			raw: 'done "Found 3 items"',
			toolName: 'done',
			input: { text: 'Found 3 items', success: true },
		})

		assert.deepEqual(parseCommandLine('fail "Login required"'), {
			kind: 'action',
			raw: 'fail "Login required"',
			toolName: 'done',
			input: { text: 'Login required', success: false },
		})

		assert.deepEqual(parseCommandLine('tool open_new_tab {"url":"https://example.com"}'), {
			kind: 'action',
			raw: 'tool open_new_tab {"url":"https://example.com"}',
			toolName: 'open_new_tab',
			input: { url: 'https://example.com' },
		})
	})

	it('parses trailing reflection metadata lines and ignores fences', () => {
		assert.deepEqual(parseCommandLine('@memory: Filled search box #7'), {
			kind: 'meta',
			raw: '@memory: Filled search box #7',
			field: 'memory',
			value: 'Filled search box #7',
		})

		assert.deepEqual(parseCommandLine('@eval Previous click succeeded'), {
			kind: 'meta',
			raw: '@eval Previous click succeeded',
			field: 'evaluation_previous_goal',
			value: 'Previous click succeeded',
		})

		assert.deepEqual(parseCommandLine('```text'), { kind: 'empty' })
		assert.deepEqual(parseCommandLine(''), { kind: 'empty' })

		const rejected = parseCommandLine('click abc')
		assert.equal(rejected.kind, 'rejected')
	})
})

describe('Phase 1: StreamLineParser & StreamGuard', () => {
	it('emits lines only on newline and discards truncated tail on max_tokens', () => {
		const parser = new StreamLineParser()
		assert.deepEqual(parser.push('click #5'), [])
		assert.deepEqual(parser.push('\ntype #3 "10'), ['click #5'])
		// Truncated stream must discard unclosed `type #3 "10`!
		assert.deepEqual(parser.finish(true), [])
	})

	it('flushes final line on clean completion without trailing newline', () => {
		const parser = new StreamLineParser()
		assert.deepEqual(parser.push('done "All set"'), [])
		assert.deepEqual(parser.finish(false), ['done "All set"'])
	})

	it('deduplicates overlapping offsets and detects retry divergence', () => {
		const guard = new StreamGuard()
		assert.equal(guard.accept({ delta: 'click #5\n', offset: 0, attempt: 0 }), 'click #5\n')
		guard.commit('click #5\n')
		// Duplicate overlapping chunk on same attempt is ignored
		assert.equal(guard.accept({ delta: 'click #5\n', offset: 0, attempt: 0 }), '')

		// Retry attempt matching committed prefix skips committed portion and emits suffix
		assert.equal(
			guard.accept({ delta: 'click #5\n@memory ok\n', offset: 0, attempt: 1 }),
			'@memory ok\n'
		)
		assert.equal(guard.diverged, false)

		// Retry attempt diverging from committed prefix trips diverged guard
		const guard2 = new StreamGuard()
		guard2.accept({ delta: 'click #5\n', offset: 0, attempt: 0 })
		guard2.commit('click #5\n')
		assert.equal(guard2.accept({ delta: 'click #9\n', offset: 0, attempt: 1 }), '')
		assert.equal(guard2.diverged, true)
	})
})

describe('Phase 1: 1ms InstantCommands', () => {
	const tools = new Map<string, any>([
		['scroll', {}],
		['scroll_horizontally', {}],
		['click_element_by_index', {}],
		['input_text', {}],
		['select_dropdown_option', {}],
	])

	it('matches standalone EN & ZH scroll and explicit DSL commands', () => {
		const t0 = performance.now()
		const m1 = matchInstantCommand('scroll down 2', tools)
		const elapsed = performance.now() - t0
		assert.ok(elapsed < 5, `Instant match should be <5ms, got ${elapsed}ms`)
		assert.deepEqual(m1, {
			raw: 'scroll down 2',
			toolName: 'scroll',
			input: { down: true, num_pages: 2 },
			requiresDomIndex: false,
		})

		assert.deepEqual(matchInstantCommand('往下滚2页', tools)?.input, { down: true, num_pages: 2 })
		assert.deepEqual(matchInstantCommand('回到顶部', tools)?.input, { down: false, num_pages: 5 })
		assert.deepEqual(matchInstantCommand('向右滚动 300px', tools)?.input, {
			right: true,
			pixels: 300,
		})
		assert.deepEqual(matchInstantCommand('click #12', tools), {
			raw: 'click #12',
			toolName: 'click_element_by_index',
			input: { index: 12 },
			requiresDomIndex: true,
		})
	})

	it('does not intercept compound multi-step tasks', () => {
		assert.equal(matchInstantCommand('scroll down and click the cheapest item', tools), null)
		assert.equal(matchInstantCommand('往下滚找到价格最低的商品并加入购物车', tools), null)
	})
})

describe('Phase 1: Local <1ms DOM Semantic SafetyGate', () => {
	it('allows ordinary actions and gates password, payment, destructive, submit, and duplicate submit', async () => {
		const gate = new SafetyGate()

		// Ordinary link click -> allow
		const t0 = performance.now()
		const vAllow = gate.assess(
			'click_element_by_index',
			{ index: 1 },
			{
				index: 1,
				tagName: 'a',
				text: 'Documentation',
				isPassword: false,
				isSensitiveInput: false,
				isSubmitControl: false,
				isSingleLineInput: false,
				isConnected: true,
			}
		)
		assert.ok(performance.now() - t0 < 5)
		assert.equal(vAllow.decision, 'allow')

		// Password field -> confirm + scrubInput
		const vPwd = gate.assess(
			'input_text',
			{ index: 2, text: 'SuperSecret123!' },
			{
				index: 2,
				tagName: 'input',
				type: 'password',
				text: '',
				isPassword: true,
				isSensitiveInput: true,
				isSubmitControl: false,
				isSingleLineInput: true,
				isConnected: true,
			}
		)
		assert.equal(vPwd.decision, 'confirm')
		assert.equal(vPwd.category, 'password')
		assert.equal(vPwd.scrubInput, true)
		assert.equal(scrubSensitiveText('SuperSecret123!', 'password'), '[redacted 15 chars: password]')

		// Destructive button -> confirm
		const vDel = gate.assess(
			'click_element_by_index',
			{ index: 3 },
			{
				index: 3,
				tagName: 'button',
				text: 'Delete Account',
				isPassword: false,
				isSensitiveInput: false,
				isSubmitControl: false,
				isSingleLineInput: false,
				isConnected: true,
			}
		)
		assert.equal(vDel.decision, 'confirm')
		assert.equal(vDel.category, 'destructive')

		// Payment button (ZH) -> confirm
		const vPay = gate.assess(
			'click_element_by_index',
			{ index: 4 },
			{
				index: 4,
				tagName: 'button',
				text: '立即支付',
				isPassword: false,
				isSensitiveInput: false,
				isSubmitControl: true,
				isSingleLineInput: false,
				isConnected: true,
			}
		)
		assert.equal(vPay.decision, 'confirm')
		assert.equal(vPay.category, 'payment')

		// Cancel button -> allow
		const vCancel = gate.assess(
			'click_element_by_index',
			{ index: 5 },
			{
				index: 5,
				tagName: 'button',
				text: 'Cancel',
				isPassword: false,
				isSensitiveInput: false,
				isSubmitControl: false,
				isSingleLineInput: false,
				isConnected: true,
			}
		)
		assert.equal(vCancel.decision, 'allow')

		// Duplicate submit guard
		const sendBtnMeta = {
			index: 6,
			tagName: 'button',
			type: 'submit',
			text: 'Send',
			isPassword: false,
			isSensitiveInput: false,
			isSubmitControl: true,
			isSingleLineInput: false,
			formAction: '/api/messages',
			formMethod: 'POST',
			isConnected: true,
		}
		gate.recordExecuted('click_element_by_index', { index: 6 }, sendBtnMeta)
		const vDup = gate.assess('click_element_by_index', { index: 6 }, sendBtnMeta)
		assert.equal(vDup.decision, 'confirm')
		assert.equal(vDup.category, 'duplicate_submit')

		// Fail-closed when no confirmation callback exists
		const approvedFailClosed = await gate.confirm({
			toolName: 'click_element_by_index',
			input: { index: 3 },
			verdict: vDel,
		})
		assert.equal(approvedFailClosed, false)

		// Fallback to onAskUser parses affirmative/negative answers
		assert.equal(isAffirmativeConfirmation('确认'), true)
		assert.equal(isAffirmativeConfirmation('no'), false)
		const approvedViaAsk = await gate.confirm(
			{ toolName: 'click_element_by_index', input: { index: 3 }, verdict: vDel },
			async () => 'yes'
		)
		assert.equal(approvedViaAsk, true)
	})
})

describe('Phase 1: Password & Sensitive Field Masking in DOM Dehydration', () => {
	it('redacts password and credit-card values while preserving ordinary inputs', () => {
		assert.equal(isSensitiveFieldAttributes('input', { type: 'password' }), true)
		assert.equal(isSensitiveFieldAttributes('input', { autocomplete: 'cc-number' }), true)
		assert.equal(isSensitiveFieldAttributes('input', { type: 'text', name: 'username' }), false)

		const html = flatTreeToString({
			rootId: '0',
			map: {
				'0': {
					tagName: 'body',
					isVisible: true,
					children: ['1', '2', '3'],
				},
				'1': {
					tagName: 'input',
					isVisible: true,
					isInteractive: true,
					isTopElement: true,
					highlightIndex: 0,
					attributes: { type: 'text', name: 'user', value: 'alice' },
					children: [],
				},
				'2': {
					tagName: 'input',
					isVisible: true,
					isInteractive: true,
					isTopElement: true,
					highlightIndex: 1,
					attributes: { type: 'password', name: 'pass', value: 'hunter2secret' },
					children: [],
				},
				'3': {
					tagName: 'input',
					isVisible: true,
					isInteractive: true,
					isTopElement: true,
					highlightIndex: 2,
					attributes: { type: 'text', autocomplete: 'cc-number', value: '4111222233334444' },
					children: [],
				},
			},
		} as any)

		assert.ok(html.includes('value=alice'), 'Normal input value should remain visible')
		assert.ok(!html.includes('hunter2secret'), 'Password value must never appear in dehydrated DOM')
		assert.ok(!html.includes('4111222233334444'), 'Credit card value must never appear')
		assert.ok(
			html.includes('value=[REDACTED]'),
			'Sensitive value should be replaced with [REDACTED]'
		)
	})
})

describe('Phase 1: Dynamic waitForDomSettled', () => {
	it('resolves immediately when aborted or outside DOM', async () => {
		const ac = new AbortController()
		ac.abort()
		const t0 = performance.now()
		await waitForDomSettled({ quietMs: 500, maxWaitMs: 2000, signal: ac.signal })
		assert.ok(performance.now() - t0 < 50)
	})
})
