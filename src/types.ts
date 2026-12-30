/** `cancelled`: stopped before finishing, by a user cancel or because another step failed the run. */
export type StepStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed' | 'cancelled';
export type RunStatus = 'pending' | 'running' | 'passed' | 'failed' | 'cancelled';

/**
 * Whom the agents of a run may ask while they run. `off`: nobody. `agents`: only other harnesses – one that starts a run
 * answers its questions – never the user. `all`: the user too.
 */
export type InterruptMode = 'off' | 'agents' | 'all';

export interface StepConfig {
  id: string;
  /** Agent that runs this step (folder name under agents/). */
  agent: string;
  dependsOn?: string[];
  /** The repository this step's work is for – its code, or its review – (a GitHub `owner/name`, or a git URL), shown in the dashboard. */
  target?: string;
  optional?: boolean;
  /**
   * Steps this step is only useful with: when one of them is turned off for a run, this step is turned off too
   * (transitively). Independent of `dependsOn`, which is about inputs and order.
   */
  requires?: string[];
}

export interface LoopConfig {
  /** Step whose artifact decides whether to loop. */
  from: string;
  /** Step to restart, together with everything downstream of it. */
  to: string;
  until: { field: string; equals: unknown };
  /** Artifact field of `from` fed back to `to` on the next iteration. */
  feedbackField: string;
}

export interface Limits {
  maxIterations: number;
  stepTimeoutSec: number;
  runTimeoutSec: number;
  retries: number;
}

export interface RunnerConfig {
  command?: string[];
  /** How the CLI takes a model; `{model}` is replaced by the model from settings. Default `--model {model}`. */
  modelArgs?: string[];
  env?: Record<string, string>;
  /** Settings card of the runner: title, @rancher/icons glyph (e.g. `icon-github`) and how to log in. */
  title?: string;
  icon?: string;
  login?: string;
  /** Settings (environment variables) of the runner, e.g. its login token: shown on its card, passed to every agent. */
  settings?: SettingDecl[];
  /** Simulate only: delay multiplier (0 = instant). */
  speed?: number;
  /** Simulate only: how many iterations the loop source fails before it passes. */
  failFirst?: number;
}

/**
 * A run input declared in harness.config.json `inputs`: a field of the New-run form, `--input key=value` of the CLI and
 * a key of `inputs` in the API (REST and MCP). Every agent of the run gets all the inputs.
 */
export interface RunInputDecl {
  key: string;
  label: string;
  /** `url`: one http(s) URL; `urls`: list of http(s) URLs (one per line); `list`: list of strings; `text`: one string. */
  type: 'url' | 'urls' | 'list' | 'text';
  /** A run can't start without it. */
  required?: boolean;
  /** `false`: not a field of the dashboard's forms, for an input that only a caller (another harness) gives, through the API. */
  form?: boolean;
  help?: string;
  placeholder?: string;
}

/** Where `install` copies the agents' skill folders, the orchestrator agent and the MCP config in a repo. */
export interface InstallConfig {
  /** Folders (relative to the repo) that receive one sub-folder per agent skill. */
  skills?: string[];
  /** The orchestrator agent file (relative to the harness folder) and its destinations in the repo. */
  orchestrator?: { source: string; targets: string[] };
  /** Destination of mcp.json in the repo. */
  mcp?: string;
  /** Printed when the install is done. */
  hint?: string;
}

export interface HarnessConfig {
  name: string;
  /** The page of this configuration (e.g. its folder on GitHub), opened from its name in the dashboard; without one the name is not a link. */
  url?: string | null;
  /**
   * The repository the harness checks out, which the agents work in: `repo` (a GitHub `owner/name`, or any git URL), its local `path` (relative to the config),
   * and `setup`, a command run in a fresh checkout to install its dependencies (`prepare`, and every run's own workspace
   * when the harness gives each run one: RANCHER_HARNESS_WORKSPACES). Without it, for a pipeline that works inside no
   * repository, each run gets an empty folder of its own.
   */
  checkout?: { repo?: string; path?: string; setup?: string[] };
  runner: string;
  runners: Record<string, RunnerConfig>;
  mcpConfig?: string;
  limits?: Partial<Limits>;
  steps: StepConfig[];
  loop?: LoopConfig;
  /** The config's own tools agents may list in agent.json `tools` (relative to the config), added to the harness's `tools/`. */
  toolsDir?: string;
  /** The run inputs (e.g. the URL of an issue or a pull request), besides the prompt (`notes`) and the title every run has. */
  inputs?: RunInputDecl[];
  install?: InstallConfig;
  /** `run --demo`: the title and inputs of the offline demo run. */
  demo?: { title?: string; inputs?: Record<string, string | string[]> };
  /** Absolute directory of the config file (set by loadConfig). */
  dir?: string;
}

/** agents/<name>/agent.json */
export interface AgentManifest {
  name: string;
  title: string;
  icon: string;
  /** @rancher/icons glyph name used by the dashboard (e.g. "github" → class icon-github). */
  rancherIcon?: string;
  /** `harness`: its work is a run of the harness it is named after; the dashboard draws its card differently. None: a normal agent. */
  type?: 'harness';
  description: string;
  mcp: string[];
  tools: string[];
  /** Behaviour flags of the agent. */
  args?: AgentArgs;
  /**
   * Credentials and parameters the agent needs (environment variables). They are set per agent in Settings and
   * passed only to this agent's process. Two agents declaring the same key share the value.
   */
  settings?: SettingDecl[];
  output: {
    required: string[];
    /** Array field → justification field: the array must be non-empty unless the justification is a non-empty string. */
    nonEmptyUnless?: Record<string, string>;
  };
}

/** `args` of agents/<name>/agent.json. */
export interface AgentArgs {
  /**
   * Whether the run may restart from this agent's step, and whether a rerun may interrupt it while it runs.
   * Set false for non-idempotent work (e.g. pushing commits) that must finish before anything restarts. Default true.
   */
  rerunEnabled?: boolean;
  /**
   * Whether the agent's step runs by default (default true). The harness gives every agent an `<AGENT>_ENABLED`
   * setting with this default; a run can override it per step.
   */
  enabled?: boolean;
}

/** A specialised agent: its manifest, folder (bundled tools) and SKILL.md instructions. */
export interface Agent extends AgentManifest {
  /** One of the engine's own agents (builtins/), not of the configuration. */
  builtin?: boolean;
  dir: string;
  skill: string;
  skillMeta: Record<string, string>;
}

export type Artifact = Record<string, unknown> & { status?: string; summary?: string; reason?: string };

export interface Feedback {
  fromStep: string;
  iteration: number;
  summary?: string;
  items: unknown[];
}

export interface UpstreamContext {
  step: string;
  title: string;
  status: StepStatus;
  artifact: Artifact;
}

export interface StepHistoryEntry {
  /** Rerun number; absent/0 for the original run. */
  pass?: number;
  iteration: number;
  status: StepStatus;
  summary?: string;
  error?: string;
  artifact?: string;
  /** The `status` its agent reported, e.g. pass or fail; `failed` when its work was a run of another harness, and that one failed. */
  result?: string;
  warnings?: string[];
}

export interface StepState {
  id: string;
  agent: string;
  /** @deprecated runs created before the harness → agent rename stored the agent here. */
  harness?: string;
  title: string;
  icon: string;
  description: string;
  dependsOn: string[];
  optional: boolean;
  status: StepStatus;
  attempts: number;
  /** Rerun number of the current/last iteration of this step; absent/0 for the original run. */
  pass?: number;
  iteration: number;
  history: StepHistoryEntry[];
  /** From `args.rerunEnabled` in agent.json; undefined (runs created before the flag existed) means true. */
  rerunEnabled?: boolean;
  /** Turned off for this run (`<AGENT>_ENABLED`, or the run's `enabled`): reported skipped, its agent does not start. */
  disabled?: boolean;
  startedAt?: string;
  finishedAt?: string;
  summary?: string;
  error?: string;
  artifact?: string;
  /** The sources a `done` agent needed and could not read, as it listed them (`unread` of its artifact). */
  warnings?: string[];
  /** A step of the engine itself (see pipeline/builtins), run after the pipeline; not part of the config. */
  builtin?: boolean;
}

/** `notes` is the run prompt: sent to every step; a rerun may replace it. */
/**
 * The prompt (`notes`), the `title` and the declared inputs by key. `issue` is the main one, what the run is about: an
 * issue, a pull request or any other URL (its `label` in the config says which).
 */
export type RunInputs = { issue?: string; notes?: string; title?: string; [declared: string]: string | string[] | undefined };

/** A file uploaded with a run's prompt/notes (base64-encoded bytes). */
export interface AttachmentInput {
  name: string;
  type?: string;
  content: string;
}

/** Metadata of a file saved under `<runDir>/attachments/`. */
export interface RunAttachment {
  name: string;
  /** Relative path inside the run directory, e.g. `attachments/spec.md`. */
  path: string;
  size: number;
  type?: string;
}

/** A question an agent asked while it ran (see pipeline/Questions). */
export interface RunQuestion {
  id: string;
  step: string;
  pass?: number;
  iteration: number;
  question: string;
  /** Suggested answers; the user can always answer something else. */
  options?: string[];
  /**
   * `open`: its agent is waiting. `dismissed`: the user left the decision to the agent. `closed`: the agent stopped
   * (cancelled, interrupted, timed out) or went on before an answer came.
   */
  status: 'open' | 'answered' | 'dismissed' | 'closed';
  answer?: string;
  /** Files the user attached to the answer. */
  attachments?: RunAttachment[];
  /** When the run took it in; it gives their order. */
  askedAt: string;
  answeredAt?: string;
  /** Of a dismissed one: no answer came within the run's `answerTimeoutSec`. */
  expired?: boolean;
}

/** A message of a run's chat (see chat/ChatService). */
export interface ChatMessage {
  id: string;
  role: 'user' | 'agent';
  /** `user`: the agent it is for. `agent`: who replied. Absent: the harness. */
  agent?: string;
  /** Of a message another agent or service sent, through the API or MCP. */
  via?: 'api';
  /** Markdown in a reply. */
  text: string;
  at: string;
  attachments?: RunAttachment[];
  /** Of a reply. */
  status?: 'pending' | 'done' | 'failed' | 'stopped';
  /** Of a `pending` reply: what its agent does now, from its log. Its `text` is there as soon as it is written. */
  doing?: string;
  error?: string;
  /** Something the reply did besides answering, e.g. a saved state document. */
  note?: string;
  /** The message a reply answers. */
  replyTo?: string;
}

/** A finished reply of a run's chat, in the list of runs: enough to notify the user. */
export interface ChatReply { id: string; agent?: string; text: string; failed?: boolean }

/** A run of another harness that an agent of a run started: the base URL of that harness, and the run's id there. */
export interface SubRun { url: string; id: string }

export interface RunState {
  id: string;
  pipeline: string;
  /** `running` until the built-in steps are done too, not only the pipeline. */
  status: RunStatus;
  /** How the pipeline ended, while the built-in steps run after it: the result the run will have. */
  outcome?: { status: 'passed' | 'failed' | 'cancelled'; error?: string };
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  inputs: RunInputs;
  /** Files attached to the run prompt (stored under `<runDir>/attachments/`). */
  attachments?: RunAttachment[];
  /** Whom the agents may ask questions, and wait for the answers. */
  interruptMode?: InterruptMode;
  /** What the agents asked, oldest first. */
  /** In interrupt mode, how long an agent waits for an answer before it decides by itself. Absent: without limit. */
  answerTimeoutSec?: number;
  questions?: RunQuestion[];
  runner: string;
  /** Model configured for the runner in harness.settings.json, if any. */
  model?: string;
  /** The agents' working directory, and the repository it is a checkout of. */
  checkout: { repo?: string; path: string };
  /** The repositories the pipeline works on (the config's `checkout`, and the `target` of its steps). Absent in runs of older versions. */
  repos?: string[];
  /** The runs of other harnesses its steps started, by step id. Read from the run's folder (SubRuns). */
  subRuns?: Record<string, SubRun>;
  limits: Limits;
  iteration: number;
  /** Reruns so far; the current pass is `reruns.length` (0 = the original run). Iterations restart at 1 on each rerun. */
  reruns?: RerunRecord[];
  loop: LoopConfig | null;
  steps: Record<string, StepState>;
  /** The built-in steps (the harness's builtins/), run after the pipeline, by id. */
  builtins?: Record<string, StepState>;
  error?: string;
  summary?: string;
}

/** One "rerun from this card" request. */
export interface RerunRecord {
  at: string;
  from: string;
  /** Rerun number (1-based): files of this pass are named `<step>-r<pass>-<iteration>`. */
  pass: number;
  /** Steps executed again; the others kept their previous result. */
  steps: string[];
  /** Run prompt (`inputs.notes`) in effect from this rerun on. */
  prompt?: string;
  /** Run prompt it replaced. */
  previousPrompt?: string;
}

export interface RunEvent {
  ts: string;
  type: string;
  /** Rerun number; absent for the original run. */
  pass?: number;
  iteration: number;
  step?: string;
  [key: string]: unknown;
}

export interface RunnerContext {
  step: StepConfig;
  agent: Agent;
  prompt: string;
  promptFile: string;
  artifactPath: string;
  markdownPath: string;
  inputs: RunInputs;
  context: UpstreamContext[];
  feedback: Feedback | null;
  iteration: number;
  attempt: number;
  cwd: string;
  runDir: string;
  /** Folder of the bundled tools (`{toolsDir}` in runner commands). */
  toolsDir: string;
  /** Where the agent's questions to the user go (RANCHER_HARNESS_QUESTIONS / _ASKER); absent unless the run is in interrupt mode. */
  questions?: { dir: string; asker: string };
  /** The agent replies to this message of the run's chat, instead of doing its step. */
  chat?: { message: string };
  signal: AbortSignal;
  log: (text: string) => void;
}

/** A runner executes one agent step; it must write `artifactPath` (JSON) before resolving. */
export interface Runner {
  execute(ctx: RunnerContext): Promise<void>;
}

// ── LLM settings (harness.settings.json) ─────────────────────────────────────

export interface RunnerSettings {
  /** Model name passed to the agent CLI through the runner's `modelArgs` (e.g. `--model <model>`). */
  model?: string;
  /** Extra CLI arguments appended to the runner command. */
  extraArgs?: string[];
}

export interface Settings {
  defaultRunner?: string;
  /** Path of the agents' working directory, instead of the config's `checkout.path`. */
  checkout?: string;
  maxIterations?: number;
  /** Whom the agents may ask questions while they run, by default (default `off`). */
  interruptMode?: InterruptMode;
  runners?: Record<string, RunnerSettings>;
  /** Environment for the agent process: credentials, endpoints, e2e settings. */
  env?: Record<string, string>;
}

/** A setting (environment variable) declared by an agent in agent.json or by an MCP server in mcp.json. */
export interface SettingDecl {
  key: string;
  label: string;
  help?: string;
  secret?: boolean;
  /** The agent cannot work without it: the step fails as `blocked` before the agent starts when it is not set. */
  required?: boolean;
  /**
   * `boolean`: a checkbox, saved as "true"/"false". `steps`: which steps of another harness run, saved as `<step>=on` or
   * `<step>=off`, separated by commas, for those that differ from what runs while nothing is chosen.
   */
  type?: 'boolean' | 'steps';
  /** Of `steps`: the setting with the base URL of that harness. */
  harness?: string;
  /** Of `steps`: whether these run while nothing is chosen for them, instead of what that harness does by itself. */
  defaults?: Record<string, boolean>;
  /** Value used while it is not set. */
  default?: string;
}

/** An MCP server entry of mcp.json. `oauth` and `settings` are harness-only and removed before agents see it. */
export interface McpServerEntry {
  type?: string;
  url?: string;
  command?: string;
  args?: string[];
  headers?: Record<string, string>;
  /** Pre-registered OAuth client, for servers without dynamic registration. Values may use `${ENV}`. */
  oauth?: { clientId?: string; clientSecret?: string; scope?: string };
  /** Labels/help for the `${VARS}` the entry references. */
  settings?: SettingDecl[];
  [key: string]: unknown;
}

export interface EnvField {
  key: string;
  label: string;
  help: string;
  secret: boolean;
  /** Runner the variable belongs to (login of the agent CLI). */
  runner?: string;
  /** An agent declares it as required: its steps are blocked while it is not set. */
  required?: boolean;
  /** Agents that declare the variable in their agent.json: only they receive it. */
  agents?: string[];
  /** MCP servers whose mcp.json entry references it: agents using those servers receive it. */
  mcpServers?: string[];
  type?: SettingDecl['type'];
  harness?: string;
  defaults?: Record<string, boolean>;
  default?: string;
}

/** A step of another harness, its built-in ones too, for a setting of type `steps`: whether it runs while nothing is chosen. */
export interface HarnessStep {
  id: string;
  title: string;
  enabled: boolean;
}

export interface SettingsUpdate {
  defaultRunner?: string | null;
  checkout?: string | null;
  maxIterations?: number | null;
  interruptMode?: InterruptMode | null;
  runners?: Record<string, RunnerSettings>;
  /** string = set, null = remove, absent = keep (so secrets never need to round-trip). */
  env?: Record<string, string | null>;
}

export interface EnvView extends EnvField {
  /** Non-secret value (secrets are never returned). */
  value?: string;
  set: boolean;
  hint?: string;
  /** Set in the shell that started the harness, which overrides the file: `value` is that one. */
  fromEnvironment: boolean;
  custom: boolean;
}

export interface SettingsView {
  file: string;
  exists: boolean;
  defaults: { runner: string; checkout?: string; maxIterations: number; interruptMode: InterruptMode };
  /** Runner committed in harness.config.json, used when no defaultRunner is set. */
  pipelineRunner: string;
  settings: { defaultRunner?: string; checkout?: string; maxIterations?: number; interruptMode?: InterruptMode; runners: Record<string, RunnerSettings> };
  env: EnvView[];
  /** Command each runner executes, with model/extra args applied (prompt elided), and its settings card info. */
  runners: { name: string; command: string; agentCli: boolean; title: string; icon: string; login?: string }[];
}

export interface ConnectionCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ConnectionResult {
  runner: string;
  ok: boolean;
  checks: ConnectionCheck[];
  output?: string;
}

export type McpAuthStatus = 'connected' | 'expired' | 'disconnected' | 'not-applicable';

/** An MCP server of mcp.json and its OAuth sign-in state (see McpOAuth). */
export interface McpServerView {
  name: string;
  type: string;
  url?: string;
  /** `not-applicable` for local (stdio) servers, which need no sign-in. */
  auth: McpAuthStatus;
  /** Settings variables its mcp.json entry references (e.g. `${MY_TOKEN}` in a header). */
  env: string[];
  expiresAt?: string;
  connectedAt?: string;
}
