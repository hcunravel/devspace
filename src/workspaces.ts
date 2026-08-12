import { randomBytes } from "node:crypto";
import type {
  WorkspaceConversationBinding,
  WorkspaceMode,
  WorkspaceStore,
} from "./workspace-store.js";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { loadProjectContextFiles } from "@earendil-works/pi-coding-agent";
import type { ServerConfig } from "./config.js";
import { createManagedWorktree } from "./git-worktrees.js";
import {
  AccessDeniedError,
  assertAllowedPath,
  isPathInsideRoot,
  resolveAllowedPath,
} from "./roots.js";
import {
  loadWorkspaceSkills,
  markSkillActivated,
  resolveSkillReadPath,
  type LoadedSkills,
  type SkillReadResolution,
} from "./skills.js";
import {
  loadLocalAgentProfiles,
  type LocalAgentProfile,
} from "./local-agent-profiles.js";

export interface LoadedAgentsFile {
  path: string;
  content: string;
}

export interface AvailableAgentsFile {
  path: string;
}

export interface WorkspaceWorktree {
  path: string;
  baseRef: string;
  baseSha: string;
  dirtySource: boolean;
  detached: boolean;
  managed: boolean;
}

export interface Workspace {
  id: string;
  root: string;
  mode: WorkspaceMode;
  sourceRoot?: string;
  worktree?: WorkspaceWorktree;
  skills: LoadedSkills["skills"];
  skillDiagnostics: LoadedSkills["diagnostics"];
  agentProfiles: LocalAgentProfile[];
  activatedSkillDirs: Set<string>;
  loadedAgentsPaths: Set<string>;
  loadedAgentsRealPaths: Set<string>;
}

export interface WorkspaceContext {
  workspace: Workspace;
  agentsFiles: LoadedAgentsFile[];
  availableAgentsFiles: AvailableAgentsFile[];
  workspaceReused: boolean;
  includeBootstrapContext: boolean;
}

export interface WorkspaceReadPath {
  absolutePath: string;
  readRoots: string[];
  skillRead?: SkillReadResolution;
}

export interface OpenWorkspaceInput {
  path: string;
  mode?: WorkspaceMode;
  baseRef?: string;
}

export interface OpenWorkspaceOptions {
  conversationScopeId?: string;
}

export class WorkspaceRegistry {
  private readonly workspaces = new Map<string, Workspace>();
  private readonly pendingCheckoutOpens = new Map<string, Promise<WorkspaceContext>>();

  constructor(
    private readonly config: ServerConfig,
    private readonly store?: WorkspaceStore,
  ) {}

  async openWorkspace(
    input: string | OpenWorkspaceInput,
    openOptions: OpenWorkspaceOptions = {},
  ): Promise<WorkspaceContext> {
    const options = typeof input === "string" ? { path: input } : input;
    const persisted = this.store?.getSessionByRoot(resolve(options.path));
    if (persisted?.mode === "worktree" && persisted.managed) {
      return this.restoreManagedWorktree(persisted);
    }

    const conversationScopeId = openOptions.conversationScopeId;
    if (!conversationScopeId || !this.store) {
      return this.openNewWorkspace(options);
    }

    const mode = options.mode ?? "checkout";
    if (mode === "worktree") {
      return this.openWorktreeWorkspace(options.path, options.baseRef);
    }

    const projectKey = await this.conversationProjectKey(options.path);
    const targetKey = JSON.stringify(["checkout", projectKey, null]);
    const operationKey = JSON.stringify([conversationScopeId, targetKey]);
    const pending = this.pendingCheckoutOpens.get(operationKey);
    if (pending) {
      const context = await pending;
      return { ...context, workspaceReused: true, includeBootstrapContext: false };
    }

    const open = this.openConversationCheckout(options, conversationScopeId, targetKey);
    this.pendingCheckoutOpens.set(operationKey, open);
    try {
      return await open;
    } finally {
      if (this.pendingCheckoutOpens.get(operationKey) === open) {
        this.pendingCheckoutOpens.delete(operationKey);
      }
    }
  }

  private async openNewWorkspace(options: OpenWorkspaceInput): Promise<WorkspaceContext> {
    const mode = options.mode ?? "checkout";
    if (mode === "worktree") {
      return this.openWorktreeWorkspace(options.path, options.baseRef);
    }

    return this.openCheckoutWorkspace(options.path);
  }

  private async openConversationCheckout(
    input: OpenWorkspaceInput,
    conversationScopeId: string,
    targetKey: string,
  ): Promise<WorkspaceContext> {
    const binding = this.store?.getConversationBinding(conversationScopeId, targetKey);
    if (binding) {
      const reusableWorkspace = await this.findReusableCheckoutWorkspace(binding);
      if (reusableWorkspace) {
        const context = await this.reusedWorkspaceContext(reusableWorkspace);
        this.store?.touchConversationBinding(conversationScopeId, targetKey);
        return { ...context, includeBootstrapContext: false };
      }

      this.workspaces.delete(binding.workspaceSessionId);
      this.store?.deleteConversationBinding(conversationScopeId, targetKey);
    }

    const context = await this.openCheckoutWorkspace(input.path);
    this.store?.setConversationBinding({
      conversationScopeId,
      targetKey,
      workspaceSessionId: context.workspace.id,
    });
    return context;
  }

  private async findReusableCheckoutWorkspace(
    binding: WorkspaceConversationBinding,
  ): Promise<Workspace | undefined> {
    const session = this.store?.getSession(binding.workspaceSessionId);
    if (!session || session.status !== "active" || session.mode !== "checkout") {
      return undefined;
    }

    let root: string;
    try {
      root = this.assertWorkspaceRootAllowed(session.root, session.mode, session.sourceRoot);
      const rootStats = await stat(root);
      if (!rootStats.isDirectory()) return undefined;
    } catch (error) {
      if (
        error instanceof AccessDeniedError
        || (isErrnoException(error) && (error.code === "ENOENT" || error.code === "ENOTDIR"))
      ) {
        return undefined;
      }
      throw error;
    }

    const workspace = this.getWorkspace(binding.workspaceSessionId);
    if (workspace.mode !== "checkout" || workspace.root !== root) return undefined;
    return workspace;
  }

  private async conversationProjectKey(path: string): Promise<string> {
    return canonicalPath(assertAllowedPath(path, this.config.allowedRoots));
  }

  private async reusedWorkspaceContext(workspace: Workspace): Promise<WorkspaceContext> {
    workspace.agentProfiles = await loadLocalAgentProfiles(this.config, workspace.root);
    const agentsFiles = await this.loadInitialAgentsFiles(workspace.root);
    await this.rememberAgentsFiles(workspace, agentsFiles);
    return {
      workspace,
      agentsFiles,
      availableAgentsFiles: [],
      workspaceReused: true,
      includeBootstrapContext: true,
    };
  }

  getWorkspace(workspaceId: string): Workspace {
    const workspace = this.workspaces.get(workspaceId);
    if (workspace) {
      this.store?.touchSession(workspaceId);
      return workspace;
    }

    const session = this.store?.getSession(workspaceId);
    if (!session) {
      throw new Error(
        `Unknown workspaceId: ${workspaceId}. Open the target project or worktree again and continue with the new workspaceId.`,
      );
    }

    const root = this.assertWorkspaceRootAllowed(session.root, session.mode, session.sourceRoot);
    const restoredWorkspace: Workspace = {
      id: session.id,
      root,
      mode: session.mode,
      sourceRoot: session.sourceRoot,
      worktree:
        session.mode === "worktree"
          ? {
              path: root,
              baseRef: session.baseRef ?? "HEAD",
              baseSha: session.baseSha ?? "",
              dirtySource: false,
              detached: true,
              managed: session.managed,
            }
          : undefined,
      ...this.loadSkillsForWorkspace(root),
      agentProfiles: [],
      activatedSkillDirs: new Set(),
      loadedAgentsPaths: new Set(),
      loadedAgentsRealPaths: new Set(),
    };
    this.store?.touchSession(workspaceId);
    this.workspaces.set(restoredWorkspace.id, restoredWorkspace);

    return restoredWorkspace;
  }

  resolvePath(workspace: Workspace, inputPath: string): string {
    const absolutePath = resolveAllowedPath(inputPath, workspace.root, [workspace.root]);
    if (!isPathInsideRoot(absolutePath, workspace.root)) {
      throw new Error(`Path is outside workspace root: ${inputPath}`);
    }

    return absolutePath;
  }

  resolveReadPath(workspace: Workspace, inputPath: string): WorkspaceReadPath {
    try {
      return {
        absolutePath: this.resolvePath(workspace, inputPath),
        readRoots: [workspace.root],
      };
    } catch (workspaceError) {
      const skillRead = resolveSkillReadPath(
        workspace.skills,
        workspace.activatedSkillDirs,
        inputPath,
      );
      if (!skillRead) throw workspaceError;

      return {
        absolutePath: skillRead.absolutePath,
        readRoots: [workspace.root, skillRead.skill.baseDir],
        skillRead,
      };
    }
  }

  markReadPathLoaded(workspace: Workspace, readPath: WorkspaceReadPath): void {
    if (readPath.skillRead?.isSkillFile) {
      markSkillActivated(workspace.activatedSkillDirs, readPath.skillRead.skill);
    }
  }

  markSkillActivated(workspace: Workspace, skill: Workspace["skills"][number]): void {
    markSkillActivated(workspace.activatedSkillDirs, skill);
  }

  resolveWorkingDirectory(workspace: Workspace, workingDirectory: string | undefined): string {
    const directory = workingDirectory ? this.resolvePath(workspace, workingDirectory) : workspace.root;
    return assertAllowedPath(directory, [workspace.root]);
  }

  async loadAgentsFilesForPath(
    workspace: Workspace,
    absolutePath: string,
    pathType: "auto" | "directory" | "file" = "auto",
  ): Promise<LoadedAgentsFile[]> {
    const root = resolve(workspace.root);
    const resolvedRoot = (await tryRealpath(root)) ?? root;
    const resolvedPath = resolve(absolutePath);
    let directory = pathType === "directory" ? resolvedPath : dirname(resolvedPath);
    if (pathType === "auto") {
      try {
        directory = (await stat(resolvedPath)).isDirectory()
          ? resolvedPath
          : dirname(resolvedPath);
      } catch {
        directory = dirname(resolvedPath);
      }
    }
    const directories: string[] = [];

    while (isPathInsideRoot(directory, root)) {
      directories.push(directory);
      if (directory === root) break;
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }

    const discovered: LoadedAgentsFile[] = [];
    for (const contextDirectory of directories.reverse()) {
      for (const fileName of CONTEXT_FILE_NAMES) {
        const path = join(contextDirectory, fileName);
        const normalizedPath = resolve(path);
        if (workspace.loadedAgentsPaths.has(normalizedPath)) continue;

        const realPath = await tryRealpath(path);
        if (!realPath || !isPathInsideRoot(realPath, resolvedRoot)) continue;
        if (workspace.loadedAgentsRealPaths.has(realPath)) {
          workspace.loadedAgentsPaths.add(normalizedPath);
          continue;
        }

        try {
          const content = await readFile(realPath, "utf8");
          const file = { path: normalizedPath, content };
          await this.rememberAgentsFiles(workspace, [file], [realPath]);
          discovered.push(file);
        } catch {
          // Context files can disappear between resolution and reading.
        }
      }
    }

    return discovered;
  }

  private async openCheckoutWorkspace(path: string): Promise<WorkspaceContext> {
    const requestedRoot = resolve(path);
    if (isPathInsideRoot(requestedRoot, resolve(this.config.worktreeRoot))) {
      throw new Error(
        `Path is inside the managed worktree root but has no active persisted session: ${path}`,
      );
    }
    const root = assertAllowedPath(path, this.config.allowedRoots);
    await mkdir(root, { recursive: true });

    const rootStats = await stat(root);
    if (!rootStats.isDirectory()) {
      throw new Error(`Workspace root must be a directory: ${path}`);
    }

    return this.createWorkspaceContext({ root, mode: "checkout" });
  }

  private async restoreManagedWorktree(
    session: NonNullable<ReturnType<WorkspaceStore["getSessionByRoot"]>>,
  ): Promise<WorkspaceContext> {
    const root = this.assertWorkspaceRootAllowed(
      session.root,
      session.mode,
      session.sourceRoot,
    );
    const rootStats = await stat(root).catch(() => undefined);
    if (!rootStats?.isDirectory()) {
      throw new Error(
        `Stored managed worktree no longer exists: ${root}. Open the source checkout in worktree mode to create a new one.`,
      );
    }

    let workspace = this.workspaces.get(session.id);
    if (!workspace) {
      workspace = {
        id: session.id,
        root,
        mode: "worktree",
        sourceRoot: session.sourceRoot,
        worktree: {
          path: root,
          baseRef: session.baseRef ?? "HEAD",
          baseSha: session.baseSha ?? "",
          dirtySource: false,
          detached: true,
          managed: true,
        },
        ...this.loadSkillsForWorkspace(root),
        agentProfiles: await loadLocalAgentProfiles(this.config, root),
        activatedSkillDirs: new Set(),
        loadedAgentsPaths: new Set(),
        loadedAgentsRealPaths: new Set(),
      };
      this.workspaces.set(workspace.id, workspace);
    }
    this.store?.touchSession(session.id);
    const agentsFiles = await this.loadInitialAgentsFiles(root);
    await this.rememberAgentsFiles(workspace, agentsFiles);
    return {
      workspace,
      agentsFiles,
      availableAgentsFiles: [],
      workspaceReused: true,
      includeBootstrapContext: true,
    };
  }

  private async openWorktreeWorkspace(path: string, baseRef: string | undefined): Promise<WorkspaceContext> {
    const worktree = await createManagedWorktree({
      sourcePath: path,
      baseRef,
      config: this.config,
    });

    return this.createWorkspaceContext({
      root: worktree.path,
      mode: "worktree",
      sourceRoot: worktree.sourceRoot,
      worktree,
    });
  }

  private async createWorkspaceContext(input: {
    root: string;
    mode: WorkspaceMode;
    sourceRoot?: string;
    worktree?: WorkspaceWorktree;
  }): Promise<WorkspaceContext> {
    const workspace: Workspace = {
      id: `ws_${randomBytes(5).toString("hex")}`,
      root: input.root,
      mode: input.mode,
      sourceRoot: input.sourceRoot,
      worktree: input.worktree,
      ...this.loadSkillsForWorkspace(input.root),
      agentProfiles: await loadLocalAgentProfiles(this.config, input.root),
      activatedSkillDirs: new Set(),
      loadedAgentsPaths: new Set(),
      loadedAgentsRealPaths: new Set(),
    };

    this.store?.createSession({
      id: workspace.id,
      root: workspace.root,
      mode: workspace.mode,
      sourceRoot: workspace.sourceRoot,
      baseRef: workspace.worktree?.baseRef,
      baseSha: workspace.worktree?.baseSha,
      managed: workspace.worktree?.managed,
    });
    this.workspaces.set(workspace.id, workspace);
    const agentsFiles = await this.loadInitialAgentsFiles(workspace.root);
    await this.rememberAgentsFiles(workspace, agentsFiles);

    return {
      workspace,
      agentsFiles,
      availableAgentsFiles: [],
      workspaceReused: false,
      includeBootstrapContext: true,
    };
  }

  private loadSkillsForWorkspace(root: string): Pick<Workspace, "skills" | "skillDiagnostics"> {
    const result = loadWorkspaceSkills(this.config, root);
    return {
      skills: result.skills,
      skillDiagnostics: result.diagnostics,
    };
  }

  private assertWorkspaceRootAllowed(root: string, mode: WorkspaceMode, sourceRoot: string | undefined): string {
    if (mode === "worktree") {
      if (!sourceRoot) {
        throw new Error(`Stored worktree workspace is missing sourceRoot: ${root}`);
      }
      assertAllowedPath(sourceRoot, this.config.allowedRoots);
      return assertAllowedPath(root, [this.config.worktreeRoot]);
    }

    return assertAllowedPath(root, this.config.allowedRoots);
  }

  private async loadInitialAgentsFiles(root: string): Promise<LoadedAgentsFile[]> {
    const agentDir = resolve(this.config.agentDir);
    const resolvedRoot = (await tryRealpath(root)) ?? root;
    const resolvedAgentDir = (await tryRealpath(agentDir)) ?? agentDir;
    const loadedFiles: LoadedAgentsFile[] = [];

    for (const file of loadProjectContextFiles({ cwd: root, agentDir })) {
      const path = resolve(file.path);
      if (!isInitialAgentsFilePath(path, root, agentDir)) continue;

      const content = await readResolvedContextFile(path, resolvedRoot, resolvedAgentDir);
      if (content === undefined) continue;

      loadedFiles.push({ path, content });
    }

    return loadedFiles;
  }

  private async rememberAgentsFiles(
    workspace: Workspace,
    files: LoadedAgentsFile[],
    realPaths?: string[],
  ): Promise<void> {
    for (const [index, file] of files.entries()) {
      workspace.loadedAgentsPaths.add(resolve(file.path));
      const realPath = realPaths?.[index] ?? await tryRealpath(file.path);
      if (realPath) workspace.loadedAgentsRealPaths.add(realPath);
    }
  }
}

async function canonicalPath(path: string): Promise<string> {
  const missingSegments: string[] = [];
  let candidate = path;

  while (true) {
    try {
      return resolve(await realpath(candidate), ...missingSegments.slice().reverse());
    } catch (error) {
      if (!isErrnoException(error) || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) {
        throw error;
      }

      const parent = dirname(candidate);
      if (parent === candidate) return path;
      missingSegments.push(basename(candidate));
      candidate = parent;
    }
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

const CONTEXT_FILE_NAMES = new Set(["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]);

export function formatAgentsPath(path: string, workspaceRoot: string | undefined): string {
  if (!workspaceRoot) return path.split(sep).join("/");

  const relationship = relative(workspaceRoot, path);
  if (
    relationship === "" ||
    relationship.startsWith("..") ||
    relationship === ".." ||
    relationship.includes(`..${sep}`)
  ) {
    return path.split(sep).join("/");
  }

  return relationship.split(sep).join("/");
}

function isInitialAgentsFilePath(path: string, root: string, agentDir: string): boolean {
  if (isPathInsideRoot(path, agentDir)) return true;
  return isPathInsideRoot(path, root) && dirname(path) === root;
}

async function readResolvedContextFile(
  path: string,
  root: string,
  agentDir: string,
): Promise<string | undefined> {
  try {
    const resolvedPath = await realpath(path);
    if (!isInitialAgentsFilePath(resolvedPath, root, agentDir)) return undefined;
    return await readFile(resolvedPath, "utf8");
  } catch {
    return undefined;
  }
}

async function tryRealpath(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}
