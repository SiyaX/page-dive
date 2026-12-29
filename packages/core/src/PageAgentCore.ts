/**
 * Copyright (C) 2025 Alibaba Group Holding Limited
 * Copyright (C) 2026 SimonLuvRamen
 * All rights reserved.
 */
import { InvokeError, LLM, type StreamResult, type Tool } from '@page-agent/llms'
import type { BrowserState, ElementSafetyMeta, PageController } from '@page-agent/page-controller'
import chalk from 'chalk'
import * as z from 'zod/v4'

import SYSTEM_PROMPT from './prompts/system_prompt.md?raw'
import { SafetyGate, scrubSensitiveText } from './safety'
import {
	type InstantCommandMatch,
	type ParsedActionLine,
	StreamGuard,
	StreamLineParser,
	buildRealtimeSystemPrompt,
	matchInstantCommand,
	parseCommandLine,
} from './stream'
import { tools } from './tools'
import type {
	AgentActivity,
	AgentConfig,
	AgentReflection,
	AgentStatus,
	AgentStepEvent,
	ExecutionResult,
	HistoricalEvent,
	MacroToolInput,
	MacroToolResult,
} from './types'
import { assert, fetchLlmsTxt, normalizeResponse, suppress, uid, waitFor } from './utils'

export { tool, type PageAgentTool, type ToolContext } from './tools'
export * from './safety'
export * from './stream'
export type * from './types'

export type PageAgentCoreConfig = AgentConfig & { pageController: PageController }

/**
 * AI agent for browser automation.
 *
 * @remarks
 * ## Re-act Agent Loop
 * - step
 *    - observe (gather information about current environment and context)
 *    - think (LLM calling)
 *      - reflection (evaluate history, generate memory, short-term planning)
 *      - action (give the action to approach the next goal)
 *    - act (execute the action)
 * - loop
 *
 * ## Event System
 * - `statuschange` - Agent status transitions (idle → running → completed/error/stopped)
 * - `historychange` - History events updated (persistent, part of agent memory)
 * - `activity` - Real-time activity feedback (transient, for UI only)
 * - `dispose` - Agent cleanup triggered
 *
 * ## Information Streams
 * 1. **History Events** (`history` array)
 *    - Persistent event stream that forms agent's memory
 *    - Included in LLM context across steps
 *    - Types: steps, observations, user takeovers, llm errors
 *
 * 2. **Activity Events** (via `activity` event)
 *    - Transient UI feedback during task execution
 *    - NOT included in LLM context
 *    - Types: thinking, executing, executed, retrying, error
 */
export class PageAgentCore extends EventTarget {
	readonly id = uid()
	readonly config: PageAgentCoreConfig & { maxSteps: number }
	readonly tools: typeof tools
	/** PageController for DOM operations */
	readonly pageController: PageController

	task = ''
	taskId = ''
	/** History events */
	history: HistoricalEvent[] = []
	/** Whether this agent has been disposed */
	disposed = false

	/**
	 * Called when the agent needs to ask the user questions.
	 * If unset, the `ask_user` tool will be disabled.
	 * Implementations should reject the promise when `signal` aborts.
	 * @example onAskUser: (q) => window.prompt(q) || ''
	 */
	onAskUser?: (question: string, options?: { signal: AbortSignal }) => Promise<string>

	#status: AgentStatus = 'idle'
	#llm: LLM
	#safetyGate: SafetyGate
	/**
	 * Task cancellation primitive: its signal reaches the LLM fetch, tools
	 * (via `ctx.signal`) and async callbacks. Aborted only by `stop`/`dispose`
	 * (during a task) or task setup, always WITHOUT a reason so `signal.reason`
	 * stays a standard `AbortError`.
	 */
	#abortController = new AbortController()
	#observations: string[] = []

	/** Resolves when the current run has fully settled. Awaited by `stop()`. */
	#running: Promise<void> = Promise.resolve()
	#lastResult: ExecutionResult | null = null

	/** internal states during a single task execution */
	#states = {
		/** Accumulated wait time in seconds */
		totalWaitTime: 0,
		/** For detecting navigation */
		lastURL: '',
		/** Browser state */
		browserState: null as BrowserState | null,
	}

	constructor(config: PageAgentCoreConfig) {
		super()

		this.config = { ...config, maxSteps: config.maxSteps ?? 40 }

		this.#llm = new LLM(this.config)
		this.#safetyGate = new SafetyGate({
			enabled: config.safety?.enabled ?? Boolean(config.realtime),
			onConfirm: config.safety?.onConfirm,
			extraDangerKeywords: config.safety?.extraDangerKeywords,
		})
		this.tools = new Map(tools)
		this.pageController = config.pageController

		this.#llm.addEventListener('retry', (e) => {
			const { attempt, maxAttempts, lastError } = (e as CustomEvent).detail
			this.#emitActivity({ type: 'retrying', attempt, maxAttempts })
			this.history.push({
				type: 'error',
				message: String(lastError),
				rawResponse: (lastError as InvokeError)?.rawResponse,
			})
			this.history.push({
				type: 'retry',
				message: `LLM retry attempt ${attempt} of ${maxAttempts}`,
				attempt,
				maxAttempts,
			})
			this.#emitHistoryChange()
		})

		if (this.config.customTools) {
			for (const [name, tool] of Object.entries(this.config.customTools)) {
				if (tool === null) {
					this.tools.delete(name)
					continue
				}
				this.tools.set(name, tool)
			}
		}

		if (!this.config.experimentalScriptExecutionTool) {
			this.tools.delete('execute_javascript')
		}
	}

	/** Get current agent status */
	get status(): AgentStatus {
		return this.#status
	}

	/** Result of the most recent run, or `null` before the first run completes. */
	get lastResult(): ExecutionResult | null {
		return this.#lastResult
	}

	/** Emit statuschange event */
	#emitStatusChange(): void {
		this.dispatchEvent(new Event('statuschange'))
	}

	/** Emit historychange event */
	#emitHistoryChange(pushHistoricalEvent?: HistoricalEvent): void {
		if (pushHistoricalEvent) this.history.push(pushHistoricalEvent)
		this.dispatchEvent(new Event('historychange'))
	}

	/**
	 * Emit activity event - for transient UI feedback
	 * @param activity - Current agent activity
	 */
	#emitActivity(activity: AgentActivity): void {
		this.dispatchEvent(new CustomEvent('activity', { detail: activity }))
	}

	/** Update status and emit event */
	#setStatus(status: AgentStatus): void {
		if (this.#status !== status) {
			this.#status = status
			this.#emitStatusChange()
		}
	}

	/**
	 * Push an observation message to the history event stream.
	 * This will be visible in <agent_history> and remain persistent in memory across steps.
	 * @experimental @internal
	 * @note history change will be emitted before next step starts
	 */
	pushObservation(content: string): void {
		this.#observations.push(content)
	}

	/**
	 * Stop the current task and wait until the run has fully settled (including lifecycle hooks).
	 * @note never await .stop() in a lifecycle hook.
	 */
	async stop(): Promise<void> {
		if (this.#status !== 'running') return
		this.#abortController.abort()
		await this.#running
	}

	/**
	 * Main entrance
	 * Execute a natural-language browser task end-to-end and return the final `ExecutionResult`.
	 * External errors (pre-checks/config/hooks) are thrown; internal agent errors are caught,
	 * recorded in history, and returned as a failed result.
	 *
	 * Steps:
	 * - 1. Run pre-checks and initialize per-task state, status, and UI mask.
	 * - 2. Run `onBeforeTask` and handle the Instant Commands fast path (zero LLM call, guarded by `SafetyGate`).
	 * - 3. Run instant actions if matched
	 * - 4. Run the main observe-think-act loop (settle DOM, observe state, run realtime or standard LLM step, record history, enforce `maxSteps`).
	 * - 5. Run `onAfterTask` and return the `ExecutionResult`.
	 * - 6. Propagate external errors and clean up highlights, mask, abort state, and final status in `finally`.
	 */
	async execute(task: string): Promise<ExecutionResult> {
		// 1. Run pre-checks and initialize per-task state, status, and UI mask
		if (this.disposed) throw new Error('PageAgent has been disposed. Create a new instance.')
		if (this.#status === 'running') throw new Error('A task is already running.')
		if (!task) throw new Error('Task is required')

		this.task = task
		this.taskId = uid()

		this.history = []
		this.#observations = []
		this.#safetyGate.reset()
		this.#states = { totalWaitTime: 0, lastURL: '', browserState: null }
		this.#abortController = new AbortController()
		const signal = this.#abortController.signal

		let resolveRunning!: () => void
		this.#running = new Promise<void>((r) => (resolveRunning = r))

		this.#setStatus('running')
		this.#emitHistoryChange()

		// Disable ask_user tool if onAskUser is not set
		if (!this.onAskUser) this.tools.delete('ask_user')

		const onBeforeTask = this.config.onBeforeTask
		const onAfterTask = this.config.onAfterTask

		let taskResult: ExecutionResult
		let finalStatus!: AgentStatus

		await suppress(() => this.pageController.showMask())

		// Graceful execution lifecycle
		try {
			// 2. Run onBeforeTask and handle the Instant Commands fast path (zero LLM call, guarded by SafetyGate)
			await onBeforeTask?.(this)

			// 3. Handle the Instant Commands fast path (zero LLM call, still gated by SafetyGate)
			const instantEnabled = this.config.enableInstantCommands ?? Boolean(this.config.realtime)
			const instant = instantEnabled ? matchInstantCommand(task, this.tools) : null
			if (instant) {
				const instantOutcome = await this.#runInstant(instant, signal)
				taskResult = instantOutcome.result
				finalStatus = instantOutcome.finalStatus
				await onAfterTask?.(this, taskResult)
				return taskResult
			}

			// 4. Run the main observe-think-act step loop
			const loopOutcome = await this.#runStepLoop(signal)
			taskResult = loopOutcome.result
			finalStatus = loopOutcome.finalStatus

			// 5. Run onAfterTask hook and return the ExecutionResult
			await onAfterTask?.(this, taskResult)

			return taskResult
		} catch (error) {
			// 6. Propagate external errors and always clean up UI, abort state, and final status
			this.#emitActivity({ type: 'error', message: String(error) })
			finalStatus = 'error'
			throw error
		} finally {
			await suppress(() => this.pageController.cleanUpHighlights())
			await suppress(() => this.pageController.hideMask())
			this.#abortController.abort()
			resolveRunning()
			this.#setStatus(finalStatus)
		}
	}

	/**
	 * Execute a matched instant command without invoking the LLM (still gated by `SafetyGate`).
	 */
	async #runInstant(
		instant: InstantCommandMatch,
		signal: AbortSignal
	): Promise<{ result: ExecutionResult; finalStatus: AgentStatus }> {
		let taskResult!: ExecutionResult
		let finalStatus!: AgentStatus
		let stepRecorded = false
		console.log(chalk.blue.bold('⚡️ Instant task: ' + instant.toolName + ' started'))
		try {
			signal.throwIfAborted()
			if (instant.requiresDomIndex) {
				await this.pageController.updateTree()
			}
			const exec = await this.#executeGuardedTool(instant.toolName, instant.input)
			this.#emitHistoryChange({
				type: 'step',
				stepIndex: 0,
				reflection: {
					next_goal: `Instant command: ${instant.raw}`,
				},
				action: {
					name: instant.toolName,
					input: exec.safeInput,
					output: exec.output,
				},
				usage: {
					promptTokens: 0,
					completionTokens: 0,
					totalTokens: 0,
				},
			})
			stepRecorded = true

			const success = !exec.blocked && !exec.output.startsWith('❌')
			console.log(chalk.green.bold('Instant completed'), success ? 'success' : 'fail', exec.output)
			taskResult = {
				success,
				data: exec.output,
				history: this.history,
			}
			this.#lastResult = taskResult
			finalStatus = success ? 'completed' : 'error'
		} catch (error: unknown) {
			const isAbortError =
				(error as any)?.name === 'AbortError' || (error as any)?.rawError?.name === 'AbortError'
			if (!isAbortError) console.error('Instant Task failed', error)
			const message = isAbortError ? 'Task aborted' : String(error)
			this.#emitActivity({ type: 'error', message })
			this.#emitHistoryChange({ type: 'error', message, rawResponse: error })
			taskResult = {
				success: false,
				data: message,
				history: this.history,
			}
			this.#lastResult = taskResult
			finalStatus = isAbortError ? 'stopped' : 'error'
		} finally {
			if (stepRecorded) {
				await this.config.onAfterStep?.(this, this.history)
			}
		}

		return { result: taskResult, finalStatus }
	}

	/**
	 * Run the main observe-think-act loop until task completion, abort/error, or `maxSteps`.
	 *
	 * Steps:
	 * - 1. Invoke `onBeforeStep` and wait for DOM settlement (realtime) or `stepDelay` after step 0.
	 * - 2. Observe current browser state and process pending system observations.
	 * - 3. Execute one step via the realtime Action-First path or the standard MacroTool LLM path.
	 * - 4. Finalize `taskResult` and `finalStatus` on completion or internal error/abort, running `onAfterStep` in `finally`.
	 * - 5. Increment the step counter and enforce `maxSteps`.
	 */
	async #runStepLoop(
		signal: AbortSignal
	): Promise<{ result: ExecutionResult; finalStatus: AgentStatus }> {
		const onBeforeStep = this.config.onBeforeStep
		const onAfterStep = this.config.onAfterStep
		const stepDelay = this.config.stepDelay ?? 0.4
		const maxSteps = this.config.maxSteps

		let step = 0
		let taskResult!: ExecutionResult
		let finalStatus!: AgentStatus

		while (true) {
			await onBeforeStep?.(this, step)

			// Handle internal agent errors for the current step
			try {
				console.group(`step: ${step}`)

				// 1. Wait for DOM settlement (realtime) or fixed stepDelay before next observation
				// @note It's convenient to treat stepDelay / DOM settlement as part of the next step.
				// Maybe move it to a dedicated try block for better semantics?
				if (step > 0) {
					if (this.config.realtime && typeof this.pageController.waitForDomSettled === 'function') {
						await this.pageController.waitForDomSettled({
							...this.config.domSettledOptions,
							signal,
						})
					} else {
						await waitFor(stepDelay, signal)
					}
				}

				signal.throwIfAborted()

				// 2. Observe current browser state and de-hydrate DOM tree
				console.log(chalk.blue.bold('👀 Observing...'))
				this.#states.browserState = await this.pageController.getBrowserState() // dom dehydration
				await this.#handleObservations(step)

				// 3. Execute step via realtime Action-First path or standard LLM macro-tool path
				const finishedResult = this.config.realtime
					? await this.#executeRealtimeStep(step)
					: await this.#executeStandardStep(step, signal)

				// 4. Finalize task result and exit loop if completed
				if (finishedResult) {
					console.log(
						chalk.green.bold('Task completed'),
						finishedResult.success,
						finishedResult.text
					)
					taskResult = {
						success: finishedResult.success,
						data: finishedResult.text,
						history: this.history,
					}
					this.#lastResult = taskResult
					finalStatus = 'completed'
					break
				}
			} catch (error: unknown) {
				// Catch internal agent/abort errors without throwing so finally can run cleanly
				const isAbortError =
					(error as any)?.name === 'AbortError' || (error as any)?.rawError?.name === 'AbortError'
				if (!isAbortError) console.error('Task failed', error)
				const message = isAbortError ? 'Task aborted' : String(error)
				this.#emitActivity({ type: 'error', message: message })
				this.#emitHistoryChange({ type: 'error', message: message, rawResponse: error })
				taskResult = { success: false, data: message, history: this.history }
				this.#lastResult = taskResult
				finalStatus = isAbortError ? 'stopped' : 'error'
				break
			} finally {
				// finally block runs before the break above.
				console.groupEnd()
				// @note hook may throw error.
				// which will override the `break` above and be handled as an external error.
				// as expected.
				await onAfterStep?.(this, this.history)
			}

			// 5. Advance step counter and enforce maxSteps limit
			step++
			if (step > maxSteps) {
				const message = 'Step count exceeded maximum limit'
				console.error(message)
				this.#emitActivity({ type: 'error', message: message })
				this.#emitHistoryChange({ type: 'error', message: message })
				taskResult = { success: false, data: message, history: this.history }
				this.#lastResult = taskResult
				finalStatus = 'error'
				break
			}
		}

		return { result: taskResult, finalStatus }
	}

	/**
	 * Execute a single standard MacroTool LLM step (non-realtime).
	 */
	async #executeStandardStep(
		step: number,
		signal: AbortSignal
	): Promise<{ success: boolean; text: string } | null> {
		// Assemble prompts
		const messages = [
			{ role: 'system' as const, content: this.#getSystemPrompt() },
			{ role: 'user' as const, content: await this.#assembleUserPrompt() },
		]

		const macroTool = { AgentOutput: this.#packMacroTool() }

		// Invoke LLM
		console.log(chalk.blue.bold('🧠 Thinking...'))
		this.#emitActivity({ type: 'thinking' })

		const result = await this.#llm.invoke(messages, macroTool, signal, {
			toolChoiceName: 'AgentOutput',
			normalizeResponse: (res) => normalizeResponse(res, this.tools),
		})

		// Assemble history and check for done action
		const macroResult = result.toolResult as MacroToolResult
		const input = macroResult.input
		const output = macroResult.output
		const reflection: Partial<AgentReflection> = {
			evaluation_previous_goal: input.evaluation_previous_goal,
			memory: input.memory,
			next_goal: input.next_goal,
		}
		const actionName = Object.keys(input.action)[0]
		const action: AgentStepEvent['action'] = {
			name: actionName,
			input: input.action[actionName],
			output: output,
		}

		this.#emitHistoryChange({
			type: 'step',
			stepIndex: step,
			reflection,
			action,
			usage: result.usage,
			rawResponse: result.rawResponse,
			rawRequest: result.rawRequest,
		})

		if (actionName === 'done') {
			return {
				success: action.input?.success ?? false,
				text: action.input?.text || 'no text provided',
			}
		}

		return null
	}

	/**
	 * Execute a single Phase 1 Action-First streaming step.
	 * Dispatches the first complete action line immediately upon newline while
	 * trailing `@memory` / `@eval` lines continue streaming in parallel.
	 */
	async #executeRealtimeStep(step: number): Promise<{ success: boolean; text: string } | null> {
		const systemPrompt =
			this.config.customSystemPrompt || buildRealtimeSystemPrompt(this.tools, this.config.language)

		const messages = [
			{ role: 'system' as const, content: systemPrompt },
			{ role: 'user' as const, content: await this.#assembleUserPrompt() },
		]

		console.log(chalk.blue.bold('⚡ Streaming (Action-First)...'))
		this.#emitActivity({ type: 'thinking' })

		const guard = new StreamGuard()
		const parser = new StreamLineParser()
		const reflection: Partial<AgentReflection> = {}
		const rejectedLines: string[] = []

		const dispatchState: {
			action: ParsedActionLine | null
			promise: Promise<{
				output: string
				safeInput: Record<string, any>
				blocked: boolean
			}> | null
		} = { action: null, promise: null }

		const handleCompleteLine = (line: string) => {
			const parsed = parseCommandLine(line)
			if (parsed.kind === 'empty') return

			if (parsed.kind === 'meta') {
				if (parsed.value) {
					reflection[parsed.field] = parsed.value
				}
				return
			}

			if (parsed.kind === 'action') {
				// Phase 1 strict single-step: execute ONLY the first action line per turn
				if (dispatchState.action) return
				dispatchState.action = parsed
				guard.commit(line + '\n')
				dispatchState.promise = this.#executeGuardedTool(parsed.toolName, parsed.input)
				return
			}

			if (!dispatchState.action) {
				rejectedLines.push(`${parsed.raw} (${parsed.reason})`)
			}
		}

		const streamGen = this.#llm.stream(messages, this.#abortController.signal, {
			maxTokens: this.config.streamMaxTokens ?? 300,
		})

		let streamResult: StreamResult = {
			content: '',
			finishReason: null,
			truncated: false,
			usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
		}
		while (true) {
			const next = await streamGen.next()
			if (next.done) {
				streamResult = next.value
				break
			}
			const safeDelta = guard.accept(next.value)
			if (guard.diverged) {
				this.pushObservation(
					'Stream retry diverged from already-executed action; re-observing fresh DOM.'
				)
				await streamGen.return(streamResult)
				break
			}
			for (const line of parser.push(safeDelta)) {
				handleCompleteLine(line)
			}
		}

		if (!guard.diverged) {
			for (const line of parser.finish(streamResult.truncated)) {
				handleCompleteLine(line)
			}
		}

		if (dispatchState.action && dispatchState.promise) {
			const actionToRecord = dispatchState.action
			const exec = await dispatchState.promise

			this.#emitHistoryChange({
				type: 'step',
				stepIndex: step,
				reflection,
				action: {
					name: actionToRecord.toolName,
					input: exec.safeInput,
					output: exec.output,
				},
				usage: streamResult.usage,
				rawResponse: streamResult.content,
				rawRequest: streamResult.rawRequest,
			})

			if (actionToRecord.toolName === 'done') {
				return {
					success: actionToRecord.input?.success ?? true,
					text: actionToRecord.input?.text || 'no text provided',
				}
			}

			return null
		}

		// No valid action line was produced (e.g. truncated before newline or syntax error)
		const reason = streamResult.truncated
			? 'Response was truncated before a complete action line; discarded for safety. Output a concise single action on line 1.'
			: rejectedLines.length > 0
				? `Invalid command line(s): ${rejectedLines.join('; ')}. Output one valid command on line 1.`
				: 'Empty response with no valid command. Output one valid command on line 1.'

		this.pushObservation(reason)
		return null
	}

	/**
	 * Validate, gate with local <1ms SafetyGate, execute a tool, and scrub sensitive inputs.
	 */
	async #executeGuardedTool(
		toolName: string,
		rawInput: Record<string, any>
	): Promise<{ output: string; safeInput: Record<string, any>; blocked: boolean }> {
		const signal = this.#abortController.signal
		signal.throwIfAborted()

		const tool = this.tools.get(toolName)
		if (!tool) {
			return {
				output: `❌ Unknown tool "${toolName}"`,
				safeInput: rawInput,
				blocked: true,
			}
		}

		const validation = tool.inputSchema.safeParse(rawInput)
		if (!validation.success) {
			return {
				output: `❌ Invalid arguments for "${toolName}": ${z.prettifyError(validation.error)}`,
				safeInput: rawInput,
				blocked: true,
			}
		}

		const parsedInput = validation.data as Record<string, any>

		let elementMeta: ElementSafetyMeta | null = null
		if (
			typeof parsedInput.index === 'number' &&
			typeof this.pageController.getElementMeta === 'function'
		) {
			try {
				elementMeta = await this.pageController.getElementMeta(parsedInput.index)
			} catch {
				elementMeta = null
			}
		}

		const verdict = this.#safetyGate.assess(toolName, parsedInput, elementMeta)

		const redactedLabel =
			verdict.scrubInput && typeof parsedInput.text === 'string'
				? scrubSensitiveText(parsedInput.text, verdict.category || 'secret')
				: null

		const safeInput = redactedLabel !== null ? { ...parsedInput, text: redactedLabel } : parsedInput

		if (verdict.decision === 'deny') {
			return {
				output: `⛔ Action blocked by safety gate: ${verdict.reason}`,
				safeInput,
				blocked: true,
			}
		}

		if (verdict.decision === 'confirm') {
			const approved = await this.#safetyGate.confirm(
				{
					toolName,
					input: safeInput,
					verdict,
					elementMeta,
				},
				this.onAskUser ? (q) => this.onAskUser!(q, { signal }) : undefined
			)
			signal.throwIfAborted()
			if (!approved) {
				return {
					output: `⛔ Action cancelled by safety gate: ${verdict.reason}`,
					safeInput,
					blocked: true,
				}
			}
		}

		console.log(chalk.blue.bold(`Executing tool: ${toolName}`), safeInput)
		this.#emitActivity({ type: 'executing', tool: toolName, input: safeInput })

		const startTime = Date.now()
		let output = await tool.execute.bind(this)(parsedInput, { signal })
		// Enforce abort even if the tool ignored the signal and resolved normally.
		signal.throwIfAborted()
		const duration = Date.now() - startTime

		this.#safetyGate.recordExecuted(toolName, parsedInput, elementMeta)

		// Never leak raw secret values into history or activity logs
		if (redactedLabel !== null && typeof parsedInput.text === 'string' && parsedInput.text) {
			output = output.split(parsedInput.text).join(redactedLabel)
		}

		console.log(chalk.green.bold(`Tool (${toolName}) executed for ${duration}ms`), output)
		this.#emitActivity({
			type: 'executed',
			tool: toolName,
			input: safeInput,
			output,
			duration,
		})

		if (toolName === 'wait') {
			this.#states.totalWaitTime += parsedInput?.seconds || 0
		} else {
			this.#states.totalWaitTime = 0
		}

		return { output, safeInput, blocked: false }
	}

	/**
	 * Merge all tools into a single MacroTool with the following input:
	 * - thinking: string
	 * - evaluation_previous_goal: string
	 * - memory: string
	 * - next_goal: string
	 * - action: { toolName: toolInput }
	 * where action must be selected from tools defined in this.tools
	 */
	#packMacroTool(): Tool<MacroToolInput, MacroToolResult> {
		const tools = this.tools

		const actionSchemas = Array.from(tools.entries()).map(([toolName, tool]) => {
			return z.object({ [toolName]: tool.inputSchema }).describe(tool.description)
		})

		const actionSchema = z.union(actionSchemas as unknown as [z.ZodType, z.ZodType, ...z.ZodType[]])

		const macroToolSchema = z.object({
			// thinking: z.string().optional(),
			evaluation_previous_goal: z.string().optional(),
			memory: z.string().optional(),
			next_goal: z.string().optional(),
			action: actionSchema,
		})

		return {
			description: 'You MUST call this tool every step!',
			inputSchema: macroToolSchema as z.ZodType<MacroToolInput>,
			execute: async (input: MacroToolInput): Promise<MacroToolResult> => {
				const signal = this.#abortController.signal
				signal.throwIfAborted()

				console.log(chalk.blue.bold('MacroTool input'), input)
				const action = input.action

				const toolName = Object.keys(action)[0]
				const toolInput = action[toolName]

				// Build reflection text, only include non-empty fields
				const reflectionLines: string[] = []
				if (input.evaluation_previous_goal)
					reflectionLines.push(`✅: ${input.evaluation_previous_goal}`)
				if (input.memory) reflectionLines.push(`💾: ${input.memory}`)
				if (input.next_goal) reflectionLines.push(`🎯: ${input.next_goal}`)

				const reflectionText = reflectionLines.length > 0 ? reflectionLines.join('\n') : ''

				if (reflectionText) {
					console.log(reflectionText)
				}

				// Find the corresponding tool
				const tool = tools.get(toolName)
				assert(tool, `Tool ${toolName} not found`)

				console.log(chalk.blue.bold(`Executing tool: ${toolName}`), toolInput)

				// Emit executing activity
				this.#emitActivity({ type: 'executing', tool: toolName, input: toolInput })

				const startTime = Date.now()

				const result = await tool.execute.bind(this)(toolInput, { signal })
				// Enforce abort even if the tool ignored the signal and resolved normally.
				signal.throwIfAborted()

				const duration = Date.now() - startTime
				console.log(chalk.green.bold(`Tool (${toolName}) executed for ${duration}ms`), result)

				// Emit executed activity
				this.#emitActivity({
					type: 'executed',
					tool: toolName,
					input: toolInput,
					output: result,
					duration,
				})

				// counting wait time
				if (toolName === 'wait') {
					this.#states.totalWaitTime += toolInput?.seconds || 0
				} else {
					this.#states.totalWaitTime = 0
				}

				// Return structured result
				return {
					input,
					output: result,
				}
			},
		}
	}

	/**
	 * Get system prompt, dynamically replace language settings based on configured language
	 */
	#getSystemPrompt(): string {
		if (this.config.customSystemPrompt) {
			return this.config.customSystemPrompt
		}

		const targetLanguage = this.config.language === 'zh-CN' ? '中文' : 'English'
		const systemPrompt = SYSTEM_PROMPT.replace(
			/Default working language: \*\*.*?\*\*/,
			`Default working language: **${targetLanguage}**`
		)

		return systemPrompt
	}

	/**
	 * Get instructions from config
	 */
	async #getInstructions(): Promise<string> {
		const { instructions, experimentalLlmsTxt } = this.config

		const systemInstructions = instructions?.system?.trim()
		let pageInstructions: string | undefined

		const url = this.#states.browserState?.url || ''
		if (instructions?.getPageInstructions && url) {
			try {
				pageInstructions = instructions.getPageInstructions(url)?.trim()
			} catch (error) {
				console.error(
					chalk.red('[PageAgent] Failed to execute getPageInstructions callback:'),
					error
				)
			}
		}

		const llmsTxt = experimentalLlmsTxt && url ? await fetchLlmsTxt(url) : undefined

		if (!systemInstructions && !pageInstructions && !llmsTxt) return ''

		let result = '<instructions>\n'

		if (systemInstructions) {
			result += `<system_instructions>\n${systemInstructions}\n</system_instructions>\n`
		}

		if (pageInstructions) {
			result += `<page_instructions>\n${pageInstructions}\n</page_instructions>\n`
		}

		if (llmsTxt) {
			result += `<llms_txt>\n${llmsTxt}\n</llms_txt>\n`
		}

		result += '</instructions>\n\n'

		return result
	}

	/**
	 * Generate system observations before each step
	 * @todo loop detection
	 * @todo console error
	 */
	async #handleObservations(step: number): Promise<void> {
		// Accumulated wait time warning
		if (this.#states.totalWaitTime >= 3) {
			this.pushObservation(
				`You have waited ${this.#states.totalWaitTime} seconds accumulatively. ` +
					`DO NOT wait any longer unless you have a good reason.`
			)
		}

		// Detect URL change
		const currentURL = this.#states.browserState?.url || ''
		if (currentURL !== this.#states.lastURL) {
			this.pushObservation(`Page navigated to → ${currentURL}`)
			this.#states.lastURL = currentURL
			if (this.config.realtime && typeof this.pageController.waitForDomSettled === 'function') {
				await this.pageController.waitForDomSettled({
					...this.config.domSettledOptions,
					signal: this.#abortController.signal,
				})
			} else {
				await waitFor(0.5, this.#abortController.signal) // wait for page to stabilize
			}
		}

		// Remaining steps warning
		const remaining = this.config.maxSteps - step
		if (remaining === 5) {
			this.pushObservation(
				`⚠️ Only ${remaining} steps remaining. ` +
					`Consider wrapping up or calling done with partial results.`
			)
		} else if (remaining === 2) {
			this.pushObservation(
				`⚠️ Critical: Only ${remaining} steps left! You must finish the task or call done immediately.`
			)
		}

		// Push observations to history and emit
		if (this.#observations.length > 0) {
			for (const content of this.#observations) {
				this.history.push({ type: 'observation', content })
				console.log(chalk.cyan('Observation:'), content)
			}
			this.#observations = []
			this.#emitHistoryChange()
		}
	}

	async #assembleUserPrompt(): Promise<string> {
		const browserState = this.#states.browserState!

		let prompt = ''

		// <instructions> (optional)

		prompt += await this.#getInstructions()

		// <agent_state>
		//  - <user_request>
		//  - <step_info>
		// <agent_state>

		const stepCount = this.history.filter((e) => e.type === 'step').length

		prompt += '<agent_state>\n'
		prompt += '<user_request>\n'
		prompt += `${this.task}\n`
		prompt += '</user_request>\n'
		prompt += '<step_info>\n'
		prompt += `Step ${stepCount + 1} of ${this.config.maxSteps} max possible steps\n`
		prompt += `Current time: ${new Date().toLocaleString()}\n`
		prompt += '</step_info>\n'
		prompt += '</agent_state>\n\n'

		// <agent_history>
		//  - <step_N> for steps
		//  - <sys> for observations and system messages

		prompt += '<agent_history>\n'

		let stepIndex = 0
		for (const event of this.history) {
			if (event.type === 'step') {
				stepIndex++
				prompt += `<step_${stepIndex}>\n`
				prompt += `Evaluation of Previous Step: ${event.reflection.evaluation_previous_goal}\n`
				prompt += `Memory: ${event.reflection.memory}\n`
				prompt += `Next Goal: ${event.reflection.next_goal}\n`
				prompt += `Action Results: ${event.action.output}\n`
				prompt += `</step_${stepIndex}>\n`
			} else if (event.type === 'observation') {
				prompt += `<sys>${event.content}</sys>\n`
			} else if (event.type === 'user_takeover') {
				prompt += `<sys>User took over control and made changes to the page</sys>\n`
			} else if (event.type === 'error') {
				// Error events are mainly for panel rendering, not included in LLM context
				// to avoid polluting the agent's reasoning with transient errors
			}
		}

		prompt += '</agent_history>\n\n'

		// <browser_state>

		let pageContent = browserState.content
		if (this.config.transformPageContent) {
			pageContent = await this.config.transformPageContent(pageContent)
		}

		prompt += '<browser_state>\n'
		prompt += browserState.header + '\n'
		prompt += pageContent + '\n'
		prompt += browserState.footer + '\n\n'
		prompt += '</browser_state>\n\n'

		return prompt
	}

	dispose() {
		console.log('Disposing PageAgent...')
		this.disposed = true
		this.pageController.dispose()
		// this.history = []
		this.#abortController.abort()

		// Emit dispose event for UI cleanup
		this.dispatchEvent(new Event('dispose'))

		this.config.onDispose?.(this)
	}
}
