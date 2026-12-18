export interface ToolPolicy {
  readonly name: string;
  readonly internal: boolean;
  readonly heavy: boolean;
  readonly selfTraced: boolean;
}

function tool(name: string, { internal = false, heavy = false, selfTraced = false } = {}): ToolPolicy {
  return { name, internal, heavy, selfTraced };
}

export const tools = {
  mobilite: tool("get_annecy_mobility"),
  listServices: tool("list_services"),
  listLayers: tool("list_layers"),
  describeLayer: tool("describe_layer"),
  queryLayer: tool("query_layer", { selfTraced: true }),
  searchNearby: tool("search_nearby", { selfTraced: true }),
  countLayer: tool("count_layer"),
  detectDataQualityIssues: tool("detect_data_quality_issues"),
  inventoryAllLayers: tool("inventory_all_layers", { heavy: true }),
  recommendOpenDataCandidates: tool("recommend_open_data_candidates", { heavy: true }),
  recommendLayersForIntent: tool("recommend_layers_for_intent"),
  generateInventoryReport: tool("generate_inventory_report", { heavy: true }),
  generateOpenDataBrief: tool("generate_open_data_brief", { heavy: true }),
  generateChatbotReadinessReport: tool("generate_chatbot_readiness_report", { heavy: true }),
  generateLayerActionPlan: tool("generate_layer_action_plan", { heavy: true }),
  listPublicWorks: tool("list_public_works"),
  searchPublicWorksNearby: tool("search_public_works_nearby"),
  citizenQuery: tool("citizen_query"),
  listCurrentWorks: tool("list_current_works", { internal: true, selfTraced: true }),
  listLateWorks: tool("list_late_works", { internal: true, selfTraced: true }),
  generateInternalDashboardBrief: tool("generate_internal_dashboard_brief", { internal: true }),
} as const;

const policies = Object.values(tools);
export const TOOL_NAMES: ReadonlySet<string> = new Set(policies.map(tool => tool.name));
export const HEAVY_TOOL_NAMES: ReadonlySet<string> = new Set(policies.filter(tool => tool.heavy).map(tool => tool.name));
export const REMOTE_PUBLIC_TOOLS: readonly string[] = policies.filter(tool => !tool.internal).map(tool => tool.name);
export const REMOTE_INTERNAL_TOOLS_EXCLUDED: readonly string[] = policies.filter(tool => tool.internal).map(tool => tool.name);
