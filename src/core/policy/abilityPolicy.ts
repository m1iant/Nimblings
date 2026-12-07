import { z } from "zod"
import { isSupportedFilePathPattern } from "./patternMatching"

const abilitySwitchSchema = z.enum(["allow", "deny"])
const policyProfileSchema = z.enum(["full_auto", "custom"])
const policySourceKindSchema = z.enum([
  "project_config",
  "session",
  "flow_run",
  "agent_target_context",
  "node_guard",
  "node_kind_cap",
])

export type AbilitySwitch = "allow" | "deny"
export type PolicyProfile = "full_auto" | "custom"
export type PolicySourceKind =
  | "project_config"
  | "session"
  | "flow_run"
  | "agent_target_context"
  | "node_guard"
  | "node_kind_cap"

export type PatternSet<T extends string = string> = {
  allow?: "*" | readonly T[]
  deny?: readonly T[]
}

export type ToolAbilityTag =
  | "file"
  | "search"
  | "shell"
  | "web"
  | "image"
  | "mcp"
  | "skill"
  | "agent"
  | "introspection"
  | "user_input"

export type ToolAbilityPolicy = {
  toolIds?: PatternSet
  toolTags?: PatternSet<ToolAbilityTag>
  mutating?: AbilitySwitch
}

export type PathPatternPolicy = PatternSet

export type FileAbilityPolicy = {
  read?: PathPatternPolicy
  write?: PathPatternPolicy
  delete?: PathPatternPolicy
}

export type ShellAbilityPolicy = {
  enabled?: boolean
  cwd?: PathPatternPolicy
  commands?: PatternSet
  timeout_ms?: {
    max?: number
  }
  output?: {
    max_bytes?: number
  }
  pty?: "allow" | "deny"
}

export type WebAbilityPolicy = {
  search?: AbilitySwitch
  fetch?: AbilitySwitch
  domains?: PatternSet
}

export type McpAbilityPolicy = {
  servers?: PatternSet
  tools?: PatternSet
  resources?: PatternSet
}

export type SkillAbilityPolicy = {
  skillNames?: PatternSet
  load?: AbilitySwitch
}

export type AgentAbilityPolicy = {
  spawn?: AbilitySwitch
  agentKinds?: PatternSet<"ordinary" | "nimbling" | "captain">
  maxDepth?: number
  maxFanout?: number
  maxParallelChildren?: number
}

export type TypeScriptAbilityPolicy = {
  execute?: AbilitySwitch
  bindings?: PatternSet<"inputs" | "variables.read" | "variables.write" | "logs">
  maxTimeoutMs?: number
}

export type VariableAbilityPolicy = {
  read?: PatternSet
  write?: PatternSet
}

export type RequestedAbilityPolicy = {
  id: string
  profile?: PolicyProfile
  source?: {
    kind: PolicySourceKind
    ref: string
  }
  tools?: ToolAbilityPolicy
  files?: FileAbilityPolicy
  shell?: ShellAbilityPolicy
  web?: WebAbilityPolicy
  mcp?: McpAbilityPolicy
  skills?: SkillAbilityPolicy
  agents?: AgentAbilityPolicy
  typescript?: TypeScriptAbilityPolicy
  variables?: VariableAbilityPolicy
}

export type EffectiveAbilityPolicy = Required<
  Pick<
    RequestedAbilityPolicy,
    "id" | "tools" | "files" | "shell" | "web" | "mcp" | "skills" | "agents" | "typescript" | "variables"
  >
> & {
  profile: PolicyProfile
  sourcePolicyIds: readonly string[]
  computedAt: string
  nodeKindCapsApplied: readonly string[]
}

const stringPatternSetSchema: z.ZodType<PatternSet> = patternSetSchema(z.string().min(1))

const toolAbilityTagSchema = z.enum([
  "file",
  "search",
  "shell",
  "web",
  "image",
  "mcp",
  "skill",
  "agent",
  "introspection",
  "user_input",
])

const toolAbilityPolicySchema: z.ZodType<ToolAbilityPolicy> = z
  .object({
    toolIds: stringPatternSetSchema.optional(),
    toolTags: patternSetSchema(toolAbilityTagSchema).optional(),
    mutating: abilitySwitchSchema.optional(),
  })
  .strict()

const pathPatternPolicySchema: z.ZodType<PathPatternPolicy> = stringPatternSetSchema
const filePathPatternSchema: z.ZodType<string> = z.string().min(1).superRefine((pattern, context) => {
  if (isSupportedFilePathPattern(pattern)) return
  context.addIssue({
    code: z.ZodIssueCode.custom,
    message: `Unsupported file policy globstar pattern "${pattern}". Only a terminal directory/** form is supported.`,
  })
})
const filePathPatternPolicySchema: z.ZodType<PathPatternPolicy> =
  patternSetSchema(filePathPatternSchema)

const fileAbilityPolicySchema: z.ZodType<FileAbilityPolicy> = z
  .object({
    read: filePathPatternPolicySchema.optional(),
    write: filePathPatternPolicySchema.optional(),
    delete: filePathPatternPolicySchema.optional(),
  })
  .strict()

const shellAbilityPolicySchema: z.ZodType<ShellAbilityPolicy> = z
  .object({
    enabled: z.boolean().optional(),
    cwd: pathPatternPolicySchema.optional(),
    commands: stringPatternSetSchema.optional(),
    timeout_ms: z
      .object({
        max: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    output: z
      .object({
        max_bytes: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    pty: z.enum(["allow", "deny"]).optional(),
  })
  .strict()

const webAbilityPolicySchema: z.ZodType<WebAbilityPolicy> = z
  .object({
    search: abilitySwitchSchema.optional(),
    fetch: abilitySwitchSchema.optional(),
    domains: stringPatternSetSchema.optional(),
  })
  .strict()

const mcpAbilityPolicySchema: z.ZodType<McpAbilityPolicy> = z
  .object({
    servers: stringPatternSetSchema.optional(),
    tools: stringPatternSetSchema.optional(),
    resources: stringPatternSetSchema.optional(),
  })
  .strict()

const skillAbilityPolicySchema: z.ZodType<SkillAbilityPolicy> = z
  .object({
    skillNames: stringPatternSetSchema.optional(),
    load: abilitySwitchSchema.optional(),
  })
  .strict()

const agentAbilityPolicySchema: z.ZodType<AgentAbilityPolicy> = z
  .object({
    spawn: abilitySwitchSchema.optional(),
    agentKinds: patternSetSchema(z.enum(["ordinary", "nimbling", "captain"])).optional(),
    maxDepth: z.number().int().nonnegative().optional(),
    maxFanout: z.number().int().nonnegative().optional(),
    maxParallelChildren: z.number().int().nonnegative().optional(),
  })
  .strict()

const typeScriptBindingSchema = z.enum(["inputs", "variables.read", "variables.write", "logs"])

const typeScriptAbilityPolicySchema: z.ZodType<TypeScriptAbilityPolicy> = z
  .object({
    execute: abilitySwitchSchema.optional(),
    bindings: patternSetSchema(typeScriptBindingSchema).optional(),
    maxTimeoutMs: z.number().int().positive().optional(),
  })
  .strict()

const variableAbilityPolicySchema: z.ZodType<VariableAbilityPolicy> = z
  .object({
    read: stringPatternSetSchema.optional(),
    write: stringPatternSetSchema.optional(),
  })
  .strict()

export const requestedAbilityPolicySchema: z.ZodType<RequestedAbilityPolicy> = z
  .object({
    id: z.string().min(1),
    profile: policyProfileSchema.optional(),
    source: z
      .object({
        kind: policySourceKindSchema,
        ref: z.string().min(1),
      })
      .strict()
      .optional(),
    tools: toolAbilityPolicySchema.optional(),
    files: fileAbilityPolicySchema.optional(),
    shell: shellAbilityPolicySchema.optional(),
    web: webAbilityPolicySchema.optional(),
    mcp: mcpAbilityPolicySchema.optional(),
    skills: skillAbilityPolicySchema.optional(),
    agents: agentAbilityPolicySchema.optional(),
    typescript: typeScriptAbilityPolicySchema.optional(),
    variables: variableAbilityPolicySchema.optional(),
  })
  .strict()

export const effectiveAbilityPolicySchema: z.ZodType<EffectiveAbilityPolicy> = z
  .object({
    id: z.string().min(1),
    profile: policyProfileSchema,
    sourcePolicyIds: z.array(z.string().min(1)),
    computedAt: z.string().min(1),
    nodeKindCapsApplied: z.array(z.string().min(1)),
    tools: toolAbilityPolicySchema,
    files: fileAbilityPolicySchema,
    shell: shellAbilityPolicySchema,
    web: webAbilityPolicySchema,
    mcp: mcpAbilityPolicySchema,
    skills: skillAbilityPolicySchema,
    agents: agentAbilityPolicySchema,
    typescript: typeScriptAbilityPolicySchema,
    variables: variableAbilityPolicySchema,
  })
  .strict()

function patternSetSchema<T extends string>(item: z.ZodType<T>): z.ZodType<PatternSet<T>> {
  return z
    .object({
      allow: z.union([z.literal("*"), z.array(item)]).optional(),
      deny: z.array(item).optional(),
    })
    .strict() as z.ZodType<PatternSet<T>>
}
