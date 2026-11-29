export { DependencyGraph, EMPTY_CONFIG } from "./graph.ts";
export type { GraphJSON } from "./graph.ts";
export { discoverGraph } from "./discover.ts";
export { resolveSelection, SelectionError } from "./resolve.ts";
export type { ResolveOptions } from "./resolve.ts";
export { affectedBy, buildBatches } from "./affected.ts";
export type { AffectedResult } from "./affected.ts";
export { collapsePaths, isWithin, normalizePath } from "./paths.ts";
export type * from "./types.ts";
