/**
 * OpenAI Client implementation
 */
import * as z from 'zod/v4'

import { InvokeError, InvokeErrorTypes } from './errors'
import type {
	InvokeOptions,
	InvokeResult,
	LLMClient,
	Message,
	ResolvedLLMConfig,
	StreamChunk,
	StreamOptions,
	StreamResult,
	Tool,
} from './types'
import { modelPatch, zodToOpenAITool } from './utils'

/**
 * Client for OpenAI compatible APIs8画
 */
export class OpenAIClient implements LLMClient {
	config: ResolvedLLMConfig
	private fetch: typeof globalThis.fetch

	constructor(config: ResolvedLLMConfig) {
		this.config = config
		this.fetch = config.customFetch
	}

	/**
	 * Invoke a chat completion expecting a tool call, validate the arguments,
	 * execute the matched tool, and return the result with usage metadata.
	 *
	 * Steps:
	 * - 1. Convert tools to OpenAI format and build/patch the request body.
	 * - 2. Send the POST request to `/chat/completions`.
	 * - 3. Validate the HTTP status and handle HTTP errors.
	 * - 4. Parse, normalize, and validate the response, tool call, and arguments.
	 * - 5. Execute the matched tool with the validated input.
	 * - 6. Return the `InvokeResult` with tool output, usage, and raw payloads.
	 */
	async invoke(
		messages: Message[],
		tools: Record<string, Tool>,
		abortSignal?: AbortSignal,
		options?: InvokeOptions
	): Promise<InvokeResult> {
		abortSignal?.throwIfAborted()

		// 1. Convert tools to OpenAI format and build/patch the request body
		const openaiTools = Object.entries(tools).map(([name, t]) => zodToOpenAITool(name, t))

		let toolChoice: unknown = 'required'
		if (options?.toolChoiceName && !this.config.disableNamedToolChoice) {
			toolChoice = { type: 'function', function: { name: options.toolChoiceName } }
		}

		const requestBody: Record<string, unknown> = {
			model: this.config.model,
			messages,
			tools: openaiTools,
			parallel_tool_calls: false,
			tool_choice: toolChoice,
		}
		// Only sent if the caller explicitly set it. Most new models throw if this is set.
		if (this.config.temperature !== undefined) {
			requestBody.temperature = this.config.temperature
		}

		modelPatch(requestBody, this.config.baseURL)

		let transformedBody: Record<string, unknown> | undefined
		try {
			transformedBody = this.config.transformRequestBody(requestBody)
		} catch (error) {
			throw new InvokeError(
				InvokeErrorTypes.CONFIG_ERROR,
				`transformRequestBody failed: ${(error as Error).message}`,
				error
			)
		}
		const finalRequestBody = transformedBody ?? requestBody

		// 2. Call API
		let response: Response
		try {
			response = await this.fetch(`${this.config.baseURL}/chat/completions`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					...(this.config.apiKey && { Authorization: `Bearer ${this.config.apiKey}` }),
				},
				body: JSON.stringify(finalRequestBody),
				signal: abortSignal,
			})
		} catch (error: unknown) {
			if ((error as any)?.name === 'AbortError') throw error
			console.error(error)
			throw new InvokeError(InvokeErrorTypes.NETWORK_ERROR, 'Network request failed', error)
		}

		// 3. Handle HTTP errors
		if (!response.ok) {
			await this.#throwHttpError(response)
		}

		// 4. Parse and validate response
		let data: any
		try {
			data = await response.json()
		} catch (error) {
			if ((error as any)?.name === 'AbortError') throw error
			throw new InvokeError(
				InvokeErrorTypes.INVALID_RESPONSE,
				'Response body is not valid JSON',
				error
			)
		}

		const choice = data.choices?.[0]
		if (!choice) {
			throw new InvokeError(InvokeErrorTypes.INVALID_SCHEMA, 'No choices in response', data)
		}

		// Check finish_reason
		switch (choice.finish_reason) {
			case 'tool_calls':
			case 'function_call': // gemini
			case 'stop': // some models use this even with tool calls
				break
			case 'length':
				throw new InvokeError(
					InvokeErrorTypes.CONTEXT_LENGTH,
					'Response truncated: max tokens reached',
					undefined,
					data
				)
			case 'content_filter':
				throw new InvokeError(
					InvokeErrorTypes.CONTENT_FILTER,
					'Content filtered by safety system',
					undefined,
					data
				)
			default:
				throw new InvokeError(
					InvokeErrorTypes.INVALID_SCHEMA,
					`Unexpected finish_reason: ${choice.finish_reason}`,
					undefined,
					data
				)
		}

		// Apply normalizeResponse if provided (for fixing format issues automatically)
		const normalizedData = options?.normalizeResponse ? options.normalizeResponse(data) : data
		const normalizedChoice = (normalizedData as any).choices?.[0]

		// Get tool name from response
		const toolCallName = normalizedChoice?.message?.tool_calls?.[0]?.function?.name
		if (!toolCallName) {
			throw new InvokeError(
				InvokeErrorTypes.NO_TOOL_CALL,
				'No tool call found in response',
				undefined,
				data
			)
		}

		const tool = tools[toolCallName]
		if (!tool) {
			throw new InvokeError(
				InvokeErrorTypes.UNKNOWN,
				`Tool "${toolCallName}" not found in tools`,
				undefined,
				data
			)
		}

		// Extract and parse tool arguments
		const argString = normalizedChoice.message?.tool_calls?.[0]?.function?.arguments
		if (!argString) {
			throw new InvokeError(
				InvokeErrorTypes.INVALID_TOOL_ARGS,
				'No tool call arguments found',
				undefined,
				data
			)
		}

		let parsedArgs: unknown
		try {
			parsedArgs = JSON.parse(argString)
		} catch (error) {
			throw new InvokeError(
				InvokeErrorTypes.INVALID_TOOL_ARGS,
				'Failed to parse tool arguments as JSON',
				error,
				data
			)
		}

		// Validate with schema
		const validation = tool.inputSchema.safeParse(parsedArgs)
		if (!validation.success) {
			console.error(z.prettifyError(validation.error))
			throw new InvokeError(
				InvokeErrorTypes.INVALID_TOOL_ARGS,
				'Tool arguments validation failed',
				validation.error,
				data
			)
		}
		const toolInput = validation.data

		// 5. Execute tool
		let toolResult: unknown
		try {
			toolResult = await tool.execute(toolInput)
		} catch (error: unknown) {
			if ((error as any)?.name === 'AbortError') throw error
			throw new InvokeError(
				InvokeErrorTypes.TOOL_EXECUTION_ERROR,
				`Tool execution failed: ${(error as Error)?.message}`,
				error,
				data
			)
		}

		// 6. Return the InvokeResult with tool output, usage, and raw payloads
		return {
			toolCall: {
				name: toolCallName,
				args: toolInput,
			},
			toolResult,
			usage: {
				promptTokens: data.usage?.prompt_tokens ?? 0,
				completionTokens: data.usage?.completion_tokens ?? 0,
				totalTokens: data.usage?.total_tokens ?? 0,
				cachedTokens: data.usage?.prompt_tokens_details?.cached_tokens,
				reasoningTokens: data.usage?.completion_tokens_details?.reasoning_tokens,
			},
			rawResponse: data,
			rawRequest: finalRequestBody,
		}
	}

	/**
	 * Stream a chat completion via Server-Sent Events (SSE), yielding incremental
	 * chunks and returning the final aggregated result.
	 *
	 * Steps:
	 * - 1. Build and patch the streaming request body.
	 * - 2. Send the streaming POST request to `/chat/completions`.
	 * - 3. Validate the HTTP status and response stream body.
	 * - 4. Initialize the stream reader, accumulator state, and SSE line parser.
	 * - 5. Read and decode the SSE stream, yielding chunks and flushing trailing data.
	 * - 6. Return the final aggregated `StreamResult`.
	 */
	async *stream(
		messages: Message[],
		abortSignal?: AbortSignal,
		options?: StreamOptions,
		attempt = 0
	): AsyncGenerator<StreamChunk, StreamResult, void> {
		abortSignal?.throwIfAborted()

		// 1. Build and patch the streaming request body
		const requestBody: Record<string, unknown> = {
			model: this.config.model,
			messages,
			stream: true,
			stream_options: { include_usage: true },
			...(options?.maxTokens !== undefined && { max_tokens: options.maxTokens }),
			...(options?.stop && options.stop.length > 0 && { stop: options.stop }),
		}
		if (this.config.temperature !== undefined) {
			requestBody.temperature = this.config.temperature
		}

		modelPatch(requestBody, this.config.baseURL)

		let transformedBody: Record<string, unknown> | undefined
		try {
			transformedBody = this.config.transformRequestBody?.(requestBody)
		} catch (error) {
			throw new InvokeError(
				InvokeErrorTypes.CONFIG_ERROR,
				`transformRequestBody failed: ${(error as Error).message}`,
				error
			)
		}
		const finalRequestBody = transformedBody ?? requestBody

		// 2. Send the streaming POST request to /chat/completions
		let response: Response
		try {
			response = await this.fetch(`${this.config.baseURL}/chat/completions`, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Accept: 'text/event-stream',
					...(this.config.apiKey && { Authorization: `Bearer ${this.config.apiKey}` }),
				},
				body: JSON.stringify(finalRequestBody),
				signal: abortSignal,
			})
		} catch (error: unknown) {
			if ((error as any)?.name === 'AbortError') throw error
			console.error(error)
			throw new InvokeError(InvokeErrorTypes.NETWORK_ERROR, 'Network request failed', error)
		}

		// 3. Validate HTTP status and response stream body
		if (!response.ok) {
			await this.#throwHttpError(response)
		}

		if (!response.body) {
			throw new InvokeError(InvokeErrorTypes.NETWORK_ERROR, 'Streaming response body is empty')
		}

		// 4. Initialize stream reader, accumulator state, and SSE line parser
		const reader = response.body.getReader()
		const decoder = new TextDecoder('utf-8')

		let sseBuffer = ''
		let content = ''
		let offset = 0
		let finishReason: string | null = null
		const usage: InvokeResult['usage'] = {
			promptTokens: 0,
			completionTokens: 0,
			totalTokens: 0,
		}

		/**
		 * Parse a single SSE line into a `StreamChunk`, `'DONE'` sentinel, or `null` if ignored.
		 *
		 * Steps:
		 * - 1. Filter out non-`data:` lines, extract the payload, and handle `[DONE]`.
		 * - 2. Parse the JSON payload, ignoring malformed events.
		 * - 3. Update accumulated token usage metrics if present.
		 * - 4. Handle usage-only events that have no `choices[0]` entry.
		 * - 5. Record `finish_reason` and fail fast on safety content filtering.
		 * - 6. Build the `StreamChunk` and advance accumulated content and offset.
		 */
		const parseOpenaiSseLine = (rawLine: string): StreamChunk | 'DONE' | null => {
			// 1. Filter out non-data lines, extract the payload, and handle [DONE]
			const line = rawLine.trim()
			if (!line || line.startsWith(':')) return null
			if (!line.startsWith('data:')) return null

			const payload = line.slice(5).trim()
			if (!payload) return null
			if (payload === '[DONE]') return 'DONE'

			// 2. Parse the JSON payload, ignoring malformed events
			let parsed: any
			try {
				parsed = JSON.parse(payload)
			} catch {
				return null
			}

			// 3. Update accumulated token usage metrics if present
			if (parsed.usage) {
				usage.promptTokens = parsed.usage.prompt_tokens ?? usage.promptTokens
				usage.completionTokens = parsed.usage.completion_tokens ?? usage.completionTokens
				usage.totalTokens = parsed.usage.total_tokens ?? usage.totalTokens
				if (parsed.usage.prompt_tokens_details?.cached_tokens !== undefined) {
					usage.cachedTokens = parsed.usage.prompt_tokens_details.cached_tokens
				}
				if (parsed.usage.completion_tokens_details?.reasoning_tokens !== undefined) {
					usage.reasoningTokens = parsed.usage.completion_tokens_details.reasoning_tokens
				}
			}

			// 4. Handle usage-only events that have no choices[0] entry
			const choice = parsed.choices?.[0]
			if (!choice) {
				return parsed.usage ? { delta: '', offset, attempt, usage: { ...usage } } : null
			}

			// 5. Record finish_reason and fail fast on safety content filtering
			if (choice.finish_reason) {
				finishReason = choice.finish_reason
				if (finishReason === 'content_filter') {
					throw new InvokeError(
						InvokeErrorTypes.CONTENT_FILTER,
						'Content filtered by safety system',
						undefined,
						parsed
					)
				}
			}

			// 6. Build the StreamChunk and advance accumulated content and offset
			const delta: string = choice.delta?.content ?? ''
			if (!delta && !choice.finish_reason && !parsed.usage) return null

			const chunk: StreamChunk = {
				delta,
				offset,
				attempt,
				...(choice.finish_reason ? { finishReason: choice.finish_reason } : {}),
				...(parsed.usage ? { usage: { ...usage } } : {}),
			}

			if (delta) {
				content += delta
				offset += delta.length
			}

			return chunk
		}

		// 5. Read and decode the SSE stream, yielding chunks until [DONE] or EOF
		try {
			while (true) {
				abortSignal?.throwIfAborted()

				const { done, value } = await reader.read()
				if (done) break

				// Decode chunk and process complete newline-delimited SSE lines
				sseBuffer += decoder.decode(value, { stream: true })
				let newlineIdx = sseBuffer.indexOf('\n')
				while (newlineIdx !== -1) {
					const rawLine = sseBuffer.slice(0, newlineIdx)
					sseBuffer = sseBuffer.slice(newlineIdx + 1)
					const parsed = parseOpenaiSseLine(rawLine)
					if (parsed === 'DONE') {
						return {
							content,
							finishReason,
							truncated: finishReason === 'length',
							usage,
							rawRequest: finalRequestBody,
						}
					}
					if (parsed) yield parsed
					newlineIdx = sseBuffer.indexOf('\n')
				}
			}

			// Flush any remaining decoder bytes / trailing SSE line without newline
			sseBuffer += decoder.decode()
			if (sseBuffer.trim()) {
				for (const rawLine of sseBuffer.split('\n')) {
					const parsed = parseOpenaiSseLine(rawLine)
					if (parsed === 'DONE') break
					if (parsed) yield parsed
				}
			}
		} catch (error: unknown) {
			if (error instanceof InvokeError) throw error
			if ((error as any)?.name === 'AbortError') throw error
			throw new InvokeError(InvokeErrorTypes.NETWORK_ERROR, 'Stream read failed', error)
		} finally {
			reader.releaseLock()
		}

		// 6. Return the final aggregated StreamResult
		return {
			content,
			finishReason,
			truncated: finishReason === 'length',
			usage,
			rawRequest: finalRequestBody,
		}
	}

	async #throwHttpError(response: Response): Promise<never> {
		let errorData: any
		try {
			errorData = await response.json()
		} catch (error) {
			if ((error as any)?.name === 'AbortError') throw error
		}
		const errorMessage = errorData?.error?.message || response.statusText

		if (response.status === 401 || response.status === 403) {
			throw new InvokeError(
				InvokeErrorTypes.AUTH_ERROR,
				`Authentication failed: ${errorMessage}`,
				errorData
			)
		}
		if (response.status === 429) {
			throw new InvokeError(
				InvokeErrorTypes.RATE_LIMIT,
				`Rate limit exceeded: ${errorMessage}`,
				errorData
			)
		}
		if (response.status >= 500) {
			throw new InvokeError(
				InvokeErrorTypes.SERVER_ERROR,
				`Server error: ${errorMessage}`,
				errorData
			)
		}
		throw new InvokeError(
			InvokeErrorTypes.UNKNOWN,
			`HTTP ${response.status}: ${errorMessage}`,
			errorData
		)
	}
}
