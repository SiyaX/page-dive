export interface DomSettledOptions {
	/** Quiet window without relevant DOM mutations before resolving (ms). @default 120 */
	quietMs?: number
	/** Maximum total wait time before resolving regardless of mutations (ms). @default 1200 */
	maxWaitMs?: number
	/** Initial delay before starting quiet window so microtasks/rAF can flush (ms). @default 32 */
	initialDelayMs?: number
	/** Optional AbortSignal to stop waiting immediately */
	signal?: AbortSignal
}

const IGNORED_CONTAINER_IDS = new Set([
	'playwright-highlight-container',
	'page-agent-runtime_simulator-mask',
])

function isIgnoredNode(node: Node | null): boolean {
	let cur: Node | null = node
	while (cur) {
		if (cur.nodeType === 1) {
			const el = cur as Element
			if (IGNORED_CONTAINER_IDS.has(el.id) || el.hasAttribute('data-page-agent-ignore')) {
				return true
			}
		}
		cur = cur.parentNode
	}
	return false
}

function isRelevantMutation(mutation: MutationRecord): boolean {
	if (isIgnoredNode(mutation.target)) return false
	if (mutation.type === 'attributes') {
		const attr = mutation.attributeName
		if (attr === 'data-page-agent-not-interactive') return false
	}
	return true
}

/**
 * Wait until the DOM becomes quiet for `quietMs` (or until `maxWaitMs` elapses).
 * Replaces hardcoded sleep delays after DOM actions in realtime mode while
 * still giving SPA frameworks (React/Vue) time to flush asynchronous renders.
 */
export function waitForDomSettled(options: DomSettledOptions = {}): Promise<void> {
	const { quietMs = 120, maxWaitMs = 1200, initialDelayMs = 32, signal } = options

	if (signal?.aborted) return Promise.resolve()

	if (
		typeof document === 'undefined' ||
		!document.documentElement ||
		typeof MutationObserver === 'undefined'
	) {
		return Promise.resolve()
	}

	return new Promise<void>((resolve) => {
		let settled = false
		let quietTimer: ReturnType<typeof setTimeout> | null = null
		let maxTimer: ReturnType<typeof setTimeout> | null = null
		let initialTimer: ReturnType<typeof setTimeout> | null = null
		let observer: MutationObserver | null = null

		const cleanup = () => {
			if (settled) return
			settled = true
			if (quietTimer !== null) clearTimeout(quietTimer)
			if (maxTimer !== null) clearTimeout(maxTimer)
			if (initialTimer !== null) clearTimeout(initialTimer)
			observer?.disconnect()
			signal?.removeEventListener('abort', onAbort)
			resolve()
		}

		const onAbort = () => cleanup()
		signal?.addEventListener('abort', onAbort, { once: true })

		const resetQuietTimer = () => {
			if (settled) return
			if (quietTimer !== null) clearTimeout(quietTimer)
			quietTimer = setTimeout(cleanup, quietMs)
		}

		observer = new MutationObserver((mutations) => {
			for (const m of mutations) {
				if (isRelevantMutation(m)) {
					resetQuietTimer()
					return
				}
			}
		})

		observer.observe(document.documentElement, {
			childList: true,
			subtree: true,
			attributes: true,
			characterData: true,
		})

		maxTimer = setTimeout(cleanup, Math.max(maxWaitMs, initialDelayMs + quietMs))

		// Let at least one frame / microtask flush before starting the quiet countdown
		if (typeof requestAnimationFrame === 'function') {
			requestAnimationFrame(() => {
				if (settled) return
				initialTimer = setTimeout(resetQuietTimer, initialDelayMs)
			})
		} else {
			initialTimer = setTimeout(resetQuietTimer, initialDelayMs)
		}
	})
}
