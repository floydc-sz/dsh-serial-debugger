/**
 * dsh-serial-debugger — the agent-facing tool.
 *
 * Read-only by construction: it exposes `status` and `tail` of the service and
 * nothing that opens, closes or writes the port. The model gets what a debugger
 * needs — what arrived, how it decoded, where the cursor is — while anything
 * that changes hardware stays with the panel and with other plugins that call
 * the service deliberately.
 *
 * The result is bounded on every axis (entries, bytes per entry, text) and says
 * when it truncated, because a serial log can be megabytes and a tool that
 * dumps it costs a turn's whole context for one answer.
 */

export const TOOL_NAME = 'serial_debugger'

const DESCRIPTION = [
  'Read the serial port held by the "串口调试" panel in this DeepSeek Harness profile.',
  'Returns the port state, or the most recently received (rx) and transmitted (tx) entries with a per-entry hex view and text preview.',
  'Read-only: it cannot open, close, or write the port — use the panel for that.',
  'Entries are bounded by `limit` and `maxBytes`; the result reports `omitted` and a per-entry `truncated` flag, and `next` is the cursor to pass as `since` on the following call to read only what arrived afterwards.',
].join(' ')

/** The service method each action calls; kept as data so the schema and the code cannot drift. */
const ACTIONS = ['status', 'tail']

export function serialToolDefinition(service) {
  return {
    name: TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ACTIONS,
          default: 'tail',
          description: 'status: port state and negotiated settings only. tail: the recent receive/transmit entries.',
        },
        since: {
          type: 'integer',
          minimum: 0,
          description: 'Return only entries with a sequence number greater than this. Omit for the newest window; pass the previous result\'s `next` to read incrementally.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          default: 40,
          description: 'Maximum entries returned (1-200). Older entries beyond it are counted in `omitted`.',
        },
        hex: {
          type: 'boolean',
          default: false,
          description: 'Include a lowercase hex view of each entry. Hex is exact, so it is the field to trust for binary payloads.',
        },
        text: {
          type: 'boolean',
          default: true,
          description: 'Include a UTF-8 preview of each entry with control characters shown as ·.',
        },
        maxBytes: {
          type: 'integer',
          minimum: 1,
          maximum: 512,
          default: 96,
          description: 'Bytes previewed per entry (1-512); longer entries are prefixed and flagged `truncated`.',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          status: { type: 'object' },
          entries: { type: 'array', items: { type: 'object' } },
          next: { type: 'integer' },
          returned: { type: 'integer' },
          available: { type: 'integer' },
          omitted: { type: 'integer' },
          error: { type: 'string' },
        },
        required: ['ok'],
      },
      render(args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(rawArgs) {
      const args = rawArgs === null || typeof rawArgs !== 'object' ? {} : rawArgs
      const action = typeof args.action === 'string' && args.action !== '' ? args.action : 'tail'
      if (!ACTIONS.includes(action)) {
        return { ok: false, action, error: `unknown action "${action}"; use ${ACTIONS.join(' or ')}` }
      }
      try {
        if (action === 'status') return { ok: true, action, status: service.status() }
        return {
          ok: true,
          action,
          ...service.tail({
            since: args.since,
            limit: args.limit,
            hex: args.hex === true,
            text: args.text !== false,
            maxBytes: args.maxBytes,
          }),
        }
      } catch (error) {
        return { ok: false, action, error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}
