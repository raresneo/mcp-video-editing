// Politica pe tool: cine are voie să-l cheme (scope) și ce îi spunem clientului
// despre el (titlu, adnotări). Fără importuri.
//
// Tabela e și sursa numelor canonice: server.ts își tipează harta de handlere
// după cheile ei, deci un tool cu politică dar fără handler (sau invers) nu trece
// de compilare, iar test/policy.test.ts cere ca tools.ts și tabela să aibă exact
// aceleași nume. Așa nu se mai poate repeta bug-ul din producție: tools/list
// anunța trim_clip și normalize_for_platform, iar ruterul știa doar trim_video
// și normalize_platform, deci ambele răspundeau „tool necunoscut”.

export type ToolScope = 'media:read' | 'media:write' | 'ai:generate';

export const ALL_SCOPES: readonly ToolScope[] = ['media:read', 'media:write', 'ai:generate'];

export const SCOPE_DESCRIPTIONS: Record<ToolScope, string> = {
  'media:read': 'citește statusul joburilor și biblioteca audio',
  'media:write': 'pornește joburi de editare video și imagine',
  'ai:generate': 'generează muzică prin Vertex AI Lyria, pe bani',
};

export interface ToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

export interface ToolPolicy {
  scope: ToolScope;
  title: string;
  annotations: ToolAnnotations;
}

// Randare: descarcă surse de pe internet și scrie un fișier NOU; sursa rămâne
// neatinsă, deci nu e distructiv. Fără idempotency_key fiecare apel face alt job.
const RENDER: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

// Citire din baza proprie, fără efecte.
const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };

export const TOOL_POLICY = {
  concat_clips: { scope: 'media:write', title: 'Lipește clipuri', annotations: RENDER },
  add_audio: { scope: 'media:write', title: 'Adaugă muzică și SFX', annotations: RENDER },
  normalize_for_platform: { scope: 'media:write', title: 'Normalizează pentru platformă', annotations: RENDER },
  trim_clip: { scope: 'media:write', title: 'Taie un segment', annotations: RENDER },
  add_captions: { scope: 'media:write', title: 'Text pe video', annotations: RENDER },
  add_text_overlay_image: { scope: 'media:write', title: 'Text pe imagine', annotations: RENDER },
  apply_video_effects: { scope: 'media:write', title: 'Slow motion și alb-negru', annotations: RENDER },
  generate_music: { scope: 'ai:generate', title: 'Generează muzică (Lyria)', annotations: RENDER },
  get_job_status: { scope: 'media:read', title: 'Status job', annotations: READ },
  list_audio_library: { scope: 'media:read', title: 'Biblioteca audio', annotations: READ },
} as const satisfies Record<string, ToolPolicy>;

export type CanonicalToolName = keyof typeof TOOL_POLICY;

// Numele rutate înainte de acest fix. Rămân valabile ca să nu se rupă niciun
// script care le folosea direct, dar nu apar în tools/list.
export const TOOL_ALIASES: Readonly<Record<string, CanonicalToolName>> = {
  trim_video: 'trim_clip',
  normalize_platform: 'normalize_for_platform',
};

function own(table: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(table, key);
}

export function isCanonicalToolName(name: string): name is CanonicalToolName {
  return own(TOOL_POLICY, name);
}

// Numele canonic al unui tool, sau undefined dacă nu există. hasOwnProperty, nu
// „in”: altfel „constructor” sau „toString” ar trece drept tool-uri.
export function resolveToolName(name: unknown): CanonicalToolName | undefined {
  if (typeof name !== 'string') return undefined;
  if (isCanonicalToolName(name)) return name;
  return own(TOOL_ALIASES, name) ? TOOL_ALIASES[name] : undefined;
}

// null = acces complet (CRON_SECRET sau un token cu "*").
export type GrantedScopes = readonly string[] | null;

export function hasScope(granted: GrantedScopes, scope: ToolScope): boolean {
  return granted === null || granted.includes('*') || granted.includes(scope);
}

export function isToolAllowed(granted: GrantedScopes, name: CanonicalToolName): boolean {
  return hasScope(granted, TOOL_POLICY[name].scope);
}

export function deniedMessage(name: CanonicalToolName, principal: string): string {
  const scope = TOOL_POLICY[name].scope;
  return `Tokenul „${principal}” nu are permisiunea ${scope} (${SCOPE_DESCRIPTIONS[scope]}), necesară pentru ${name}.`;
}

export interface ToolDefinition {
  name: string;
  [key: string]: unknown;
}

// tools/list: doar tool-urile la care tokenul are voie, fiecare cu titlu și
// adnotări. Fără adnotări clientul tratează orice tool ca distructiv, deci o
// simplă citire de status cere aceeași confirmare ca o randare.
export function decorateTools(tools: readonly ToolDefinition[], granted: GrantedScopes): ToolDefinition[] {
  const listed: ToolDefinition[] = [];
  for (const tool of tools) {
    // Un tool fără politică nu are nici handler, deci nu e listat nimănui.
    if (!isCanonicalToolName(tool.name)) continue;
    if (!isToolAllowed(granted, tool.name)) continue;
    const policy = TOOL_POLICY[tool.name];
    listed.push({
      ...tool,
      title: policy.title,
      annotations: { title: policy.title, ...policy.annotations },
    });
  }
  return listed;
}

export function toolsWithoutPolicy(tools: readonly ToolDefinition[]): string[] {
  return tools.map((tool) => tool.name).filter((name) => !isCanonicalToolName(name));
}

export function policiesWithoutTool(tools: readonly ToolDefinition[]): string[] {
  const advertised = new Set(tools.map((tool) => tool.name));
  return Object.keys(TOOL_POLICY).filter((name) => !advertised.has(name));
}
