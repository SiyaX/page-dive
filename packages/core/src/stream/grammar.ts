/**
 * Action-First single-line command grammar for Phase 1 realtime streaming.
 *
 * Line 1 (action — executed immediately on newline):
 *   click #N
 *   type #N "text"
 *   select #N "option"
 *   scroll down|up [num_pages] [#N]
 *   scroll left|right [pixels] [#N]
 *   wait [seconds]
 *   ask "question"
 *   done "summary"
 *   fail "reason"
 *   tool <tool_name> <json_args>
 *
 * Subsequent lines (optional reflection — parsed while action executes):
 *   @memory <text>
 *   @eval <text>
 *   @goal <text>
 */

export interface ParsedActionLine {
	kind: 'action'
	raw: string
	toolName: string
	input: Record<string, any>
}

export interface ParsedMetaLine {
	kind: 'meta'
	raw: string
	field: 'evaluation_previous_goal' | 'memory' | 'next_goal'
	value: string
}

export interface ParsedEmptyLine {
	kind: 'empty'
}

export interface ParsedRejectedLine {
	kind: 'rejected'
	raw: string
	reason: string
}

export type ParsedLine = ParsedActionLine | ParsedMetaLine | ParsedEmptyLine | ParsedRejectedLine

function parseIndexToken(token: string | undefined): number | null {
	if (!token) return null
	const m = /^#?(\d+)$/.exec(token.trim())
	if (!m) return null
	const idx = Number.parseInt(m[1], 10)
	return Number.isSafeInteger(idx) && idx >= 0 ? idx : null
}

/**
 * Parse a double-quoted (JSON-compatible) or single-quoted string starting at `input`.
 * Returns the unescaped string, or null if quotes are unclosed/malformed.
 */
function parseQuotedOrTail(input: string, allowUnquoted = false): string | null {
	const trimmed = input.trim()
	if (!trimmed) return allowUnquoted ? '' : null

	const first = trimmed[0]
	if (first === '"') {
		// Parse JSON string literal cleanly
		try {
			const parsed = JSON.parse(trimmed)
			if (typeof parsed === 'string') return parsed
		} catch {
			// Handle possible trailing comment or non-standard escape
		}
		if (trimmed.length >= 2 && trimmed.endsWith('"')) {
			return trimmed
				.slice(1, -1)
				.replace(/\\n/g, '\n')
				.replace(/\\t/g, '\t')
				.replace(/\\"/g, '"')
				.replace(/\\\\/g, '\\')
		}
		return null
	}

	if (first === "'") {
		if (trimmed.length >= 2 && trimmed.endsWith("'")) {
			return trimmed
				.slice(1, -1)
				.replace(/\\n/g, '\n')
				.replace(/\\t/g, '\t')
				.replace(/\\'/g, "'")
				.replace(/\\\\/g, '\\')
		}
		return null
	}

	return allowUnquoted ? trimmed : null
}

/**
 * Parse a single complete line produced by the streaming Action-First planner.
 */
export function parseCommandLine(rawLine: string): ParsedLine {
	const trimmed = rawLine.trim()
	if (!trimmed) return { kind: 'empty' }

	// Ignore markdown code fences or pure comments
	if (trimmed.startsWith('```') || trimmed.startsWith('//')) {
		return { kind: 'empty' }
	}

	// Reflection / metadata lines
	const metaMatch = /^@(eval|evaluation|memory|goal|next_goal)\s*:?\s*(.*)$/i.exec(trimmed)
	if (metaMatch) {
		const tag = metaMatch[1].toLowerCase()
		const value = metaMatch[2].trim()
		const field =
			tag === 'eval' || tag === 'evaluation'
				? 'evaluation_previous_goal'
				: tag === 'memory'
					? 'memory'
					: 'next_goal'
		return { kind: 'meta', raw: trimmed, field, value }
	}

	// Strip optional markdown bullet prefix (e.g. "- click #5")
	const normalized = trimmed.replace(/^[-*]\s+/, '')
	const verbMatch = /^([a-z_]+)(?:\s+(.*))?$/i.exec(normalized)
	if (!verbMatch) {
		return { kind: 'rejected', raw: trimmed, reason: 'Unrecognized command syntax' }
	}

	const verb = verbMatch[1].toLowerCase()
	const rest = (verbMatch[2] ?? '').trim()

	switch (verb) {
		case 'click': {
			const idx = parseIndexToken(rest.split(/\s+/)[0])
			if (idx === null) {
				return { kind: 'rejected', raw: trimmed, reason: 'click requires a valid #index' }
			}
			return {
				kind: 'action',
				raw: trimmed,
				toolName: 'click_element_by_index',
				input: { index: idx },
			}
		}

		case 'type':
		case 'input': {
			const m = /^(#?\d+)\s+([\s\S]+)$/.exec(rest)
			if (!m) {
				return { kind: 'rejected', raw: trimmed, reason: 'type requires #index and text' }
			}
			const idx = parseIndexToken(m[1])
			const text = parseQuotedOrTail(m[2], true)
			if (idx === null || text === null) {
				return { kind: 'rejected', raw: trimmed, reason: 'Invalid type arguments' }
			}
			return {
				kind: 'action',
				raw: trimmed,
				toolName: 'input_text',
				input: { index: idx, text },
			}
		}

		case 'select': {
			const m = /^(#?\d+)\s+([\s\S]+)$/.exec(rest)
			if (!m) {
				return { kind: 'rejected', raw: trimmed, reason: 'select requires #index and option text' }
			}
			const idx = parseIndexToken(m[1])
			const text = parseQuotedOrTail(m[2], true)
			if (idx === null || text === null) {
				return { kind: 'rejected', raw: trimmed, reason: 'Invalid select arguments' }
			}
			return {
				kind: 'action',
				raw: trimmed,
				toolName: 'select_dropdown_option',
				input: { index: idx, text },
			}
		}

		case 'scroll': {
			const tokens = rest.split(/\s+/).filter(Boolean)
			const dir = (tokens[0] || '').toLowerCase()

			if (dir === 'down' || dir === 'up') {
				let numPages = 1
				let index: number | undefined
				for (const tok of tokens.slice(1)) {
					if (tok.startsWith('#')) {
						const parsedIdx = parseIndexToken(tok)
						if (parsedIdx !== null) index = parsedIdx
					} else {
						const num = Number.parseFloat(tok)
						if (!Number.isNaN(num) && num >= 0 && num <= 10) {
							numPages = num
						}
					}
				}
				return {
					kind: 'action',
					raw: trimmed,
					toolName: 'scroll',
					input: {
						down: dir === 'down',
						num_pages: numPages,
						...(index !== undefined ? { index } : {}),
					},
				}
			}

			if (dir === 'left' || dir === 'right') {
				let pixels = 400
				let index: number | undefined
				for (const tok of tokens.slice(1)) {
					if (tok.startsWith('#')) {
						const parsedIdx = parseIndexToken(tok)
						if (parsedIdx !== null) index = parsedIdx
					} else {
						const num = Number.parseInt(tok, 10)
						if (!Number.isNaN(num) && num >= 0) {
							pixels = num
						}
					}
				}
				return {
					kind: 'action',
					raw: trimmed,
					toolName: 'scroll_horizontally',
					input: {
						right: dir === 'right',
						pixels,
						...(index !== undefined ? { index } : {}),
					},
				}
			}

			return {
				kind: 'rejected',
				raw: trimmed,
				reason: 'scroll direction must be down, up, left, or right',
			}
		}

		case 'wait': {
			const parsed = rest ? Number.parseFloat(rest.split(/\s+/)[0]) : 1
			const seconds = Number.isNaN(parsed) ? 1 : Math.min(10, Math.max(1, parsed))
			return {
				kind: 'action',
				raw: trimmed,
				toolName: 'wait',
				input: { seconds },
			}
		}

		case 'ask': {
			const question = parseQuotedOrTail(rest, true)
			if (!question) {
				return { kind: 'rejected', raw: trimmed, reason: 'ask requires a question' }
			}
			return {
				kind: 'action',
				raw: trimmed,
				toolName: 'ask_user',
				input: { question },
			}
		}

		case 'done': {
			const text = parseQuotedOrTail(rest, true) ?? 'Task completed'
			return {
				kind: 'action',
				raw: trimmed,
				toolName: 'done',
				input: { text: text || 'Task completed', success: true },
			}
		}

		case 'fail': {
			const text = parseQuotedOrTail(rest, true) ?? 'Task failed'
			return {
				kind: 'action',
				raw: trimmed,
				toolName: 'done',
				input: { text: text || 'Task failed', success: false },
			}
		}

		case 'tool': {
			const m = /^([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(rest)
			if (!m) {
				return { kind: 'rejected', raw: trimmed, reason: 'tool requires a name and JSON args' }
			}
			const toolName = m[1]
			const argsStr = (m[2] ?? '{}').trim() || '{}'
			try {
				const parsedArgs = JSON.parse(argsStr)
				if (parsedArgs === null || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
					return { kind: 'rejected', raw: trimmed, reason: 'tool args must be a JSON object' }
				}
				return {
					kind: 'action',
					raw: trimmed,
					toolName,
					input: parsedArgs,
				}
			} catch {
				return { kind: 'rejected', raw: trimmed, reason: 'Invalid JSON args for tool command' }
			}
		}

		default:
			return { kind: 'rejected', raw: trimmed, reason: `Unknown verb "${verb}"` }
	}
}
