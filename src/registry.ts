import { SchemaError, checkInputSchema, validate } from './schema.ts';
import type { JsonSchema } from './schema.ts';

export interface TextContent {
  readonly type: 'text';
  readonly text: string;
}

export type ContentBlock = TextContent;

export interface CallToolResult {
  readonly content: readonly ContentBlock[];
  readonly isError?: boolean;
}

export type ToolHandler = (
  args: Readonly<Record<string, unknown>>,
) => CallToolResult | Promise<CallToolResult>;

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly handler: ToolHandler;
}

export interface ToolDescription {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchema;
}

export type ToolCallOutcome =
  | { readonly kind: 'called'; readonly result: CallToolResult }
  | { readonly kind: 'unknownTool' }
  | { readonly kind: 'invalidArguments'; readonly problems: readonly string[] }
  | { readonly kind: 'failed'; readonly reason: string };

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): void {
    if (typeof tool.name !== 'string' || tool.name === '') {
      throw new SchemaError('a tool needs a name');
    }
    if (this.tools.has(tool.name)) {
      throw new SchemaError(`a tool named "${tool.name}" is already registered`);
    }
    if (typeof tool.description !== 'string' || tool.description.trim() === '') {
      throw new SchemaError(`"${tool.name}" needs a description`);
    }
    checkInputSchema(tool.inputSchema);
    this.tools.set(tool.name, tool);
  }

  list(): readonly ToolDescription[] {
    return [...this.tools.values()].map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolCallOutcome> {
    const tool = this.tools.get(name);
    if (tool === undefined) {
      return { kind: 'unknownTool' };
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
