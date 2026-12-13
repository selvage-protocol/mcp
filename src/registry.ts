import { SchemaError, checkInputSchema, validate } from './schema.ts';
import type { JsonSchema } from './schema.ts';

interface TextContent { readonly type: 'text'; readonly text: string; }

type ContentBlock = TextContent;

export interface CallToolResult { readonly content: readonly ContentBlock[]; readonly isError?: boolean; }

type ToolHandler = (args: Readonly<Record<string, unknown>>) => CallToolResult | Promise<CallToolResult>;

export interface ToolDefinition {
  readonly name: string; readonly description: string; readonly inputSchema: JsonSchema;
  readonly handler: ToolHandler;
}

export interface ToolDescription { readonly name: string; readonly description: string; readonly inputSchema: JsonSchema; }

type ToolCallOutcome = | { readonly kind: 'called'; readonly result: CallToolResult }
  | { readonly kind: 'unknownTool' } | { readonly kind: 'invalidArguments'; readonly problems: readonly string[] }
  | { readonly kind: 'failed'; readonly reason: string };

/**
 * A schema the registry owns outright: cloned from the caller's object and frozen through, so
 * neither the caller's retained reference nor a schema handed out by `list` can change what a
 * later call is validated against. Two tools may share one schema object at their definitions;
 * each registration still gets its own copy.
 */
function frozenSchema(schema: JsonSchema, toolName: string): JsonSchema {
  try {
    return deepFreeze(structuredClone(schema));
  } catch {
    // A cyclic enum value recurses the freeze past the stack, and a function-bearing one
    // cannot be cloned at all. A schema this server cannot copy is refused like any other
    // schema it cannot use, in the same error type, rather than by accident.
    throw new SchemaError(`"${toolName}" has a schema this server cannot copy`);
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): void {
    if (typeof tool.name !== 'string' || tool.name === '') throw new SchemaError('a tool needs a name');
    if (this.tools.has(tool.name)) {
      throw new SchemaError(`a tool named "${tool.name}" is already registered`);
    }
    if (typeof tool.description !== 'string' || tool.description.trim() === '') {
      throw new SchemaError(`"${tool.name}" needs a description`);
    }
    if (typeof tool.handler !== 'function') {
      throw new SchemaError(`"${tool.name}" needs a handler`);
    }
    checkInputSchema(tool.inputSchema);
    this.tools.set(tool.name, { ...tool, inputSchema: frozenSchema(tool.inputSchema, tool.name) });
  }

  list(): readonly ToolDescription[] {
    return [...this.tools.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolCallOutcome> {
    const tool = this.tools.get(name);
    if (tool === undefined) {
      return { kind: 'unknownTool' };
    }
    // The schema is carried by reference and handed out by `list`, so it is checked again
    // here: a schema mutated since registration is a fault in this server, not a silent
    // pass against keywords nobody validates.
    try {
      checkInputSchema(tool.inputSchema);
    } catch (error: unknown) {
      return { kind: 'failed', reason: error instanceof Error ? error.message : String(error) };
    }
    const problems = validate(args, tool.inputSchema);
    if (problems.length > 0) {
      return { kind: 'invalidArguments', problems };
    }
    try {
      return { kind: 'called', result: await tool.handler(args) };
    } catch (error: unknown) {
      return { kind: 'failed', reason: error instanceof Error ? error.message : String(error) };
    }
  }
}
