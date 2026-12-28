# @page-agent/page-controller

DOM extraction and interaction engine for Page Agent.

This package is responsible for reading the current page, converting the live DOM into an LLM-friendly text representation, and executing user-like interactions such as click, input, select, and scroll. It does not contain agent planning logic or UI conversation logic.

## Responsibilities

- Extract the current page into a structured `FlatDomTree`
- Convert the DOM tree into simplified text with stable numeric indexes
- Execute index-based DOM actions
- Report page metadata such as URL, title, viewport, and scroll state
- Optionally show a visual automation mask that blocks user interaction during execution

## Package Structure

```text
src/
├── PageController.ts          # Main public controller API
├── actions.ts                 # Low-level DOM interaction helpers
├── dom/
│   ├── index.ts               # DOM extraction + dehydration pipeline
│   ├── getPageInfo.ts         # Viewport/page/scroll metrics
│   └── dom_tree/
│       ├── index.js           # Core DOM tree extraction engine
│       └── type.ts            # FlatDomTree and node types
├── mask/
│   ├── SimulatorMask.ts       # Visual overlay and animated cursor
│   ├── checkDarkMode.ts       # Mask theme detection
│   └── *.css / *.svg          # Mask styles and assets
├── patches/
│   ├── react.ts               # Runtime compatibility patch for React apps
│   └── antd.ts                # UI library specific patching
└── utils/
    └── index.ts               # DOM and event utilities
```

## Main Public API

The main entry is `PageController`.

Typical responsibilities:

- `getBrowserState()`
    - Refreshes the DOM snapshot and returns structured browser state for the agent
- `updateTree()`
    - Rebuilds the indexed DOM tree and simplified text representation
- `clickElement(index)`
    - Clicks an indexed interactive element
- `inputText(index, text)`
    - Inputs text into an indexed input, textarea, or contenteditable element
- `selectOption(index, optionText)`
    - Selects an option in an indexed `<select>`
- `scroll(...)` / `scrollHorizontally(...)`
    - Scrolls the page or a specific indexed scrollable container
- `showMask()` / `hideMask()`
    - Controls the optional visual mask
- `dispose()`
    - Cleans up highlights, mask resources, and in-memory state

## Basic Mechanism

The package works in three stages:

### 1. DOM extraction

`dom/dom_tree/index.js` reads the live page DOM and produces a `FlatDomTree`.

Each node records information such as:

- tag name
- attributes
- visibility
- interactivity
- highlight index for interactive elements
- direct DOM reference for actionable nodes

Interactive nodes receive numeric indexes such as `[12]`, which become the stable handles used by the agent.

### 2. DOM dehydration

`dom/index.ts` converts the extracted tree into simplified text for LLM consumption.

Example shape:

```text
[0]<button>Login />
[1]<input placeholder=Email />
[2]<input placeholder=Password />
```

Important details:

- Only indexed elements are intended for action
- Indentation preserves parent-child structure
- Some attributes are preserved to improve element identification
- Newly appeared interactive elements may be marked with `*`
- Scrollable containers may include `data-scrollable` hints

This text representation is what the higher-level agent reasons over.

### 3. Indexed interaction

After `updateTree()` runs, `PageController` builds internal maps:

- index -> interactive DOM node
- index -> text description

Action methods resolve an index back to a real DOM element and then perform interaction through helpers in `actions.ts`.

Examples:

- `clickElement()` simulates a more browser-like pointer and click event sequence
- `inputText()` handles inputs, textareas, and some contenteditable editors
- `scroll()` can scroll the page or walk up from an indexed element to find a scrollable container

## Browser State Output

`getBrowserState()` returns a structured state object designed for agent consumption:

- `url`
- `title`
- `header`
- `content`
- `footer`

This combines:

- current page URL and title
- viewport and page metrics
- scroll position hints
- simplified interactive DOM content

## Visual Mask

When `enableMask: true` is enabled:

- a `SimulatorMask` overlay is mounted
- user pointer and keyboard interaction are blocked
- an animated cursor can mirror automation actions
- the mask is temporarily set to pass-through during DOM extraction when needed

The mask is optional and does not change the core DOM indexing model.

## Events and Lifecycle

`PageController` extends `EventTarget` and emits:

- `beforeUpdate`
- `afterUpdate`

This allows higher-level packages to react to DOM refresh timing without coupling directly to extraction internals.

## Design Notes

- All public methods are async for consistency and possible remote-call scenarios
- The package is independent from LLM planning logic
- The package is designed around predictable, index-based DOM operations
- `updateTree()` must run before index-based actions are safe to use

## Relationship to Other Packages

In the monorepo architecture:

- `@page-agent/core` decides what action to take
- `@page-agent/page-controller` reads the page and executes the action
- `@page-agent/ui` displays runtime state to users
- `page-agent` wires the pieces together into the main product package

## Minimal Example

```ts
import { PageController } from '@page-agent/page-controller'

const controller = new PageController({
    enableMask: true,
})

const browserState = await controller.getBrowserState()
console.log(browserState.content)

await controller.clickElement(3)
```

```mermaid
flowchart TD
    A[Agent / Caller requests browser state or action] --> B{Request type}

    B -->|Read / refresh state| C[PageController.getBrowserState]
    B -->|Manipulate page| H[PageController action method<br/>clickElement / inputText / selectOption / scroll]

    C --> D[updateTree]
    D --> D1[Clean old highlights]
    D1 --> D2[Build FlatDomTree from live DOM<br/>dom/dom_tree/index.js]
    D2 --> D3[Detect interactive elements<br/>visibility / top element / attributes / heuristics]
    D3 --> D4[Assign highlightIndex and keep DOM refs]
    D4 --> D5[Convert FlatDomTree to simplified text<br/>flatTreeToString]
    D5 --> D6[Build selectorMap<br/>index -> DOM node]
    D6 --> D7[Build elementTextMap<br/>index -> readable text]
    D7 --> E[Collect page info<br/>URL / title / viewport / scroll state]
    E --> F[Return BrowserState<br/>header + content + footer]
    F --> G[LLM / Core reasons over indexed DOM]

    G --> H

    H --> I{Action needs indexed element?}
    I -->|Yes| J[Resolve element by index<br/>getElementByIndex]
    I -->|No| N[Execute page-level action]

    J --> K[Low-level DOM manipulation<br/>actions.ts]
    K --> K1[Scroll into view if needed]
    K1 --> K2[Optional mask / pointer simulation]
    K2 --> K3[Dispatch DOM events or mutate element state]
    K3 --> K4[Return action result<br/>success / message]

    N --> K4

    K4 --> L[Page may change<br/>DOM / focus / scroll / route / popup]
    L --> M[Next step calls getBrowserState again]
    M --> D

    subgraph Internal State in PageController
        S1[flatTree]
        S2[selectorMap]
        S3[elementTextMap]
        S4[simplifiedHTML]
    end

    D2 --> S1
    S1 --> D5
    S1 --> D6

    D5 --> S4
    S4 --> F
    S4 --> D7

    D6 --> S2
    S2 --> J

    D7 --> S3
    S3 --> K4
```
