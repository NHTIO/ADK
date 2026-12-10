import type { Tool } from '../classes/tool'

/** Resolves a persisted tool name to a live tool, or undefined when unavailable. */
export type ToolResolver = (name: string) => Tool | undefined

const resolvers = new Map<string, ToolResolver>()

/**
 * Register or replace the resolver for a tool name.
 *
 * @param name - Persisted tool name to bind.
 * @param resolver - Function that supplies the live tool for that name.
 */
export const registerToolResolver = (name: string, resolver: ToolResolver): void => {
  resolvers.set(name, resolver)
}

/**
 * Remove a tool resolver.
 *
 * @param name - Tool name whose resolver should be removed.
 */
export const unregisterToolResolver = (name: string): void => {
  resolvers.delete(name)
}

/**
 * Resolve a tool name using its registered resolver.
 *
 * @param name - Persisted tool name to resolve.
 * @returns The live tool, or `undefined` if no binding is available.
 */
export const resolveTool = (name: string): Tool | undefined => resolvers.get(name)?.(name)

/** A persisted tool was restored without a live binding. */
export class UnboundToolError extends Error {
  constructor(name: string) {
    super(`tool ${name} was restored without a resolver; register one with registerToolResolver`)
    this.name = 'UnboundToolError'
  }
}
