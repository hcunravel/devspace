import type { ImplementationRoute, WorkIntent } from "./workflow-control-plane.js";

export interface ImplementationRoutingDecision {
  route: ImplementationRoute;
  devspaceFirstRequested: boolean;
  reason: string;
}

const DEVSPACE_FIRST_PATTERNS = [
  /(?:完全|全部|整个任务).{0,12}(?:交给|交由|让).{0,8}dev\s*space/i,
  /(?:完全|全部|整个任务).{0,12}(?:交给|交由|让).{0,8}devsapce/i,
  /dev\s*space.{0,12}(?:独立|直接|全程).{0,8}(?:完成|处理|执行)/i,
  /devsapce.{0,12}(?:独立|直接|全程).{0,8}(?:完成|处理|执行)/i,
  /dev\s*space[- ]?first/i,
];

export function requestsDevspaceFirst(request: string): boolean {
  return DEVSPACE_FIRST_PATTERNS.some((pattern) => pattern.test(request));
}

export function decideImplementationRoute(input: {
  request: string;
  intent: WorkIntent;
  requestedRoute?: ImplementationRoute;
  directToolsEnabled: boolean;
  readOnlyLab: boolean;
}): ImplementationRoutingDecision {
  const devspaceFirstRequested = requestsDevspaceFirst(input.request);
  if (input.requestedRoute) {
    return {
      route: input.requestedRoute,
      devspaceFirstRequested,
      reason: `The MCP client explicitly selected ${input.requestedRoute} implementation.`,
    };
  }
  if (input.intent !== "implement") {
    return {
      route: "delegated",
      devspaceFirstRequested,
      reason: "No implementation Writer is needed for this request.",
    };
  }
  if (devspaceFirstRequested && input.directToolsEnabled && !input.readOnlyLab) {
    return {
      route: "adaptive",
      devspaceFirstRequested: true,
      reason: "The user requested DevSpace ownership; direct tools are available and Codex remains an authorized fallback.",
    };
  }
  if (devspaceFirstRequested) {
    return {
      route: "delegated",
      devspaceFirstRequested: true,
      reason: "The user requested DevSpace ownership, but direct workspace tools are unavailable, so Codex is required.",
    };
  }
  return {
    route: "delegated",
    devspaceFirstRequested: false,
    reason: "Implementation uses the default delegated Codex route.",
  };
}
