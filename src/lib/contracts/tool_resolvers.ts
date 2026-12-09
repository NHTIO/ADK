import type { Tool } from '../classes/tool'

/** Resolves a persisted tool name to a live tool, or undefined when unavailable. */
export type ToolResolver = (name: string) => Tool | undefined

const resolvers = new Map<string, ToolResolver>()

/** Register or replace the resolver for a tool name. */
export const registerToolResolver = (name: string, resolver: ToolResolver): void => {
  resolvers.set(name, resolver)
}

/** Remove a tool resolver. */
export const unregisterToolResolver = (name: string): void => {
  resolvers.delete(name)
}

/** Resolve a tool name using its registered resolver. */
export const resolveTool = (name: string): Tool | undefined => resolvers.get(name)?.(name)

/** A persisted tool was restored without a live binding. */
export class UnboundToolError extends Error {
  constructor(name: string) {
    super(`tool ${name} was restored without a resolver; register one with registerToolResolver`)
    this.name = 'UnboundToolError'
  }
}
