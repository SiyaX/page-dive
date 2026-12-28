/**
 * Instant Commands — 1ms zero-LLM fast path for unambiguous browser commands.
 *
 * Adapted from Freefall's instant.py:
 * Runs before any LLM request. Only matches standalone, full-string commands so
 * compound instructions like "scroll down and find the cheapest item" still go
 * to the planner LLM. Matched commands still pass through the exact same
 * SafetyGate before execution.
 */
import type { PageAgentTool } from '../tools'
import { parseCommandLine } from './grammar'

export interface InstantCommandMatch {
	raw: string
	toolName: string
	input: Record<string, any>
	/** Whether this command requires an indexed DOM tree before execution */
	requiresDomIndex: boolean
}

function clampPages(raw: string | undefined, fallback = 1): number {
	if (!raw) return fallback
	const n = Number.parseFloat(raw)
	if (Number.isNaN(n) || n <= 0) return fallback
	return Math.min(10, n)
}

/**
 * Attempt to match a standalone user instruction to an instant command (<1ms).
 * Returns null if the task should be handled by the planner LLM.
 */
export function matchInstantCommand(
	task: string,
	availableTools: Map<string, PageAgentTool>
): InstantCommandMatch | null {
	const trimmed = task.trim()
	if (!trimmed || trimmed.length > 200) return null

	// Clean trailing punctuation for natural phrasing (e.g. "scroll down.")
	const cleaned = trimmed.replace(/[.!?。！？]+$/g, '').trim()
	const lower = cleaned.toLowerCase()

	// 1. Vertical scroll (EN)
	if (availableTools.has('scroll')) {
		let m: RegExpExecArray | null

		if (/^(?:scroll\s+to\s+(?:the\s+)?bottom|go\s+to\s+(?:the\s+)?bottom)$/.exec(lower)) {
			return {
				raw: trimmed,
				toolName: 'scroll',
				input: { down: true, num_pages: 5 },
				requiresDomIndex: false,
			}
		}

		if (/^(?:scroll\s+to\s+(?:the\s+)?top|go\s+to\s+(?:the\s+)?top|back\s+to\s+top)$/.exec(lower)) {
			return {
				raw: trimmed,
				toolName: 'scroll',
				input: { down: false, num_pages: 5 },
				requiresDomIndex: false,
			}
		}

		m = /^(?:scroll\s+down|page\s+down)(?:\s+(\d+(?:\.\d+)?))?(?:\s*(?:pages?|screens?))?$/.exec(
			lower
		)
		if (m) {
			return {
				raw: trimmed,
				toolName: 'scroll',
				input: { down: true, num_pages: clampPages(m[1], 1) },
				requiresDomIndex: false,
			}
		}

		m = /^(?:scroll\s+up|page\s+up)(?:\s+(\d+(?:\.\d+)?))?(?:\s*(?:pages?|screens?))?$/.exec(lower)
		if (m) {
			return {
				raw: trimmed,
				toolName: 'scroll',
				input: { down: false, num_pages: clampPages(m[1], 1) },
				requiresDomIndex: false,
			}
		}

		// Vertical scroll (ZH)
		if (/^(?:滚到底部?|滑到底部?|拉到底部?|跳到底部?)$/.exec(cleaned)) {
			return {
				raw: trimmed,
				toolName: 'scroll',
				input: { down: true, num_pages: 5 },
				requiresDomIndex: false,
			}
		}

		if (/^(?:回到顶部?|滚到顶部?|滑到顶部?|返回顶部?)$/.exec(cleaned)) {
			return {
				raw: trimmed,
				toolName: 'scroll',
				input: { down: false, num_pages: 5 },
				requiresDomIndex: false,
			}
		}

		m = /^(?:向下|往下)(?:滚动?|滑动?|翻)(?:(\d+(?:\.\d+)?)\s*(?:页|屏))?$/.exec(cleaned)
		if (m) {
			return {
				raw: trimmed,
				toolName: 'scroll',
				input: { down: true, num_pages: clampPages(m[1], 1) },
				requiresDomIndex: false,
			}
		}

		m = /^(?:向上|往上)(?:滚动?|滑动?|翻)(?:(\d+(?:\.\d+)?)\s*(?:页|屏))?$/.exec(cleaned)
		if (m) {
			return {
				raw: trimmed,
				toolName: 'scroll',
				input: { down: false, num_pages: clampPages(m[1], 1) },
				requiresDomIndex: false,
			}
		}
	}

	// 2. Horizontal scroll (EN & ZH)
	if (availableTools.has('scroll_horizontally')) {
		let m = /^scroll\s+(left|right)(?:\s+(\d+))?(?:\s*px)?$/.exec(lower)
		if (m) {
			const pixels = m[2] ? Math.min(5000, Math.max(50, Number.parseInt(m[2], 10))) : 400
			return {
				raw: trimmed,
				toolName: 'scroll_horizontally',
				input: { right: m[1] === 'right', pixels },
				requiresDomIndex: false,
			}
		}

		m = /^(?:向|往)(左|右)(?:滚动?|滑动?)(?:\s*(\d+)\s*(?:px|像素)?)?$/.exec(cleaned)
		if (m) {
			const pixels = m[2] ? Math.min(5000, Math.max(50, Number.parseInt(m[2], 10))) : 400
			return {
				raw: trimmed,
				toolName: 'scroll_horizontally',
				input: { right: m[1] === '右', pixels },
				requiresDomIndex: false,
			}
		}
	}

	// 3. Explicit DSL command with element index (e.g. "click #5", "type #3 \"hello\"")
	if (/^(?:click|type|select)\s+#\d+/i.test(cleaned)) {
		const parsed = parseCommandLine(cleaned)
		if (parsed.kind === 'action' && availableTools.has(parsed.toolName)) {
			return {
				raw: trimmed,
				toolName: parsed.toolName,
				input: parsed.input,
				requiresDomIndex: true,
			}
		}
	}

	return null
}
