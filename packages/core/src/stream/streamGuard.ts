/**
 * StreamGuard & StreamLineParser
 *
 * Adapted from Freefall's stream_guard.py / LineParser:
 * 1. Deduplicates overlapping chunks on retries and detects prefix divergence
 *    against already-committed/executed text so two different plans never mix.
 * 2. Emits only complete newline-terminated lines while streaming.
 * 3. Discards any unclosed trailing buffer when `truncated === true` (max_tokens)
 *    to prevent half-written commands (e.g. `type #3 "1000"` -> `type #3 "10"`)
 *    from ever being executed.
 */
import type { StreamChunk } from '@page-agent/llms'

export class StreamGuard {
	#attempt = 0
	#cursor = 0
	#committedPrefix = ''
	#retryBuffer = ''
	#diverged = false

	get diverged(): boolean {
		return this.#diverged
	}

	/**
	 * Record raw line text (including trailing newline) that has already been
	 * dispatched/committed for execution. If a retry later diverges from this
	 * prefix, the guard trips `diverged = true`.
	 */
	commit(text: string): void {
		this.#committedPrefix += text
	}

	/**
	 * Filter an incoming stream chunk and return only safe, non-duplicate delta text.
	 */
	accept(chunk: StreamChunk): string {
		if (this.#diverged || !chunk.delta) return ''

		// New retry attempt
		if (chunk.attempt > this.#attempt) {
			this.#attempt = chunk.attempt
			this.#cursor = 0
			this.#retryBuffer = ''
		} else if (chunk.attempt < this.#attempt) {
			// Stale chunk from an older attempt
			return ''
		}

		// Deduplicate overlapping offsets within the same attempt
		let delta = chunk.delta
		if (chunk.offset < this.#cursor) {
			const overlap = this.#cursor - chunk.offset
			if (overlap >= delta.length) return ''
			delta = delta.slice(overlap)
		}
		this.#cursor = Math.max(this.#cursor, chunk.offset + chunk.delta.length)

		// If nothing has been committed yet, emit freely
		if (!this.#committedPrefix) {
			return delta
		}

		// If we are on a retry attempt and already committed some prefix, verify alignment
		if (this.#attempt > 0) {
			const prevLen = this.#retryBuffer.length
			this.#retryBuffer += delta

			const committedLen = this.#committedPrefix.length
			const compareLen = Math.min(this.#retryBuffer.length, committedLen)
			if (this.#retryBuffer.slice(0, compareLen) !== this.#committedPrefix.slice(0, compareLen)) {
				this.#diverged = true
				return ''
			}

			// Still catching up to the committed prefix — don't re-emit already executed lines
			if (this.#retryBuffer.length <= committedLen) {
				return ''
			}

			// Crossed past the committed prefix: emit only the newly revealed suffix
			const emitStart = Math.max(prevLen, committedLen)
			return this.#retryBuffer.slice(emitStart)
		}

		return delta
	}
}

export class StreamLineParser {
	#buffer = ''

	/**
	 * Push a text delta and return every complete line terminated by `\n`.
	 */
	push(delta: string): string[] {
		if (!delta) return []
		this.#buffer += delta
		const lines: string[] = []
		let idx = this.#buffer.indexOf('\n')
		while (idx !== -1) {
			const line = this.#buffer.slice(0, idx).replace(/\r$/, '')
			lines.push(line)
			this.#buffer = this.#buffer.slice(idx + 1)
			idx = this.#buffer.indexOf('\n')
		}
		return lines
	}

	/**
	 * Flush any remaining unclosed line at stream end.
	 * When `truncated` is true (finish_reason === 'length'), discard the trailing
	 * buffer to protect against half-written commands.
	 */
	finish(truncated: boolean): string[] {
		const remaining = this.#buffer.replace(/\r$/, '')
		this.#buffer = ''
		if (truncated || !remaining.trim()) return []
		return [remaining]
	}
}
