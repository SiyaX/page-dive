/**
 * Local <1ms DOM Semantic SafetyGate
 *
 * Independent of the Planner LLM (immune to Indirect Prompt Injection):
 * Uses real DOM element metadata (type, autocomplete, role, text, aria-label,
 * form submit semantics) to synchronously gate irreversible or sensitive actions
 * with Fail-Closed confirmation semantics.
 */
import type { ElementSafetyMeta } from '@page-agent/page-controller'

export type SafetyDecision = 'allow' | 'confirm' | 'deny'

export type SafetyCategory =
	| 'password'
	| 'credential'
	| 'payment'
	| 'destructive'
	| 'submit'
	| 'duplicate_submit'
	| 'multiline_input'
	| 'script'

export interface SafetyVerdict {
	decision: SafetyDecision
	reason: string
	category?: SafetyCategory
	/** When true, input values must be scrubbed from history, logs, and activity events */
	scrubInput?: boolean
}

export interface SafetyConfirmRequest {
	toolName: string
	input: Record<string, any>
	verdict: SafetyVerdict
	elementMeta?: ElementSafetyMeta | null
}

export interface SafetyGateConfig {
	/** Enable safety gate checks (defaults to true in realtime mode) */
	enabled?: boolean
	/**
	 * Custom confirmation prompt callback.
	 * If omitted, falls back to `agent.onAskUser`. If neither exists, fails closed (denies).
	 */
	onConfirm?: (request: SafetyConfirmRequest) => Promise<boolean>
	/** Extra custom keywords that should trigger user confirmation */
	extraDangerKeywords?: string[]
}

const CANCEL_OR_SAFE_RE =
	/^(?:cancel|close|dismiss|back|return|no|nevermind|取消|关闭|返回|算了|不了)$/i

const DESTRUCTIVE_RE =
	/\b(delete|remove|destroy|drop|purge|erase|wipe|uninstall|deactivate|terminate|revoke|clear all|reset all)\b|(?:删除|移除|销毁|注销|清空|彻底删除|解除绑定)/i

const PAYMENT_RE =
	/\b(pay|pay now|purchase|buy now|checkout|place order|confirm order|complete order|transfer|withdraw|donate|subscribe|charge)\b|(?:支付|立即支付|付款|下单|提交订单|确认订单|立即购买|转账|提现|扣款|充值)/i

const SEND_OR_SUBMIT_RE =
	/\b(send|publish|post|submit|confirm|approve|apply changes|save and send|sign|authorize)\b|(?:发送|发布|提交|确认提交|签发|授权)/i

const CREDENTIAL_TEXT_RE =
	/\b(password|passcode|otp|verification code|cvv|cvc|card number|secret key|api key|private key|token)\b|(?:密码|验证码|安全码|银行卡号|私钥|密钥)/i

const DANGEROUS_SCRIPT_RE =
	/\b(document\.cookie|localStorage|sessionStorage|indexedDB|fetch\s*\(|XMLHttpRequest|navigator\.sendBeacon|eval\s*\(|Function\s*\()\b/i

/**
 * Scrub sensitive text (e.g. password/credential input) before storing in history or logs.
 */
export function scrubSensitiveText(text: string, label = 'secret'): string {
	return `[redacted ${text.length} chars: ${label}]`
}

/**
 * Parse a free-form user answer (when falling back to `onAskUser`) into boolean confirmation.
 */
export function isAffirmativeConfirmation(answer: string): boolean {
	const norm = answer.trim().toLowerCase()
	return /^(y|yes|ok|okay|confirm|allow|approve|proceed|sure|go ahead|是|确认|同意|允许|继续|好|好的)$/.test(
		norm
	)
}

export class SafetyGate {
	#config: SafetyGateConfig
	#executedHighRiskClicks = new Set<string>()
	#extraDangerRegex: RegExp | null = null

	constructor(config: SafetyGateConfig = {}) {
		this.#config = config
		if (config.extraDangerKeywords && config.extraDangerKeywords.length > 0) {
			const escaped = config.extraDangerKeywords
				.map((k) => k.trim())
				.filter(Boolean)
				.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
			if (escaped.length > 0) {
				this.#extraDangerRegex = new RegExp(escaped.join('|'), 'i')
			}
		}
	}

	get enabled(): boolean {
		return this.#config.enabled !== false
	}

	/** Reset per-task state (e.g. duplicate submit memory) */
	reset(): void {
		this.#executedHighRiskClicks.clear()
	}

	/**
	 * Record an executed click/submit so accidental duplicate sends/charges are caught.
	 */
	recordExecuted(
		toolName: string,
		input: Record<string, any>,
		meta?: ElementSafetyMeta | null
	): void {
		if (toolName !== 'click_element_by_index' || !meta) return
		const label = this.#elementLabel(meta)
		if (
			meta.isSubmitControl ||
			SEND_OR_SUBMIT_RE.test(label) ||
			PAYMENT_RE.test(label) ||
			DESTRUCTIVE_RE.test(label)
		) {
			this.#executedHighRiskClicks.add(this.#clickFingerprint(meta))
		}
	}

	/**
	 * Synchronously evaluate an action (<1ms) using real DOM metadata.
	 */
	assess(
		toolName: string,
		input: Record<string, any>,
		meta?: ElementSafetyMeta | null
	): SafetyVerdict {
		if (!this.enabled) {
			return { decision: 'allow', reason: 'Safety gate disabled' }
		}

		// Read-only / non-mutating tools pass immediately
		if (
			toolName === 'done' ||
			toolName === 'wait' ||
			toolName === 'ask_user' ||
			toolName === 'scroll' ||
			toolName === 'scroll_horizontally'
		) {
			return { decision: 'allow', reason: 'Non-destructive action' }
		}

		// Layer 1: Script execution guard
		if (toolName === 'execute_javascript') {
			const script = String(input.script ?? '')
			if (DANGEROUS_SCRIPT_RE.test(script)) {
				return {
					decision: 'confirm',
					category: 'script',
					reason: 'JavaScript execution accesses sensitive storage, cookies, or network APIs',
				}
			}
			return {
				decision: 'confirm',
				category: 'script',
				reason: 'Arbitrary JavaScript execution requires user confirmation',
			}
		}

		// Layer 2: Text input checks (password, credentials, multiline submit injection)
		if (toolName === 'input_text') {
			const text = String(input.text ?? '')
			const label = meta ? this.#elementLabel(meta) : ''

			if (meta?.isPassword) {
				return {
					decision: 'confirm',
					category: 'password',
					reason: 'Entering text into a password field requires confirmation',
					scrubInput: true,
				}
			}

			if (meta?.isSensitiveInput || (label && CREDENTIAL_TEXT_RE.test(label))) {
				return {
					decision: 'confirm',
					category: 'credential',
					reason: `Entering sensitive data into "${label || 'protected field'}" requires confirmation`,
					scrubInput: true,
				}
			}

			if (meta?.isSingleLineInput && /[\r\n]/.test(text)) {
				return {
					decision: 'confirm',
					category: 'multiline_input',
					reason: 'Input text contains line breaks that may unexpectedly submit a form',
				}
			}

			return { decision: 'allow', reason: 'Ordinary text input' }
		}

		// Layer 3 & 4: Click semantic risk floor + duplicate submit guard
		if (toolName === 'click_element_by_index') {
			if (!meta) {
				return { decision: 'allow', reason: 'No element metadata available' }
			}

			const label = this.#elementLabel(meta)
			const trimmedText = (meta.text || meta.ariaLabel || '').trim()

			// Explicitly safe cancel/close controls never need friction
			if (trimmedText && CANCEL_OR_SAFE_RE.test(trimmedText)) {
				return { decision: 'allow', reason: 'Safe cancel/dismiss control' }
			}

			// Duplicate submit / resend guard
			const fp = this.#clickFingerprint(meta)
			if (this.#executedHighRiskClicks.has(fp)) {
				return {
					decision: 'confirm',
					category: 'duplicate_submit',
					reason: `Already triggered "${trimmedText || meta.tagName}" in this task; confirm to avoid duplicate submission`,
				}
			}

			if (PAYMENT_RE.test(label)) {
				return {
					decision: 'confirm',
					category: 'payment',
					reason: `Action "${trimmedText || label}" appears to trigger a payment or purchase`,
				}
			}

			if (DESTRUCTIVE_RE.test(label)) {
				return {
					decision: 'confirm',
					category: 'destructive',
					reason: `Action "${trimmedText || label}" appears destructive or irreversible`,
				}
			}

			if (this.#extraDangerRegex && this.#extraDangerRegex.test(label)) {
				return {
					decision: 'confirm',
					category: 'destructive',
					reason: `Action "${trimmedText || label}" matched configured danger keyword`,
				}
			}

			if (meta.isSubmitControl && (SEND_OR_SUBMIT_RE.test(label) || meta.formMethod === 'POST')) {
				return {
					decision: 'confirm',
					category: 'submit',
					reason: `Submitting form via "${trimmedText || 'submit button'}" requires confirmation`,
				}
			}

			if (
				(meta.tagName === 'button' || meta.role === 'button') &&
				SEND_OR_SUBMIT_RE.test(trimmedText)
			) {
				return {
					decision: 'confirm',
					category: 'submit',
					reason: `Action "${trimmedText}" may send or publish external data`,
				}
			}
		}

		return { decision: 'allow', reason: 'Passed local DOM safety checks' }
	}

	/**
	 * Ask for confirmation (Fail-Closed if no handler is configured).
	 */
	async confirm(
		request: SafetyConfirmRequest,
		fallbackAskUser?: (question: string) => Promise<string>
	): Promise<boolean> {
		if (this.#config.onConfirm) {
			try {
				return await this.#config.onConfirm(request)
			} catch {
				return false
			}
		}

		if (fallbackAskUser) {
			try {
				const target =
					request.elementMeta?.text || request.elementMeta?.ariaLabel || request.toolName
				const answer = await fallbackAskUser(
					`[Safety Confirmation] ${request.verdict.reason} (target: ${target}). Proceed? (yes/no)`
				)
				return isAffirmativeConfirmation(answer)
			} catch {
				return false
			}
		}

		// Fail-Closed: without a confirmation channel, refuse high-risk actions
		return false
	}

	#elementLabel(meta: ElementSafetyMeta): string {
		return [meta.text, meta.ariaLabel, meta.placeholder, meta.name, meta.id]
			.filter(Boolean)
			.join(' ')
			.trim()
	}

	#clickFingerprint(meta: ElementSafetyMeta): string {
		const normalizedText = (meta.text || meta.ariaLabel || '').trim().toLowerCase()
		return `${meta.tagName}:${meta.index}:${meta.formAction || ''}:${normalizedText}`
	}
}
