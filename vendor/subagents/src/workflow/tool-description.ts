/** Short tool help for the unified package; no separately loaded skill. */
export const workflowToolDescription = `Run a deterministic JavaScript workflow that orchestrates subagents in the background. You receive a task ID and a completion notification; do not poll. Watch live runs in /agents → Workflows.

ONLY use this tool when the user explicitly asks for multi-agent orchestration, a workflow, or a specific saved workflow. Do not infer permission from task size or complexity. Use Agent for individual subagents.

Pass inline plain JavaScript in script or choose a saved workflow by name or scriptPath. Inline scripts must start with a pure-literal header, for example:
  export const meta = { name: 'review', description: 'Review two files' }
  return await parallel(['a.ts', 'b.ts'].map(file => () => agent('Review ' + file)))

Top-level await is supported. Use agent(prompt, options) to launch a child; optional fields include label, phase, agentType, model, effort, schema, isolation, disallowedTools, and gate. A schema must be a JSON Schema object at the root. Children return their final text or a validated object, or null on failure. Filter null results. parallel takes an array of thunks; pipeline(items, stage1, stage2, ...) starts each item's next stage without waiting for other items. Use pipeline unless the next stage needs all prior results. Optional meta.phases entries have a literal title matching phase(title) or options.phase; log(message) shows progress. args supplies user-provided JSON. Do not use eval, Date.now(), Math.random(), or filesystem/Node APIs in scripts.

Agent types for agent(prompt, {agentType}):
{{typeList}}`;
