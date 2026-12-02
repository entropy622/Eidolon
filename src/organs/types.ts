export type OrganKind = 'sandbox' | 'browser' | 'qq';

export interface ToolCallRequest {
  tool: string;
  args?: Record<string, unknown>;
}

export interface ToolCallRecord {
  step: number;
  tool: string;
  organ: OrganKind | 'unknown';
  args: Record<string, unknown>;
  resultPreview: string;
  ok: boolean;
  durationMs: number;
}

export interface ToolDefinition {
  name: string;
  organ: OrganKind;
  description: string;
  parameters: Record<string, string>;
  execute(args: Record<string, unknown>): Promise<string>;
}

export interface OrganRegistry {
  listTools(): ToolDefinition[];
  getTool(name: string): ToolDefinition | undefined;
  execute(name: string, args?: Record<string, unknown>): Promise<{ ok: boolean; organ: OrganKind | 'unknown'; output: string; durationMs: number }>;
}

export class DefaultOrganRegistry implements OrganRegistry {
  private tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  registerAll(list: ToolDefinition[]): void {
    for (const t of list) this.register(t);
  }

  unregisterOrgan(organ: OrganKind): void {
    for (const [name, def] of this.tools) {
      if (def.organ === organ) this.tools.delete(name);
    }
  }

  listTools(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  getTool(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  async execute(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ ok: boolean; organ: OrganKind | 'unknown'; output: string; durationMs: number }> {
    const start = Date.now();
    const def = this.tools.get(name);
    if (!def) {
      return {
        ok: false,
        organ: 'unknown',
        output: `未知工具：${name}。可用工具：${[...this.tools.keys()].join(', ') || '无'}`,
        durationMs: Date.now() - start,
      };
    }
    try {
      const output = await def.execute(args ?? {});
      return {
        ok: true,
        organ: def.organ,
        output: output.length > 120_000 ? output.slice(0, 120_000) + '\n...(已截断，超出 12 万字保护阈值)' : output,
        durationMs: Date.now() - start,
      };
    } catch (err) {
      return {
        ok: false,
        organ: def.organ,
        output: `工具执行出错：${err instanceof Error ? err.message : String(err)}`,
        durationMs: Date.now() - start,
      };
    }
  }
}
