import * as vscode from 'vscode';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import WebviewWorkflow from '@/workflow/webview';
import MarkdownWorkflow from '@/workflow/markdown';
import ReactWebviewHtmlWorkflow from '@/workflow/react-webview-html';
import { ExtensionContextProvider } from '@common/providers/extension-context.provider';
import { RecentProjectsService } from '@modules/recent-projects/recent-projects.service';
import { GitVirtualContentProvider } from '@modules/git/providers/git-virtual-content.provider';
import { RECENT_PROJECTS_CONTEXT_KEYS, RECENT_PROJECTS_STORAGE_KEYS } from '@/modules/recent-projects/constants/recent-projects.constant';
import type {
  DiagnosticSummary,
  FocusLockState,
  GitFileStatus,
  MetadataPatchItem,
  RecentProjectFileItem,
  RecentProjectItem,
  RecentProjectsWebviewMessage,
  WebviewRequestId,
  GitMetadataContext,
  RecentProjectQuickPickItem,
} from '@modules/recent-projects/recent-projects.type';

const execFileAsync = promisify(execFile);

interface ParcelWatchEvent {
  path: string;
  type: 'create' | 'update' | 'delete';
}

interface ParcelWatchSubscription {
  unsubscribe(): Promise<void>;
}

const PARCEL_WATCH_IGNORE = [
  '**/.git/**',
  '**/.svn/**',
  '**/.hg/**',
  '**/node_modules/**',
  '**/bower_components/**',
  '**/.yarn/**',
  '**/.pnpm-store/**',
  '**/coverage/**',
  '**/.next/**',
  '**/.nuxt/**',
  '**/.output/**',
  '**/.cache/**',
  '**/.turbo/**',
  '**/.DS_Store',
  '**/Thumbs.db',
];

export class RecentProjectsProvider implements vscode.WebviewViewProvider {
  public static inject = [ExtensionContextProvider, RecentProjectsService, GitVirtualContentProvider];

  public currentActivePath = '';

  private view?: vscode.WebviewView;
  private resolveGeneration = 0;
  private webviewBooted = false;
  private bootRetryCount = 0;
  private bootRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private resolveTimers: ReturnType<typeof setTimeout>[] = [];
  private webviewDisposables: vscode.Disposable[] = [];
  private focusRootPath = '';
  private readonly focusLockStateKey = RECENT_PROJECTS_STORAGE_KEYS.focusLock;

  private readonly activePanels = new Map<string, vscode.WebviewPanel>();
  private readonly markdownImageAssets = new Map<string, Record<string, string>>();

  /**
   * @description WebviewPanel 工作函数
   */
  private readonly webviewWorkflow = new WebviewWorkflow();

  /**
   * @description Markdown 内容处理工作函数
   */
  private readonly markdownWorkflow = new MarkdownWorkflow();

  /**
   * @description React Webview HTML 工作函数
   */
  private readonly reactWebviewHtmlWorkflow = new ReactWebviewHtmlWorkflow();

  private readonly loadedDirChildren = new Map<string, RecentProjectFileItem[]>();
  private readonly directoryCache = new Map<
    string,
    {
      children: RecentProjectFileItem[];
      timestamp: number;
    }
  >();
  private readonly directoryCacheTtl = 15_000;
  private readonly gitMetadataCache = new Map<
    string,
    GitMetadataContext & {
      timestamp: number;
    }
  >();
  private readonly gitMetadataInFlight = new Map<string, Promise<GitMetadataContext>>();
  private readonly gitMetadataCacheTtl = 2000;
  private searchRunId = 0;
  private copiedFileUri: vscode.Uri | undefined;

  private statusSyncTimer: NodeJS.Timeout | undefined;
  private pathStatusSyncTimer: NodeJS.Timeout | undefined;
  private dirtyStatusSyncTimer: NodeJS.Timeout | undefined;
  private searchContentChangedTimer: NodeJS.Timeout | undefined;
  private watchedTreeRefreshTimer: NodeJS.Timeout | undefined;

  private readonly pendingMetadataPaths = new Set<string>();
  private readonly pendingDirtyMetadataPaths = new Set<string>();
  private readonly pendingSearchContentChangedPaths = new Set<string>();
  private readonly treeWatchers = new Map<string, ParcelWatchSubscription>();
  private readonly watchedExpandedDirs = new Map<string, vscode.Uri>();
  private desiredWatchRootKeys = new Set<string>();
  private treeWatchSession = 0;
  private readonly pendingWatchedTreeRefreshDirs = new Set<string>();

  private revealVisibleProjectPaths: string[] | undefined;
  private revealVisibleInWebview = true;
  private watchedTreeFocusMode = false;
  private watchedTreeFocusRootPath = '';

  constructor(
    private readonly extensionContextProvider: ExtensionContextProvider,
    private readonly recentProjectsService: RecentProjectsService,
    private readonly gitVirtualContentProvider: GitVirtualContentProvider,
  ) {}

  public async resolveWebviewView(webviewView: vscode.WebviewView, _context: vscode.WebviewViewResolveContext, token: vscode.CancellationToken): Promise<void> {
    const generation = ++this.resolveGeneration;
    this.clearWebviewSession();
    this.view = webviewView;
    this.webviewBooted = false;
    this.bootRetryCount = 0;
    void vscode.commands.executeCommand('setContext', RECENT_PROJECTS_CONTEXT_KEYS.focusMode, false);

    const context = this.extensionContextProvider.getContext();

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [context.extensionUri],
    };

    const isStale = () => generation !== this.resolveGeneration || token.isCancellationRequested || this.view !== webviewView;

    this.webviewDisposables.push(
      webviewView.webview.onDidReceiveMessage(() => {
        this.webviewBooted = true;
      }),
      webviewView.onDidChangeVisibility(() => {
        if (!webviewView.visible || isStale() || this.webviewBooted) return;

        void this.mountRecentProjectsHtml(webviewView, context.extensionUri, isStale);
      }),
      webviewView.onDidDispose(() => {
        if (this.view === webviewView) {
          this.view = undefined;
          this.syncTreeWatchers([]);
          void vscode.commands.executeCommand('setContext', RECENT_PROJECTS_CONTEXT_KEYS.focusMode, false);
        }
      }),
    );

    this.webviewDisposables.push(
      webviewView.webview.onDidReceiveMessage(async (message) => {
        this.webviewBooted = true;
        try {
          await this.handleMessage(message);
        } catch (error) {
          console.error('[RecentProjectsProvider] handleMessage failed:', error);
          const errorMessage = this.toErrorMessage(error);

          if (message?.type === 'searchFileName') {
            this.postMessage({
              type: 'searchFileNameResult',
              requestId: message?.requestId,
              results: [],
              data: [],
              reset: true,
              done: true,
              error: errorMessage,
            });
            return;
          }

          if (message?.type === 'searchFolder' || message?.type === 'searchInFolder') {
            this.postMessage({
              type: 'searchFolderResult',
              requestId: message?.requestId,
              results: [],
              data: [],
              reset: true,
              done: true,
              totalMatches: 0,
              error: errorMessage,
            });
            return;
          }

          this.postMessage({
            type: 'error',
            requestId: message?.requestId,
            error: errorMessage,
          });
        }
      }),
    );

    const mounted = await this.mountRecentProjectsHtml(webviewView, context.extensionUri, isStale);

    if (!mounted || isStale()) {
      return;
    }

    this.scheduleWebviewBootRetry(webviewView, context.extensionUri, isStale);

    this.resolveTimers.push(
      setTimeout(() => {
        if (isStale()) return;

        void this.ensureCurrentWorkspaceInHistory().then(() => {
          if (isStale()) return;

          this.refresh(true);
          this.syncActiveEditor();
          void this.checkPendingFileOpen();
        });
      }, 100),
      setTimeout(() => {
        if (isStale()) return;

        this.refresh(true);
      }, 500),
    );
  }

  private async mountRecentProjectsHtml(webviewView: vscode.WebviewView, extensionUri: vscode.Uri, isStale: () => boolean): Promise<boolean> {
    return this.reactWebviewHtmlWorkflow.setWebviewViewHtml({
      webviewView,
      extensionUri,
      routeName: '/projects',
      isStale,
    });
  }

  private scheduleWebviewBootRetry(webviewView: vscode.WebviewView, extensionUri: vscode.Uri, isStale: () => boolean): void {
    if (this.bootRetryTimer) {
      clearTimeout(this.bootRetryTimer);
    }

    this.bootRetryTimer = setTimeout(() => {
      this.bootRetryTimer = undefined;

      if (this.webviewBooted || isStale() || !webviewView.visible || this.bootRetryCount >= 1) {
        return;
      }

      this.bootRetryCount += 1;
      void this.mountRecentProjectsHtml(webviewView, extensionUri, isStale);
    }, 1600);
  }

  private clearWebviewSession(): void {
    this.webviewDisposables.forEach((disposable) => {
      disposable.dispose();
    });
    this.webviewDisposables = [];

    this.resolveTimers.forEach((timer) => {
      clearTimeout(timer);
    });
    this.resolveTimers = [];

    if (this.bootRetryTimer) {
      clearTimeout(this.bootRetryTimer);
      this.bootRetryTimer = undefined;
    }
  }

  public dispose(): void {
    this.clearWebviewSession();
    this.cancelActiveSearch();

    const timers = [this.statusSyncTimer, this.pathStatusSyncTimer, this.dirtyStatusSyncTimer, this.searchContentChangedTimer, this.watchedTreeRefreshTimer];

    timers.forEach((timer) => {
      if (timer) clearTimeout(timer);
    });

    this.statusSyncTimer = undefined;
    this.pathStatusSyncTimer = undefined;
    this.dirtyStatusSyncTimer = undefined;
    this.searchContentChangedTimer = undefined;
    this.watchedTreeRefreshTimer = undefined;

    for (const panel of this.activePanels.values()) {
      panel.dispose();
    }

    this.activePanels.clear();
    this.markdownImageAssets.clear();
    this.loadedDirChildren.clear();
    this.directoryCache.clear();
    this.gitMetadataCache.clear();
    this.gitMetadataInFlight.clear();
    this.pendingMetadataPaths.clear();
    this.pendingDirtyMetadataPaths.clear();
    this.pendingSearchContentChangedPaths.clear();
    this.pendingWatchedTreeRefreshDirs.clear();
    this.disposeTreeWatchers();

    this.view = undefined;
    this.focusRootPath = '';
    this.currentActivePath = '';
    this.revealVisibleProjectPaths = undefined;
    this.revealVisibleInWebview = true;
    this.watchedTreeFocusMode = false;
    this.watchedTreeFocusRootPath = '';
    this.copiedFileUri = undefined;

    void vscode.commands.executeCommand('setContext', RECENT_PROJECTS_CONTEXT_KEYS.focusMode, false);
  }

  public getRecentProjects(): RecentProjectItem[] {
    return this.recentProjectsService.getRecentProjects();
  }

  public parseRemoteUrlInput(input: string) {
    return this.recentProjectsService.parseRemoteUrlInput(input);
  }

  public async insertProjectToHistory(name: string, fsPath: string, platform?: any, customDomain?: string): Promise<void> {
    await this.recentProjectsService.insertProjectToHistory(name, fsPath, platform, customDomain);

    this.refresh(true);
  }

  public async addLocalProject(): Promise<void> {
    await this.recentProjectsService.addLocalProject();
    this.refresh(true);
  }

  public async addRemoteProject(): Promise<void> {
    await this.recentProjectsService.addRemoteProject();
    this.refresh(true);
  }

  public async showAddProjectQuickPick(): Promise<void> {
    const quickPick = vscode.window.createQuickPick();

    quickPick.placeholder = '直接输入本地绝对路径或远程 URL 按回车，或在下方选择';

    const defaultItems: vscode.QuickPickItem[] = [
      {
        label: '$(folder) 浏览本地项目...',
        description: '打开系统文件夹选择器',
        alwaysShow: true,
      },
      {
        label: '$(repo) 填写远程仓库...',
        description: '手动输入添加 GitHub / GitLab / Gitee 链接',
        alwaysShow: true,
      },
    ];

    quickPick.items = defaultItems;

    quickPick.onDidChangeValue((value) => {
      const inputValue = value.trim();

      if (!inputValue) {
        quickPick.items = defaultItems;
        return;
      }

      const isRemote = /^(https?:\/\/|git@|vscode-vfs:\/\/)/i.test(inputValue) || /^([^/]+\/[^/]+)$/.test(inputValue);

      quickPick.items = [
        {
          label: isRemote ? '$(repo) 识别为〖远程仓库〗并添加' : '$(folder) 识别为〖本地项目〗并添加',
          description: inputValue,
          alwaysShow: true,
        },
        ...defaultItems,
      ];
    });

    quickPick.onDidAccept(async () => {
      const inputValue = quickPick.value.trim();
      const selected = quickPick.selectedItems[0];

      quickPick.hide();
      quickPick.dispose();

      if (inputValue && selected?.description === inputValue) {
        await this.addInputProject(inputValue);
        return;
      }

      if (selected?.label.includes('浏览本地项目')) {
        await this.addLocalProject();
        return;
      }

      if (selected?.label.includes('填写远程仓库')) {
        await this.addRemoteProject();
      }
    });

    quickPick.show();
  }

  public showOtherProjectsQuickPick(): void {
    const currentWorkspaceUri = vscode.workspace.workspaceFolders?.[0]?.uri.toString() || '';
    const normalizedCurrentWorkspace = this.normalizeProjectPath(currentWorkspaceUri);
    const projects = this.getRecentProjects().filter((project) => {
      if (!normalizedCurrentWorkspace) return true;

      return this.normalizeProjectPath(project.fsPath) !== normalizedCurrentWorkspace;
    });

    if (projects.length === 0) {
      void vscode.window.showInformationMessage('没有可打开的其他最近项目');
      return;
    }

    type ProjectOpenButton = vscode.QuickInputButton & {
      action: 'openInCurrentWindow' | 'openInNewWindow';
    };

    const openInCurrentWindowButton: ProjectOpenButton = {
      iconPath: new vscode.ThemeIcon('open-in-product'),
      tooltip: '在当前窗口打开',
      action: 'openInCurrentWindow',
    };
    const openInNewWindowButton: ProjectOpenButton = {
      iconPath: new vscode.ThemeIcon('open-in-window'),
      tooltip: '在新窗口打开',
      action: 'openInNewWindow',
    };
    const quickPick = vscode.window.createQuickPick<RecentProjectQuickPickItem>();

    quickPick.title = '其他最近项目';
    quickPick.placeholder = '回车在当前窗口打开，或使用项目右侧按钮';
    quickPick.matchOnDescription = true;
    quickPick.matchOnDetail = true;
    quickPick.items = projects.map((project, index) => {
      const projectUri = this.toUri(project.fsPath);
      const displayPath = projectUri?.scheme === 'file' ? projectUri.fsPath : project.fsPath;
      const isRemote = this.recentProjectsService.isRemoteProject(project);
      const descriptionParts = [index === 0 ? '上一次打开' : '', project.branch ? `$(git-branch) ${project.branch}` : ''].filter(Boolean);

      return {
        label: `$(${isRemote ? 'repo' : 'folder'}) ${project.customName || project.name}`,
        description: descriptionParts.join('  ') || undefined,
        detail: displayPath,
        project,
        buttons: [openInCurrentWindowButton, openInNewWindowButton],
      };
    });
    quickPick.activeItems = quickPick.items.slice(0, 1);

    let isOpening = false;

    const openQuickPickProject = async (item: RecentProjectQuickPickItem, forceNewWindow: boolean): Promise<void> => {
      if (isOpening) return;

      isOpening = true;
      quickPick.hide();

      if (!forceNewWindow) {
        const projectName = item.project.customName || item.project.name || '该项目';
        const confirm = await vscode.window.showWarningMessage(`确定要在当前窗口打开 [ ${projectName} ] 吗？\n这将会关闭您当前正在工作的工作区！`, { modal: true }, '确认覆盖打开');

        if (confirm !== '确认覆盖打开') {
          return;
        }
      }

      await this.openProject(item.project.fsPath, forceNewWindow);
    };

    quickPick.onDidTriggerItemButton((event) => {
      const action = (event.button as ProjectOpenButton).action;

      void openQuickPickProject(event.item, action === 'openInNewWindow');
    });

    quickPick.onDidAccept(() => {
      const selectedItem = quickPick.selectedItems[0];

      if (selectedItem) {
        void openQuickPickProject(selectedItem, false);
      }
    });

    quickPick.onDidHide(() => {
      quickPick.dispose();
    });

    quickPick.show();
  }

  public beginCreateFileInFocusMode(): void {
    this.postMessage({
      type: 'beginCreateFileInFocusMode',
    });
  }

  public beginCreateFolderInFocusMode(): void {
    this.postMessage({
      type: 'beginCreateFolderInFocusMode',
    });
  }

  public refresh(refreshExpandedTree = true): void {
    const projects = this.getRecentProjects();
    const currentWorkspace = this.getCurrentWorkspaceProject(projects);
    const focusLock = this.getFocusLockPayload(currentWorkspace?.fsPath || '', currentWorkspace?.customName || currentWorkspace?.name || '当前项目');

    const payload = {
      data: projects,
      projects,
      currentWorkspace,
      currentUriStr: currentWorkspace?.fsPath || '',
      lastOpenedPath: this.currentActivePath || '',
      activeFilePath: this.currentActivePath || '',
      activePath: this.currentActivePath || '',
      refreshExpandedTree,
      focusRootPath: this.focusRootPath,
      focusLock,
    };

    this.postMessage({
      type: 'updateProjects',
      ...payload,
    });

    this.postMessage({
      type: 'recentProjects',
      ...payload,
    });

    if (refreshExpandedTree) {
      this.postMessage({
        type: 'refreshExpandedDirs',
        forceRefresh: true,
        activePath: this.currentActivePath || '',
        lastOpenedPath: this.currentActivePath || '',
        activeFilePath: this.currentActivePath || '',
      });
    }
  }

  public requestVisibleMetadataSync(): void {
    if (this.statusSyncTimer) {
      clearTimeout(this.statusSyncTimer);
    }

    this.statusSyncTimer = setTimeout(() => {
      this.statusSyncTimer = undefined;
      void this.syncVisibleMetadata();
    }, 220);
  }

  public async syncAllBranches(): Promise<void> {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Window,
        title: 'Quick Ops: 正在同步所有项目的最新分支...',
        cancellable: false,
      },
      async () => {
        await this.recentProjectsService.syncAllBranches();
      },
    );

    this.refresh(false);
    vscode.window.showInformationMessage('🎉 所有项目分支状态已同步更新完毕！');
  }

  public async clearAll(): Promise<void> {
    await this.recentProjectsService.clearAll();
    this.refresh(true);
  }

  public setActivePath(fsPath: string): void {
    this.currentActivePath = fsPath;
    this.updateRevealContext(fsPath);

    this.postMessage({
      type: 'activeEditorChanged',
      fsPath,
    });

    this.postMessage({
      type: 'activePathChanged',
      activePath: fsPath,
      lastOpenedPath: fsPath,
      activeFilePath: fsPath,
    });
  }

  public syncActiveEditor(): void {
    const editor = vscode.window.activeTextEditor;

    if (!editor || editor.document.uri.scheme !== 'file') {
      this.currentActivePath = '';
      this.updateRevealContext('');
      return;
    }

    this.setActivePath(editor.document.uri.toString());
  }

  public revealCurrentActive(preferredPath = ''): void {
    const editor = vscode.window.activeTextEditor;
    const explicitPath = String(preferredPath || '').trim();

    if (explicitPath) {
      this.currentActivePath = explicitPath;
    } else if (editor && editor.document.uri.scheme === 'file') {
      this.currentActivePath = editor.document.uri.toString();
    }

    if (!this.currentActivePath) {
      vscode.window.showInformationMessage('当前没有可定位的本地文件');
      return;
    }

    let realPath = this.currentActivePath;

    if (realPath.startsWith('quickops-ro:')) {
      const match = realPath.match(/target=([^&]+)/);

      if (match) {
        realPath = decodeURIComponent(match[1]);
      }
    }

    const projects = this.getRecentProjects();
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    const currentWorkspaceStr = workspaceFolder?.uri.toString();

    let rootProject = projects.find((project) => {
      return this.isInsidePath(realPath, project.fsPath);
    });

    if (!rootProject && currentWorkspaceStr && this.isInsidePath(realPath, currentWorkspaceStr)) {
      rootProject = {
        id: 'current-workspace',
        name: workspaceFolder?.name || '当前工作区',
        fsPath: currentWorkspaceStr,
        platform: 'local',
        createdAt: Date.now(),
        lastOpenedAt: Date.now(),
      } as RecentProjectItem;
    }

    if (!rootProject) {
      vscode.window.showInformationMessage('当前文件不在项目资源管理器列表中，无法定位。');
      return;
    }

    const parentPaths = this.buildParentPaths(realPath, rootProject.fsPath);
    const projectName = rootProject.customName || rootProject.name;

    this.currentActivePath = realPath;
    this.updateRevealContext(realPath);

    this.postMessage({
      type: 'revealPath',
      targetPath: realPath,
      parentPaths,
      projectName,
    });
  }

  public updateRevealContext(activePath: string): void {
    let realPath = activePath;

    if (realPath.startsWith('quickops-ro:')) {
      const match = realPath.match(/target=([^&]+)/);

      if (match) {
        realPath = decodeURIComponent(match[1]);
      }
    }

    let canReveal = false;

    const projects = this.getRecentProjects();
    const currentWorkspaceStr = vscode.workspace.workspaceFolders?.[0]?.uri.toString();

    if (realPath) {
      if (Array.isArray(this.revealVisibleProjectPaths)) {
        canReveal = this.revealVisibleProjectPaths.some((projectPath) => {
          return this.isInsidePath(realPath, projectPath);
        });
      } else if (currentWorkspaceStr && this.isInsidePath(realPath, currentWorkspaceStr)) {
        canReveal = true;
      } else {
        canReveal = projects.some((project) => {
          return this.isInsidePath(realPath, project.fsPath);
        });
      }
    }

    void vscode.commands.executeCommand('setContext', RECENT_PROJECTS_CONTEXT_KEYS.canRevealInRecent, canReveal && this.revealVisibleInWebview);
  }

  public selectForCompare(uri: string, projectName?: string): void {
    const targetUri = projectName ? this.getReadOnlyUri(uri, projectName) : this.toUri(uri);

    if (!targetUri) return;

    const displayName = projectName ? `${projectName} - ${path.basename(targetUri.path)} (只读)` : path.basename(targetUri.path);

    this.recentProjectsService.selectForCompare(targetUri.toString(), displayName);
  }

  public async compareWithSelected(uri: string, projectName?: string): Promise<void> {
    const targetUri = projectName ? this.getReadOnlyUri(uri, projectName) : this.toUri(uri);

    if (!targetUri) return;

    const displayName = projectName ? `${projectName} - ${path.basename(targetUri.path)} (只读)` : path.basename(targetUri.path);

    await this.recentProjectsService.compareWithSelected(targetUri.toString(), displayName);
  }

  private async handleMessage(message: RecentProjectsWebviewMessage & Record<string, any>): Promise<void> {
    if (message.type === 'moveFileEntities' || message.type === 'moveSelectedFileEntities') {
      const targetFolderPath = message.targetFolderFsPath || message.targetFolderPath || message.targetPath;

      if (targetFolderPath) {
        await this.moveFileEntities(message.items || message.entities, targetFolderPath);
      }

      return;
    }

    const targetPath = this.getMessagePath(message);
    const projectName = message.projectName || message.name || '未知项目';

    switch (message.type) {
      case 'ready':
      case 'webviewLoaded':
      case 'refresh':
        this.refresh(message.refreshExpandedTree ?? true);

        if (this.currentActivePath) {
          this.setActivePath(this.currentActivePath);
        }

        this.requestVisibleMetadataSync();
        this.postMessage({
          type: 'copyFileEntityResult',
          fsPath: this.copiedFileUri?.toString() || '',
        });
        break;

      case 'togglePrimarySidebar':
        /**
         * 切换 VS Code 主侧栏的显示状态。
         *
         * Webview 无法直接控制工作台布局，因此由扩展宿主执行
         * VS Code 内置的“切换主侧栏可见性”命令。
         */
        await vscode.commands.executeCommand('workbench.action.toggleSidebarVisibility');
        break;

      case 'addLocal':
      case 'addLocalProject':
        await this.addLocalProject();
        break;

      case 'addRemote':
      case 'addRemoteProject':
        await this.addRemoteProject();
        break;

      case 'clearAll':
        await this.clearAll();
        break;

      case 'syncBranches':
        await this.syncAllBranches();
        break;

      case 'revealCurrentActive':
        this.revealCurrentActive(targetPath);
        break;

      case 'setFocusModeContext':
        await vscode.commands.executeCommand('setContext', RECENT_PROJECTS_CONTEXT_KEYS.focusMode, Boolean(message.enabled));
        break;

      case 'setFocusLock': {
        const currentWorkspaceUri = vscode.workspace.workspaceFolders?.[0]?.uri.toString() || '';
        const fsPath = String(targetPath || currentWorkspaceUri).trim();
        const name = String(message.name || vscode.workspace.workspaceFolders?.[0]?.name || '当前项目').trim();

        if (!fsPath) break;

        await this.extensionContextProvider.getContext().workspaceState.update(this.focusLockStateKey, {
          enabled: true,
          fsPath,
          name,
        } satisfies FocusLockState);

        this.refresh(false);
        break;
      }

      case 'clearFocusLock':
        await this.extensionContextProvider.getContext().workspaceState.update(this.focusLockStateKey, undefined);
        this.refresh(false);
        break;

      case 'confirmExitFocusLock': {
        const action = await vscode.window.showWarningMessage('是否退出锁定模式下的专注模式？\n确认后会关闭锁定模式，并退出专注模式。', { modal: true }, '确认退出');

        if (action !== '确认退出') break;

        await this.extensionContextProvider.getContext().workspaceState.update(this.focusLockStateKey, undefined);

        this.postMessage({
          type: 'focusLockExitConfirmed',
        });

        this.refresh(false);
        break;
      }

      case 'updateRevealVisibility':
      case 'updateVisibleProjectPaths':
        this.revealVisibleInWebview = message.visible !== false;
        this.revealVisibleProjectPaths = Array.isArray(message.visibleProjectPaths)
          ? message.visibleProjectPaths.filter((item: unknown): item is string => typeof item === 'string')
          : undefined;

        this.updateRevealContext(this.currentActivePath);
        break;

      case 'updateWatchedTreePaths':
        this.watchedTreeFocusMode = Boolean(message.focusMode);
        this.watchedTreeFocusRootPath = String(message.focusRootPath || '');
        this.syncTreeWatchers(Array.isArray(message.paths) ? message.paths : []);
        break;

      case 'addToHistory':
        await this.addToExplorerHistory(message);
        break;

      case 'addToGitList':
        if (targetPath) await this.addToGitList(targetPath);
        break;

      case 'openProject':
        if (targetPath) await this.openProject(targetPath, false);
        break;

      case 'openProjectCurrent': {
        if (!targetPath) break;

        const project = this.findProjectByPath(targetPath);
        const name = project?.customName || project?.name || '该项目';
        const confirm = await vscode.window.showWarningMessage(`确定要在当前窗口打开 [ ${name} ] 吗？\n这将会关闭您当前正在工作的工作区！`, { modal: true }, '确认覆盖打开');

        if (confirm === '确认覆盖打开') {
          await this.openProject(targetPath, false);
        }

        break;
      }

      case 'openInVsCode':
        if (targetPath) await this.openInVsCode(targetPath);
        break;

      case 'openInIntegratedTerminal':
        if (targetPath) {
          this.openInIntegratedTerminal(targetPath);
        }
        break;

      case 'openInNewWindow':
        if (targetPath) await this.openProject(targetPath, true);
        break;

      case 'removeProject':
      case 'delete':
        if (targetPath) await this.removeProject(targetPath);
        break;

      case 'editProjectName':
      case 'edit':
        if (targetPath) await this.editProjectName(targetPath);
        break;

      case 'changeAddress':
        if (targetPath) await this.changeProjectAddress(targetPath);
        break;

      case 'readDir':
      case 'readFocusDir':
        if (targetPath) {
          await this.handleReadDir(targetPath, this.getRequestId(message), message.type === 'readFocusDir' || Boolean(message.focusOnly), Boolean(message.forceRefresh));
        }
        break;

      case 'openFile':
        if (targetPath) {
          await this.openFileReadOnly(targetPath, projectName, vscode.ViewColumn.Active, true);
        }
        break;

      case 'openFileToSide':
        if (targetPath) {
          await this.openFileReadOnly(targetPath, projectName, vscode.ViewColumn.Beside, true);
        }
        break;

      case 'openFileInNewTab':
        if (targetPath) {
          await this.openFileReadOnly(targetPath, projectName, vscode.ViewColumn.Active, false);
        }
        break;

      case 'openFileNormal':
        if (targetPath) await this.openFile(targetPath, false, true);
        break;

      case 'openFileNormalToSide':
        if (targetPath) await this.openFile(targetPath, true, true);
        break;

      case 'openFileNormalInNewTab':
        if (targetPath) await this.openFile(targetPath, false, false);
        break;

      case 'openWith':
        if (targetPath) await this.handleOpenWith(targetPath, projectName);
        break;

      case 'previewWithVditor':
        if (targetPath) {
          await this.openVditorPanel(targetPath, projectName, message.isActiveProject ? 'edit' : 'read');
        }
        break;

      case 'previewWithExcel':
      case 'previewWithExcelToSide':
        if (targetPath) {
          await this.openExcelPanel(targetPath, projectName, message.type === 'previewWithExcelToSide' ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active);
        }
        break;

      case 'previewWithPdf':
      case 'previewWithPdfToSide':
        if (targetPath) {
          await this.openPdfPanel(targetPath, projectName, message.type === 'previewWithPdfToSide' ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active);
        }
        break;

      case 'previewWithDoc':
      case 'previewWithDocToSide':
        if (targetPath) {
          await this.openDocPanel(targetPath, projectName, message.type === 'previewWithDocToSide' ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active);
        }
        break;

      case 'openImageNative':
      case 'openImageNativeToSide':
        if (targetPath) {
          const uri = this.toUri(targetPath);

          if (uri) {
            await vscode.commands.executeCommand('vscode.open', uri, message.type === 'openImageNativeToSide' ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active);
          }
        }
        break;

      case 'openFileAtLine':
        if (targetPath) {
          await this.openFileAtLine(targetPath, Number(message.line || 1), projectName, Boolean(message.isActiveProject));
        }
        break;

      case 'confirmCreateEntityOnBlur': {
        const entityType = message.entityType === 'folder' ? '文件夹' : '文件';
        const name = String(message.name || '').trim();
        const picked = await vscode.window.showWarningMessage(`是否新建${entityType}「${name}」？`, { modal: true }, '确认', '继续输入');

        this.postMessage({
          type: 'pendingCreateBlurConfirmResult',
          action: picked === '确认' ? 'confirm' : picked === '继续输入' ? 'continue' : 'cancel',
        });
        break;
      }

      case 'confirmRenameEntityOnBlur': {
        const entityType = message.isFolder ? '文件夹' : '文件';
        const oldName = String(message.oldName || '').trim();
        const newName = String(message.newName || '').trim();
        const picked = await vscode.window.showWarningMessage(`是否将${entityType}「${oldName}」重命名为「${newName}」？`, { modal: true }, '确认', '继续输入');

        this.postMessage({
          type: 'pendingRenameBlurConfirmResult',
          action: picked === '确认' ? 'confirm' : picked === '继续输入' ? 'continue' : 'cancel',
        });
        break;
      }

      case 'createFile':
        if (targetPath && message.name) {
          await this.createFile(targetPath, message.name);
        }
        break;

      case 'createFolder':
        if (targetPath && message.name) {
          await this.createFolder(targetPath, message.name);
        }
        break;

      case 'importExternalFiles': {
        const targetFolderPath = message.targetFolderFsPath || message.targetFolderPath || targetPath;

        if (targetFolderPath) {
          await this.importExternalFiles(targetFolderPath, message.files, message.skippedNames, message.failedNames);
        }
        break;
      }

      case 'deletePath':
      case 'deleteFileEntity':
        if (targetPath) await this.deletePath(targetPath);
        break;

      case 'deleteSelectedFileEntities':
        await this.deleteSelectedPaths(message.items);
        break;

      case 'renamePath':
      case 'renameFileEntity': {
        const oldPath = message.oldPath || message.fsPath || message.path || targetPath;
        const nextPath = message.newPath || message.newName || message.name;

        if (oldPath && nextPath) {
          await this.renamePath(oldPath, nextPath);
        }

        break;
      }

      case 'moveFileEntity': {
        const sourcePath = message.sourceFsPath || message.sourcePath || message.fsPath || message.path;
        const targetFolderPath = message.targetFolderFsPath || message.targetFolderPath || message.targetPath;

        if (sourcePath && targetFolderPath) {
          await this.moveFileEntity(sourcePath, targetFolderPath, Boolean(message.isFolder));
        }
        break;
      }

      case 'discardFileChanges':
        if (targetPath) {
          await this.discardFileChanges(targetPath, message.status);
        }
        break;

      case 'compareWithOldCode':
        if (targetPath) {
          await this.compareWithOldCode(targetPath, projectName, message.status);
        }
        break;

      case 'copyFileName':
        if (message.name) {
          await vscode.env.clipboard.writeText(message.name);
        }
        break;

      case 'copyToClipboard':
        if (message.text) {
          await vscode.env.clipboard.writeText(String(message.text));
        }
        break;

      case 'copyEntityPath':
        if (targetPath) {
          await this.copyEntityPath(targetPath, message.pathType === 'relative' ? 'relative' : 'absolute');
        }
        break;

      case 'copyFile':
        if (targetPath) await this.copyFileEntity(targetPath);
        break;

      case 'pasteFile': {
        const targetFolderPath = message.targetFolderFsPath || message.targetFolderPath || targetPath;

        if (targetFolderPath) await this.pasteFileEntity(targetFolderPath);
        break;
      }

      case 'openInExplorer':
      case 'revealInExplorer':
        if (targetPath) await this.openInExplorer(targetPath);
        break;

      case 'openExternalLink':
        if (targetPath) await this.openExternalLink(targetPath);
        break;

      case 'selectForCompare':
        if (targetPath) this.selectForCompare(targetPath, message.projectName);
        break;

      case 'compareWithSelected':
        if (targetPath) {
          await this.compareWithSelected(targetPath, message.projectName);
        }
        break;

      case 'searchFileName':
        if (targetPath) {
          await this.handleSearchFileName(targetPath, message.query || '', Boolean(message.focusOnly), this.getRequestId(message));
        }
        break;

      case 'cancelSearch':
        this.cancelActiveSearch();
        break;

      case 'searchFolder':
      case 'searchInFolder':
        if (targetPath) {
          await this.handleSearchInFolder(targetPath, message.query || '', Boolean(message.focusOnly), this.getRequestId(message));
        }
        break;

      case 'focusRoot':
        if (targetPath) {
          this.focusRootPath = targetPath;
          this.refresh(true);
        }
        break;

      case 'exitFocusRoot':
        this.focusRootPath = '';
        this.refresh(true);
        break;

      case 'updateSingleBranch':
        if (targetPath) {
          await this.updateSingleBranch(targetPath);
        }
        break;

      case 'switchBranch':
        if (targetPath) {
          await this.switchRemoteBranch(targetPath);
        }
        break;

      default:
        console.warn('[RecentProjectsProvider] unknown message:', message);
        break;
    }
  }

  private async ensureCurrentWorkspaceInHistory(): Promise<void> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];

    if (!workspaceFolder) return;

    const fsPath = workspaceFolder.uri.toString();
    const name = path.basename(workspaceFolder.uri.fsPath) || '当前工作区';

    const existed = this.getRecentProjects().some((project) => {
      return this.normalizeProjectPath(project.fsPath) === this.normalizeProjectPath(fsPath);
    });

    if (existed) return;

    await this.recentProjectsService.insertProjectToHistory(name, fsPath, 'local');
  }

  private async addInputProject(inputValue: string): Promise<void> {
    const parsed = this.resolveProjectAddress(inputValue.trim());

    if (!parsed) {
      vscode.window.showErrorMessage('项目地址格式不正确');
      return;
    }

    const existed = this.getRecentProjects().some((project) => {
      return this.normalizeProjectPath(project.fsPath) === this.normalizeProjectPath(parsed.fsPath);
    });

    if (existed) {
      vscode.window.showWarningMessage('⚠️ 该项目已存在于列表中！');
      return;
    }

    let name = parsed.name;

    if (!name) {
      name = await vscode.window.showInputBox({
        title: '确认项目名称',
        value: parsed.defaultName,
        ignoreFocusOut: true,
        validateInput: (value) => {
          return value.trim() ? null : '项目名称不能为空';
        },
      });

      if (!name) return;
    }

    await this.insertProjectToHistory(name, parsed.fsPath, parsed.platform, parsed.customDomain);
  }

  /**
   * 对齐 master：
   * 右键“添加到资源管理器记录”不走 resolveProjectAddress，
   * 不二次转换 file://，直接使用 webview 传来的 fsPath。
   */
  private async addToExplorerHistory(data: RecentProjectsWebviewMessage & Record<string, any>): Promise<void> {
    const fsPath = String(data.fsPath || data.path || data.uri || '');

    if (!fsPath) {
      vscode.window.showWarningMessage('未获取到项目地址，无法添加到资源管理器记录');
      return;
    }

    const currentWorkspace = vscode.workspace.workspaceFolders?.find((folder) => {
      return folder.uri.toString() === fsPath;
    });

    const name = currentWorkspace ? currentWorkspace.name : data.projectName || data.name || path.basename(fsPath);

    let platform: any;
    let customDomain: string | undefined;

    if (fsPath.startsWith('vscode-vfs://') || fsPath.startsWith('http')) {
      const parsed = this.parseRemoteUrlInput(fsPath);

      if (parsed) {
        platform = parsed.platform;
        customDomain = parsed.customDomain;
      }
    }

    await this.insertProjectToHistory(name, fsPath, platform, customDomain);

    vscode.window.showInformationMessage('✅ 已将当前项目添加到资源管理器记录');
  }

  private async addToGitList(fsPath: string): Promise<void> {
    const context = this.extensionContextProvider.getContext();

    const gitProjects = context.globalState.get<RecentProjectItem[]>(RECENT_PROJECTS_STORAGE_KEYS.gitProjectsHistory, []);

    const existed = gitProjects.find((project) => {
      return project.fsPath === fsPath;
    });

    if (existed) {
      vscode.window.showWarningMessage('⚠️ 该项目已在 Git 记录列表中');
      return;
    }

    const proj = this.getRecentProjects().find((project) => {
      return project.fsPath === fsPath;
    });

    const fallbackProject = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      fsPath,
      name: path.basename(fsPath),
      platform: fsPath.startsWith('vscode-vfs://') ? 'remote' : 'local',
      createdAt: Date.now(),
      lastOpenedAt: Date.now(),
    } as RecentProjectItem;

    gitProjects.unshift(proj || fallbackProject);

    await context.globalState.update(RECENT_PROJECTS_STORAGE_KEYS.gitProjectsHistory, gitProjects);

    vscode.window.showInformationMessage('✅ 已添加到 Git 记录列表');

    void vscode.commands.executeCommand('quickOps.refreshGitProjects').then(undefined, () => undefined);
  }

  private async openProject(fsPath: string, forceNewWindow = false): Promise<void> {
    const project = this.findProjectByPath(fsPath);
    const finalPath = project?.branch && this.recentProjectsService.isRemoteProject(project) ? this.recentProjectsService.withRemoteBranch(fsPath, project.branch) : fsPath;
    const uri = this.toUri(finalPath);

    if (!uri) return;

    await this.recentProjectsService.touchProject(fsPath);

    try {
      await vscode.commands.executeCommand('vscode.openFolder', uri, forceNewWindow);
    } catch (error) {
      vscode.window.showErrorMessage(`无法打开该项目：${this.toErrorMessage(error)}`);
    }
  }

  /**
   * @description 在文件所在目录打开 VS Code 集成终端
   */
  private openInIntegratedTerminal(fsPath: string): void {
    const targetUri = this.toUri(fsPath);

    if (!targetUri || targetUri.scheme !== 'file') {
      vscode.window.showWarningMessage('仅支持在当前运行项目的本地文件中打开集成终端。');
      return;
    }

    const cwd = vscode.Uri.file(path.dirname(targetUri.fsPath));

    const terminal = vscode.window.createTerminal({
      name: `QuickOps: ${path.basename(cwd.fsPath) || 'Terminal'}`,
      cwd,
    });

    terminal.show();
  }

  private async openInVsCode(fsPath: string): Promise<void> {
    const targetUri = this.toUri(fsPath);

    if (!targetUri) return;

    if (targetUri.scheme !== 'file') {
      await vscode.commands.executeCommand('vscode.open', targetUri);
      return;
    }

    let currentLine = 0;
    let currentChar = 0;

    for (const editor of vscode.window.visibleTextEditors) {
      const sameFile =
        editor.document.uri.toString() === targetUri.toString() ||
        editor.document.uri.fsPath === targetUri.fsPath ||
        (editor.document.uri.scheme === 'quickops-ro' && editor.document.uri.query.includes(encodeURIComponent(fsPath)));

      if (sameFile) {
        currentLine = editor.selection.active.line;
        currentChar = editor.selection.active.character;
        break;
      }
    }

    const choice = await vscode.window.showInformationMessage(
      '要在 VS Code 原生资源管理器中完全打开该文件吗？',
      { modal: true },
      '在当前窗口打开 (替换工作区)',
      '在新窗口打开',
      '仅作为散文件打开',
    );

    if (!choice) return;

    if (choice === '仅作为散文件打开') {
      const doc = await vscode.workspace.openTextDocument(targetUri);
      const editor = await vscode.window.showTextDocument(doc, { preview: false });
      const pos = new vscode.Position(currentLine, currentChar);

      editor.selection = new vscode.Selection(pos, pos);
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);

      return;
    }

    const projects = this.getRecentProjects();
    const rootProject = projects.find((project) => {
      return this.isInsidePath(fsPath, project.fsPath);
    });

    const workspaceUri = rootProject ? this.toUri(rootProject.fsPath) : vscode.Uri.file(path.dirname(targetUri.fsPath));

    if (!workspaceUri) return;

    const context = this.extensionContextProvider.getContext();

    await context.globalState.update(RECENT_PROJECTS_STORAGE_KEYS.pendingOpenFile, {
      path: fsPath,
      line: currentLine,
      char: currentChar,
      targetWorkspace: workspaceUri.toString(),
    });

    const forceNewWindow = choice === '在新窗口打开';

    await vscode.commands.executeCommand('vscode.openFolder', workspaceUri, forceNewWindow);
  }

  private async checkPendingFileOpen(): Promise<void> {
    const context = this.extensionContextProvider.getContext();

    const pending = context.globalState.get<{
      path: string;
      line: number;
      char: number;
      targetWorkspace?: string;
    }>(RECENT_PROJECTS_STORAGE_KEYS.pendingOpenFile);

    if (!pending) return;

    const currentWorkspaceStr = vscode.workspace.workspaceFolders?.[0]?.uri.toString();

    if (pending.targetWorkspace && currentWorkspaceStr !== pending.targetWorkspace) {
      return;
    }

    await context.globalState.update(RECENT_PROJECTS_STORAGE_KEYS.pendingOpenFile, undefined);

    const targetUri = this.toUri(pending.path);

    if (!targetUri) return;

    let attempts = 0;
    const maxAttempts = 40;

    const tryOpen = async (): Promise<boolean> => {
      try {
        await vscode.workspace.fs.stat(targetUri);

        const doc = await vscode.workspace.openTextDocument(targetUri);
        const editor = await vscode.window.showTextDocument(doc, { preview: false });
        const pos = new vscode.Position(pending.line, pending.char);

        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);

        return true;
      } catch {
        return false;
      }
    };

    const poll = async (): Promise<void> => {
      const success = await tryOpen();

      if (success) return;

      attempts++;

      if (attempts < maxAttempts) {
        setTimeout(() => void poll(), 50);
      }
    };

    void poll();
  }

  private async removeProject(fsPath: string): Promise<void> {
    await this.recentProjectsService.removeProject(fsPath);
    this.refresh(true);
  }

  private async editProjectName(fsPath: string): Promise<void> {
    const project = this.findProjectByPath(fsPath);

    if (!project) {
      vscode.window.showWarningMessage('未找到该项目记录');
      return;
    }

    const name = await vscode.window.showInputBox({
      title: '修改项目名称',
      prompt: '请输入新的项目名称',
      value: project.name,
      ignoreFocusOut: true,
      validateInput: (value) => {
        return value.trim() ? null : '项目名称不能为空';
      },
    });

    if (!name) return;

    await this.recentProjectsService.updateProject(fsPath, {
      name: name.trim(),
    });

    this.refresh(true);
  }

  private async changeProjectAddress(fsPath: string): Promise<void> {
    const project = this.findProjectByPath(fsPath);

    if (!project) {
      vscode.window.showWarningMessage('未找到该项目记录');
      return;
    }

    const newAddress = await vscode.window.showInputBox({
      title: '修改项目地址',
      prompt: '请输入新的本地路径或远程仓库地址',
      value: project.fsPath,
      ignoreFocusOut: true,
      validateInput: (value) => {
        return value.trim() ? null : '地址不能为空';
      },
    });

    if (!newAddress) return;

    const parsed = this.resolveProjectAddress(newAddress.trim());

    if (!parsed) {
      vscode.window.showErrorMessage('项目地址格式不正确');
      return;
    }

    await this.recentProjectsService.removeProject(project.fsPath);

    await this.insertProjectToHistory(project.name, parsed.fsPath, parsed.platform, parsed.customDomain);

    this.refresh(true);
  }

  private async openFile(fsPath: string, toSide = false, preview = false): Promise<void> {
    const uri = this.toUri(fsPath);

    if (!uri) return;

    try {
      const stat = await vscode.workspace.fs.stat(uri);

      if ((stat.type & vscode.FileType.Directory) !== 0) {
        await this.handleReadDir(uri.toString());
        return;
      }

      const doc = await vscode.workspace.openTextDocument(uri);

      await vscode.window.showTextDocument(doc, {
        preview,
        viewColumn: toSide ? vscode.ViewColumn.Beside : undefined,
      });

      this.setActivePath(uri.toString());
    } catch {
      await vscode.commands.executeCommand('vscode.open', uri);
    }
  }

  private async handleReadDir(fsPath: string, requestId?: WebviewRequestId, focusOnly = false, forceRefresh = false): Promise<void> {
    const uri = this.toUri(fsPath);

    if (!uri) {
      this.postDirectoryResult(fsPath, [], requestId, '无效路径', focusOnly);
      return;
    }

    try {
      const children = await this.readDirectoryChildren(uri, focusOnly, forceRefresh);

      this.postDirectoryResult(fsPath, children, requestId, undefined, focusOnly);

      /**
       * 目录结构先返回给 Webview，让展开动作立即完成。
       * Git 状态和目录诊断随后按批次补齐，避免每次点击都同步等待整仓库 git status。
       */
      if (!focusOnly && uri.scheme === 'file' && children.length > 0) {
        this.requestPathMetadataSync(
          [
            fsPath,
            ...children.map((child) => {
              return child.path;
            }),
          ],
          40,
        );
      }
    } catch (error) {
      this.postDirectoryResult(fsPath, [], requestId, this.toErrorMessage(error), focusOnly);

      if (uri.scheme !== 'file') {
        vscode.window.showErrorMessage('读取失败：可能是网络超时或触发了远程仓库 API 限制，请稍后再试。');
      }
    }
  }

  private postDirectoryResult(fsPath: string, children: RecentProjectFileItem[], requestId?: WebviewRequestId, error?: string, focusOnly = false): void {
    const message = {
      requestId,
      fsPath,
      path: fsPath,
      children,
      data: children,
      error,
      focusOnly,
    };

    this.postMessage({
      type: 'readDirResult',
      ...message,
    });

    this.postMessage({
      type: 'dirData',
      ...message,
    });

    this.postMessage({
      type: 'updateDirChildren',
      ...message,
    });
  }

  private async readDirectoryChildren(uri: vscode.Uri, focusOnly = false, forceRefresh = false): Promise<RecentProjectFileItem[]> {
    const uriStr = uri.toString();
    const cacheKey = `${focusOnly ? 'focus:' : 'normal:'}${uriStr}`;
    const cached = this.directoryCache.get(cacheKey);
    const now = Date.now();

    if (!forceRefresh && cached && now - cached.timestamp <= this.directoryCacheTtl) {
      return cached.children;
    }

    const entries = await vscode.workspace.fs.readDirectory(uri);
    let gitContext: GitMetadataContext | undefined;

    /**
     * 专注模式需要展示当前项目树，同时带上 Git 状态。
     * 普通目录展开不在这里读取 Git，避免阻塞首屏结果。
     */
    if (focusOnly && uri.scheme === 'file') {
      const metadataRootUri = this.getMetadataRootUri(uri.toString()) || uri;
      gitContext = await this.getGitMetadataContext(metadataRootUri.fsPath, forceRefresh);
    }

    const children = entries
      .filter(([name]) => !this.shouldIgnoreName(name))
      .map(([name, type]) => {
        const childUri = vscode.Uri.joinPath(uri, name);
        const isFolder = (type & vscode.FileType.Directory) !== 0;
        const gitRelativePath = gitContext?.gitRoot && childUri.scheme === 'file' ? path.relative(gitContext.gitRoot, childUri.fsPath).replace(/\\/g, '/') : '';
        const status = gitContext?.gitRoot ? this.getChildGitStatus(gitRelativePath, isFolder, gitContext.statusMap) : undefined;

        return {
          path: childUri.toString(),
          name,
          isFolder,
          status,
          diagnostics: this.getDiagnostics(childUri),
        } as RecentProjectFileItem;
      });

    const result = children.sort((a, b) => {
      if (a.isFolder !== b.isFolder) {
        return a.isFolder ? -1 : 1;
      }

      return a.name.localeCompare(b.name);
    });

    this.loadedDirChildren.set(uriStr, result);
    this.directoryCache.set(cacheKey, {
      children: result,
      timestamp: Date.now(),
    });

    return result;
  }

  private async getGitRoot(nativePath: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
        cwd: nativePath,
      });

      return String(stdout).trim();
    } catch {
      return '';
    }
  }

  private async getGitStatusMap(gitRoot: string): Promise<Map<string, GitFileStatus>> {
    const statusMap = new Map<string, GitFileStatus>();

    try {
      const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'], {
        cwd: gitRoot,
        maxBuffer: 1024 * 1024 * 20,
      });

      String(stdout)
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter(Boolean)
        .forEach((line) => {
          const rawStatus = line.slice(0, 2);
          const rawPath = line.slice(3).trim();

          if (!rawPath) return;

          const filePath = rawPath.includes(' -> ') ? rawPath.split(' -> ').pop() || rawPath : rawPath;

          const normalizedPath = filePath.replace(/\\/g, '/');
          const normalizedStatus = this.normalizeGitStatus(rawStatus);

          if (!normalizedStatus) return;

          statusMap.set(normalizedPath, normalizedStatus);
        });
    } catch (error) {
      console.warn('[RecentProjectsProvider] getGitStatusMap failed:', error);
    }

    return statusMap;
  }

  private async getGitMetadataContext(nativeRootPath: string, forceRefresh = false): Promise<GitMetadataContext> {
    const resolvedPath = path.resolve(nativeRootPath);
    const cacheKey = process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
    const cached = this.gitMetadataCache.get(cacheKey);

    if (!forceRefresh && cached && Date.now() - cached.timestamp <= this.gitMetadataCacheTtl) {
      return {
        gitRoot: cached.gitRoot,
        statusMap: cached.statusMap,
      };
    }

    const runningTask = this.gitMetadataInFlight.get(cacheKey);

    if (runningTask) {
      return runningTask;
    }

    const task = (async () => {
      const gitRoot = await this.getGitRoot(resolvedPath);
      const statusMap = gitRoot ? await this.getGitStatusMap(gitRoot) : new Map<string, GitFileStatus>();
      const context = {
        gitRoot,
        statusMap,
      };

      this.gitMetadataCache.set(cacheKey, {
        ...context,
        timestamp: Date.now(),
      });

      return context;
    })();

    this.gitMetadataInFlight.set(cacheKey, task);

    try {
      return await task;
    } finally {
      if (this.gitMetadataInFlight.get(cacheKey) === task) {
        this.gitMetadataInFlight.delete(cacheKey);
      }
    }
  }

  private getChildGitStatus(gitRelativePath: string, isFolder: boolean, statusMap: Map<string, GitFileStatus>): GitFileStatus | undefined {
    if (!gitRelativePath) return undefined;

    const normalizedPath = gitRelativePath.replace(/\\/g, '/');

    if (!isFolder) {
      return statusMap.get(normalizedPath);
    }

    const prefix = normalizedPath.endsWith('/') ? normalizedPath : `${normalizedPath}/`;

    const childStatuses = [...statusMap.entries()]
      .filter(([filePath]) => {
        return filePath.startsWith(prefix);
      })
      .map(([, status]) => status)
      .filter(Boolean);

    if (childStatuses.length === 0) return undefined;

    return this.pickFolderStatus(childStatuses);
  }

  private normalizeGitStatus(rawStatus: string): GitFileStatus | undefined {
    const value = rawStatus.trim();

    if (!value) return undefined;

    if (value.includes('U')) return 'C';
    if (value.includes('?')) return 'U';
    if (value.includes('A')) return 'A';
    if (value.includes('D')) return 'D';
    if (value.includes('R')) return 'R';
    if (value.includes('C')) return 'C';
    if (value.includes('M')) return 'M';

    return 'M';
  }

  private normalizeGitStatusKey(status?: string): string {
    const value = String(status || '').trim();

    if (!value) return '';

    if (value === 'untracked') return 'U';
    if (value === 'modified') return 'M';
    if (value === 'added') return 'A';
    if (value === 'deleted') return 'D';
    if (value === 'renamed') return 'R';
    if (value === 'conflicted') return 'C';

    return value;
  }

  private pickFolderStatus(statuses: GitFileStatus[]): GitFileStatus | undefined {
    const priority: GitFileStatus[] = ['C', 'R', 'A', 'M', 'U'];
    const status = priority.find((item) => {
      return statuses.includes(item);
    });

    if (status) return status;

    return statuses.includes('D') ? 'M' : undefined;
  }

  private async createFile(parentPath: string, fileName: string): Promise<void> {
    const parentUri = this.toWritableLocalFolderUri(parentPath);

    if (!parentUri) return;

    const name = this.normalizeEntityName(fileName);

    if (!name) return;

    const targetUri = vscode.Uri.joinPath(parentUri, ...this.toPathParts(name));
    const targetParentUri = vscode.Uri.file(path.dirname(targetUri.fsPath));
    const targetName = path.basename(targetUri.fsPath);

    try {
      await this.ensureParentDirectory(targetUri);

      if (await this.hasExactChildName(targetParentUri, targetName)) {
        const confirmed = await this.confirmAndRemoveNameConflict(targetUri, '新建文件');

        if (!confirmed) return;
      }

      if (await this.pathExists(targetUri)) {
        vscode.window.showWarningMessage(`无法创建 ${name}：当前文件系统不支持仅大小写不同的同名文件。`);
        return;
      }

      await this.writeFileWithoutOverwrite(targetUri, new Uint8Array());
      await this.openFile(targetUri.toString());

      this.postMessage({
        type: 'createFileEntityResult',
        fsPath: targetUri.toString(),
        parentPath: parentUri.toString(),
        name,
      });

      this.refreshTreeAfterFileChange();
    } catch (error) {
      vscode.window.showErrorMessage(`新建文件失败：${this.toErrorMessage(error)}`);
    }
  }

  private async createFolder(parentPath: string, folderName: string): Promise<void> {
    const parentUri = this.toWritableLocalFolderUri(parentPath);

    if (!parentUri) return;

    const name = this.normalizeEntityName(folderName);

    if (!name) return;

    const targetUri = vscode.Uri.joinPath(parentUri, ...this.toPathParts(name));
    const targetParentUri = vscode.Uri.file(path.dirname(targetUri.fsPath));
    const targetName = path.basename(targetUri.fsPath);

    try {
      await vscode.workspace.fs.createDirectory(targetParentUri);

      if (await this.hasExactChildName(targetParentUri, targetName)) {
        const confirmed = await this.confirmAndRemoveNameConflict(targetUri, '新建文件夹');

        if (!confirmed) return;
      }

      if (await this.pathExists(targetUri)) {
        vscode.window.showWarningMessage(`无法创建 ${name}：当前文件系统不支持仅大小写不同的同名文件夹。`);
        return;
      }

      await vscode.workspace.fs.createDirectory(targetUri);

      this.invalidateDirCache(parentUri.toString());
      this.postMessage({
        type: 'createFolderEntityResult',
        fsPath: targetUri.toString(),
        parentPath: parentUri.toString(),
        name,
      });

      this.refreshTreeAfterFileChange();
    } catch (error) {
      vscode.window.showErrorMessage(`新建文件夹失败：${this.toErrorMessage(error)}`);
    }
  }

  private async deletePath(fsPath: string): Promise<void> {
    const uri = this.toUri(fsPath);

    if (!uri || uri.scheme !== 'file') {
      vscode.window.showWarningMessage('当前只支持删除本地文件');
      return;
    }

    const answer = await vscode.window.showWarningMessage(
      `确认删除 ${path.basename(uri.fsPath)} 吗？`,
      {
        modal: true,
      },
      '删除',
    );

    if (answer !== '删除') return;

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `正在删除 ${path.basename(uri.fsPath)}...`,
          cancellable: false,
        },
        async () => {
          await vscode.workspace.fs.delete(uri, {
            recursive: true,
            useTrash: true,
          });
        },
      );

      this.refreshTreeAfterFileChange();
    } catch (error) {
      vscode.window.showErrorMessage(`删除失败：${this.toErrorMessage(error)}`);
    }
  }

  private async deleteSelectedPaths(items: unknown): Promise<void> {
    const entries = Array.isArray(items)
      ? items
          .map((item) => {
            const fsPath = String((item as any)?.path || '');
            const uri = this.toUri(fsPath);

            return uri && uri.scheme === 'file' ? uri : null;
          })
          .filter((item): item is vscode.Uri => !!item)
      : [];

    if (entries.length === 0) {
      vscode.window.showWarningMessage('当前只支持删除本地文件');
      return;
    }

    const answer = await vscode.window.showWarningMessage(
      `确认删除 ${entries.length} 个项目吗？`,
      {
        modal: true,
      },
      '删除',
    );

    if (answer !== '删除') return;

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `正在删除 ${entries.length} 个项目...`,
          cancellable: false,
        },
        async () => {
          for (const uri of entries) {
            await vscode.workspace.fs.delete(uri, {
              recursive: true,
              useTrash: true,
            });
          }
        },
      );

      this.refreshTreeAfterFileChange();
    } catch (error) {
      vscode.window.showErrorMessage(`删除失败：${this.toErrorMessage(error)}`);
    }
  }

  private async renamePath(oldPath: string, newNameOrPath: string): Promise<void> {
    const oldUri = this.toUri(oldPath);

    if (!oldUri || oldUri.scheme !== 'file') {
      vscode.window.showWarningMessage('当前只支持重命名本地文件');
      return;
    }

    const nextUri = newNameOrPath.includes('://') ? this.toUri(newNameOrPath) : vscode.Uri.file(path.join(path.dirname(oldUri.fsPath), newNameOrPath));

    if (!nextUri) return;

    const parentUri = vscode.Uri.file(path.dirname(nextUri.fsPath));
    const oldName = path.basename(oldUri.fsPath);
    const nextName = path.basename(nextUri.fsPath);
    const ignoredName = path.dirname(oldUri.fsPath) === path.dirname(nextUri.fsPath) ? oldName : undefined;

    try {
      if (await this.hasExactChildName(parentUri, nextName, ignoredName)) {
        const confirmed = await this.confirmAndRemoveNameConflict(nextUri, '重命名');

        if (!confirmed) return;
      }

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `正在重命名 ${path.basename(oldUri.fsPath)}...`,
          cancellable: false,
        },
        async () => {
          await this.renameWithCaseHandling(oldUri, nextUri);
        },
      );

      this.postMessage({
        type: 'renameFileEntityResult',
        sourcePath: oldUri.toString(),
        targetPath: nextUri.toString(),
        parentPath: parentUri.toString(),
        name: nextName,
      });
      this.refreshTreeAfterFileChange();
    } catch (error: any) {
      if (this.isFileExistsError(error)) {
        vscode.window.showWarningMessage(`无法重命名为 ${nextName}：目标已存在，或当前文件系统不支持仅大小写不同的文件名。`);
        return;
      }

      vscode.window.showErrorMessage(`重命名失败：${this.toErrorMessage(error)}`);
    }
  }

  private async moveFileEntity(sourceFsPath: string, targetFolderFsPath: string, isFolder: boolean): Promise<void> {
    const sourceUri = this.toUri(sourceFsPath);
    const targetFolderUri = this.toUri(targetFolderFsPath);

    if (!sourceUri || !targetFolderUri) return;

    if (sourceUri.scheme !== 'file' || targetFolderUri.scheme !== 'file') {
      vscode.window.showWarningMessage('当前只支持移动本地文件。');
      return;
    }

    const targetUri = vscode.Uri.file(path.join(targetFolderUri.fsPath, path.basename(sourceUri.fsPath)));
    const targetFolderName = path.basename(targetFolderUri.fsPath) || targetFolderUri.fsPath;
    const sourceName = path.basename(sourceUri.fsPath);
    const moveConfirmed = await vscode.window.showWarningMessage(
      `确定要将${isFolder ? '文件夹' : '文件'}「${sourceName}」移动到「${targetFolderName}」吗？`,
      { modal: true },
      '确认移动',
    );

    if (moveConfirmed !== '确认移动') return;

    try {
      if (await this.hasExactChildName(targetFolderUri, path.basename(targetUri.fsPath))) {
        const confirmed = await this.confirmAndRemoveNameConflict(targetUri, '移动');

        if (!confirmed) return;
      } else if (await this.pathExists(targetUri)) {
        vscode.window.showWarningMessage(`无法移动：当前文件系统不支持仅大小写不同的同名${isFolder ? '文件夹' : '文件'}。`);
        return;
      }

      await vscode.workspace.fs.rename(sourceUri, targetUri, {
        overwrite: false,
      });

      vscode.window.showInformationMessage(`${isFolder ? '文件夹' : '文件'}移动成功`);
      this.refreshTreeAfterFileChange();
    } catch (error) {
      vscode.window.showErrorMessage(`移动失败：${this.toErrorMessage(error)}`);
    }
  }

  private async moveFileEntities(items: unknown, targetFolderFsPath: string): Promise<void> {
    const targetFolderUri = this.toUri(targetFolderFsPath);

    if (!targetFolderUri || targetFolderUri.scheme !== 'file') {
      vscode.window.showWarningMessage('当前只支持移动本地文件。');
      return;
    }

    const seenPaths = new Set<string>();
    const entries = (Array.isArray(items) ? items : [])
      .map((item) => {
        const sourcePath = String((item as any)?.path || '');
        const sourceUri = this.toUri(sourcePath);
        const normalizedPath = sourceUri?.scheme === 'file' ? this.normalizeComparePath(sourceUri.toString()) : '';

        if (!sourceUri || sourceUri.scheme !== 'file' || !normalizedPath || seenPaths.has(normalizedPath)) {
          return null;
        }

        seenPaths.add(normalizedPath);

        return {
          sourceUri,
          normalizedPath,
          isFolder: Boolean((item as any)?.isFolder),
        };
      })
      .filter((item): item is { sourceUri: vscode.Uri; normalizedPath: string; isFolder: boolean } => !!item)
      .filter((item, _index, allItems) => {
        return !allItems.some((parentItem) => {
          return parentItem.isFolder && parentItem.normalizedPath !== item.normalizedPath && this.isInsidePath(item.normalizedPath, parentItem.normalizedPath);
        });
      })
      .filter((item) => path.dirname(item.sourceUri.fsPath) !== targetFolderUri.fsPath);

    if (entries.length === 0) {
      this.postMessage({
        type: 'moveFileEntitiesResult',
        targetFolderPath: targetFolderFsPath,
        requestedCount: Array.isArray(items) ? items.length : 0,
        movedCount: 0,
        failedNames: [],
      });
      return;
    }

    const targetFolderName = path.basename(targetFolderUri.fsPath) || targetFolderUri.fsPath;
    const moveDescription =
      entries.length === 1
        ? `确定要将${entries[0].isFolder ? '文件夹' : '文件'}「${path.basename(entries[0].sourceUri.fsPath)}」移动到「${targetFolderName}」吗？`
        : `确定要将选中的 ${entries.length} 个项目移动到「${targetFolderName}」吗？`;
    const moveConfirmed = await vscode.window.showWarningMessage(moveDescription, { modal: true }, '确认移动');

    if (moveConfirmed !== '确认移动') {
      this.postMessage({
        type: 'moveFileEntitiesResult',
        targetFolderPath: targetFolderFsPath,
        requestedCount: entries.length,
        movedCount: 0,
        failedNames: [],
        cancelled: true,
      });
      return;
    }

    let movedCount = 0;
    const failedNames: string[] = [];

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `正在移动 ${entries.length} 个项目...`,
        cancellable: false,
      },
      async () => {
        for (const entry of entries) {
          const sourceName = path.basename(entry.sourceUri.fsPath);
          const targetUri = vscode.Uri.file(path.join(targetFolderUri.fsPath, sourceName));

          try {
            if (await this.hasExactChildName(targetFolderUri, sourceName)) {
              const confirmed = await this.confirmAndRemoveNameConflict(targetUri, '移动');

              if (!confirmed) continue;
            } else if (await this.pathExists(targetUri)) {
              failedNames.push(sourceName);
              continue;
            }

            await vscode.workspace.fs.rename(entry.sourceUri, targetUri, {
              overwrite: false,
            });
            movedCount++;
          } catch {
            failedNames.push(sourceName);
          }
        }
      },
    );

    if (movedCount > 0) {
      vscode.window.showInformationMessage(`已移动 ${movedCount} 个项目`);
      this.refreshTreeAfterFileChange();
    }

    if (failedNames.length > 0) {
      vscode.window.showErrorMessage(`以下项目移动失败：${failedNames.join('、')}`);
    }

    this.postMessage({
      type: 'moveFileEntitiesResult',
      targetFolderPath: targetFolderFsPath,
      requestedCount: entries.length,
      movedCount,
      failedNames,
    });
  }

  private async importExternalFiles(targetFolderPath: string, files: unknown, preflightSkippedNames: unknown, preflightFailedNames: unknown): Promise<void> {
    const targetFolderUri = this.toWritableLocalFolderUri(targetFolderPath);

    if (!targetFolderUri) return;

    const entries = Array.isArray(files) ? files : [];
    const skippedNames = Array.isArray(preflightSkippedNames) ? preflightSkippedNames.filter((item): item is string => typeof item === 'string' && !!item) : [];
    const failedNames = Array.isArray(preflightFailedNames) ? preflightFailedNames.filter((item): item is string => typeof item === 'string' && !!item) : [];
    const importedNames: string[] = [];
    const seenNames = new Set<string>();

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `正在导入 ${entries.length} 个文件...`,
        cancellable: false,
      },
      async () => {
        for (const item of entries) {
          const rawName = String((item as any)?.name || '').trim();

          if (!rawName || rawName !== path.basename(rawName) || seenNames.has(rawName)) {
            if (rawName) skippedNames.push(rawName);
            continue;
          }

          seenNames.add(rawName);

          const targetUri = vscode.Uri.joinPath(targetFolderUri, rawName);

          try {
            const sourcePath = String((item as any)?.sourcePath || '');
            let sourceUri: vscode.Uri | undefined;
            let content: Uint8Array | undefined;

            if (sourcePath) {
              sourceUri = vscode.Uri.file(sourcePath);
              const stat = await vscode.workspace.fs.stat(sourceUri);

              if ((stat.type & vscode.FileType.Directory) !== 0) {
                failedNames.push(`${rawName}（暂不支持导入文件夹）`);
                continue;
              }
            } else {
              const base64 = String((item as any)?.base64 ?? '');

              content = Buffer.from(base64, 'base64');

              const expectedSize = Number((item as any)?.size);

              if (Number.isFinite(expectedSize) && expectedSize >= 0 && content.byteLength !== expectedSize) {
                failedNames.push(`${rawName}（文件内容不完整）`);
                continue;
              }
            }

            if (await this.hasExactChildName(targetFolderUri, rawName)) {
              const confirmed = await this.confirmAndRemoveNameConflict(targetUri, '导入文件');

              if (!confirmed) {
                skippedNames.push(rawName);
                continue;
              }
            } else if (await this.pathExists(targetUri)) {
              const confirmed = await this.confirmAndRemoveNameConflict(targetUri, '导入文件');

              if (!confirmed) {
                skippedNames.push(rawName);
                continue;
              }
            }

            if (sourceUri) {
              await vscode.workspace.fs.copy(sourceUri, targetUri, {
                overwrite: false,
              });
            } else {
              await this.writeFileWithoutOverwrite(targetUri, content || new Uint8Array());
            }

            importedNames.push(rawName);
          } catch {
            failedNames.push(rawName);
          }
        }
      },
    );

    if (importedNames.length > 0) {
      vscode.window.showInformationMessage(`已导入 ${importedNames.length} 个文件`);
      this.refreshTreeAfterFileChange();
    }

    if (skippedNames.length > 0) {
      vscode.window.showWarningMessage(`已跳过同名文件：${Array.from(new Set(skippedNames)).join('、')}`);
    }

    if (failedNames.length > 0) {
      vscode.window.showErrorMessage(`以下文件导入失败：${failedNames.join('、')}`);
    }

    this.postMessage({
      type: 'importExternalFilesResult',
      targetFolderPath,
      importedCount: importedNames.length,
      importedNames,
      skippedNames,
      failedNames,
    });
  }

  private async openInExplorer(fsPath: string): Promise<void> {
    const uri = this.toUri(fsPath);

    if (!uri) return;

    await vscode.commands.executeCommand('revealFileInOS', uri);
  }

  private async openExternalLink(fsPath: string): Promise<void> {
    const uri = this.toUri(fsPath);

    if (!uri) return;

    if (uri.scheme === 'vscode-vfs') {
      const platform = uri.authority;
      const repoPath = uri.path.replace(/^\/+/, '');

      let url = '';

      if (platform.includes('github.com') || platform === 'github') {
        url = `https://github.com/${repoPath}`;
      } else if (platform.includes('gitlab.com') || platform === 'gitlab') {
        url = `https://gitlab.com/${repoPath}`;
      } else if (platform.includes('gitee.com') || platform === 'gitee') {
        url = `https://gitee.com/${repoPath}`;
      } else {
        url = `https://${platform}/${repoPath}`;
      }

      await vscode.env.openExternal(vscode.Uri.parse(url));
      return;
    }

    await vscode.env.openExternal(uri);
  }

  /**
   * @description 判断文件、文件夹名称或路径片段是否符合名称搜索
   *
   * 单段关键词只匹配当前项名称，避免搜索 `src` 时把 `src` 下的所有文件
   * 都因为祖先路径包含 `src` 而误判为命中。
   *
   * 包含 `/` 的关键词允许匹配路径片段，但命中范围必须延伸到当前项名称。
   * 例如：
   * - `src/modules` 命中 `src/modules` 文件夹；
   * - `modules/app` 命中 `src/modules/app.module.ts`；
   * - `src` 不会仅因为路径是 `src/app.module.ts` 就命中该文件。
   */
  private tryCreateSearchRegex(query: string, global = false): RegExp | null {
    try {
      const trimmed = query.trim();
      if (!trimmed) return null;
      const flags = global ? 'gi' : 'i';
      const regex = new RegExp(trimmed, flags);
      return regex;
    } catch {
      return null;
    }
  }

  private isFileNameSearchMatched(name: string, relativePath: string, query: string): boolean {
    const regex = this.tryCreateSearchRegex(query);
    if (regex) {
      return regex.test(name) || regex.test(relativePath);
    }
    const normalizedQuery = query
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .toLowerCase();

    if (!normalizedQuery) {
      return false;
    }

    if (name.toLowerCase().includes(normalizedQuery)) {
      return true;
    }

    if (!normalizedQuery.includes('/')) {
      return false;
    }

    const normalizedRelativePath = relativePath.replace(/\\/g, '/').toLowerCase();
    const currentNameStartIndex = normalizedRelativePath.lastIndexOf('/') + 1;
    let matchIndex = normalizedRelativePath.indexOf(normalizedQuery);

    while (matchIndex !== -1) {
      if (matchIndex + normalizedQuery.length > currentNameStartIndex) {
        return true;
      }

      matchIndex = normalizedRelativePath.indexOf(normalizedQuery, matchIndex + 1);
    }

    return false;
  }

  private async handleSearchFileName(fsPath: string, query: string, focusOnly: boolean, requestId?: WebviewRequestId): Promise<void> {
    const uri = this.toUri(fsPath);
    const searchRunId = ++this.searchRunId;

    if (!uri || !query.trim()) {
      this.postMessage({
        type: 'searchFileNameResult',
        requestId,
        results: [],
        data: [],
        reset: true,
        done: true,
        totalResults: 0,
      });

      return;
    }

    const maxResults = 200;
    const pendingBatch: RecentProjectFileItem[] = [];
    const isCancelled = () => {
      return searchRunId !== this.searchRunId || !this.view;
    };

    let totalResults = 0;
    let firstBatch = true;
    let lastFlushAt = Date.now();

    const flush = (done = false) => {
      if (isCancelled()) return;

      const results = pendingBatch.splice(0);

      if (results.length === 0 && !done) return;

      const reset = firstBatch;

      this.postMessage({
        type: 'searchFileNameResult',
        requestId,
        results,
        data: results,
        append: !reset,
        reset,
        done,
        totalResults,
        focusOnly,
      });

      firstBatch = false;
      lastFlushAt = Date.now();
    };

    let directories: vscode.Uri[] = [uri];

    while (directories.length > 0 && totalResults < maxResults && !isCancelled()) {
      const currentLevel = directories;
      const nextLevel: vscode.Uri[] = [];

      directories = nextLevel;

      await this.runWithConcurrency(
        currentLevel,
        4,
        async (dirUri) => {
          if (isCancelled() || totalResults >= maxResults) return;

          let entries: [string, vscode.FileType][];

          try {
            entries = await vscode.workspace.fs.readDirectory(dirUri);
          } catch {
            return;
          }

          for (const [name, type] of entries) {
            if (isCancelled() || totalResults >= maxResults) break;

            const isFolder = (type & vscode.FileType.Directory) !== 0;
            const isSymbolicLink = (type & vscode.FileType.SymbolicLink) !== 0;

            if (this.shouldIgnoreSearchEntry(name, isFolder)) continue;

            const childUri = vscode.Uri.joinPath(dirUri, name);
            const relativePath = path.posix.relative(uri.path, childUri.path);

            if (this.isFileNameSearchMatched(name, relativePath, query)) {
              pendingBatch.push({
                path: childUri.toString(),
                name,
                relativePath,
                isFolder,
                diagnostics: this.getDiagnostics(childUri),
              });

              totalResults++;

              if (pendingBatch.length >= 24 || Date.now() - lastFlushAt >= 80) {
                flush();
              }
            }

            if (isFolder && !isSymbolicLink) {
              nextLevel.push(childUri);
            }

            if (pendingBatch.length > 0 && Date.now() - lastFlushAt >= 80) {
              flush();
            }
          }
        },
        isCancelled,
      );

      if (Date.now() - lastFlushAt >= 80) {
        flush();
      }
    }

    if (!isCancelled()) {
      flush(true);
    }
  }

  private async handleSearchInFolder(fsPath: string, query: string, focusOnly: boolean, requestId?: WebviewRequestId): Promise<void> {
    const uri = this.toUri(fsPath);
    const searchRunId = ++this.searchRunId;

    if (!uri || !query.trim()) {
      this.postMessage({
        type: 'searchFolderResult',
        requestId,
        results: [],
        data: [],
        reset: true,
        done: true,
        totalMatches: 0,
      });

      return;
    }

    const lowerQuery = query.trim().toLowerCase();
    const maxMatches = 200;
    const pendingBatch: any[] = [];
    let matchCount = 0;
    let firstBatch = true;
    let lastFlushAt = Date.now();

    const isCancelled = () => {
      return searchRunId !== this.searchRunId || !this.view;
    };

    const flush = (done = false) => {
      if (isCancelled()) return;

      const results = pendingBatch.splice(0);

      if (results.length === 0 && !done) return;

      const reset = firstBatch;

      this.postMessage({
        type: 'searchFolderResult',
        requestId,
        results,
        data: results,
        append: !reset,
        reset,
        done,
        totalMatches: matchCount,
        focusOnly,
      });

      firstBatch = false;
      lastFlushAt = Date.now();
    };

    let directories: vscode.Uri[] = [uri];

    while (directories.length > 0 && matchCount < maxMatches && !isCancelled()) {
      const currentLevel = directories;
      const nextLevel: vscode.Uri[] = [];
      const files: vscode.Uri[] = [];

      directories = nextLevel;

      await this.runWithConcurrency(
        currentLevel,
        4,
        async (dirUri) => {
          if (isCancelled() || matchCount >= maxMatches) return;

          let entries: [string, vscode.FileType][];

          try {
            entries = await vscode.workspace.fs.readDirectory(dirUri);
          } catch {
            return;
          }

          for (const [name, type] of entries) {
            if (isCancelled()) break;

            const isFolder = (type & vscode.FileType.Directory) !== 0;
            const isSymbolicLink = (type & vscode.FileType.SymbolicLink) !== 0;

            if (this.shouldIgnoreSearchEntry(name, isFolder)) continue;

            const childUri = vscode.Uri.joinPath(dirUri, name);

            if (isFolder) {
              if (!isSymbolicLink) {
                nextLevel.push(childUri);
              }

              continue;
            }

            if (!this.isBinaryLikeFile(name)) {
              files.push(childUri);
            }
          }
        },
        isCancelled,
      );

      await this.runWithConcurrency(
        files,
        4,
        async (childUri) => {
          if (isCancelled() || matchCount >= maxMatches) return;

          try {
            const stat = await vscode.workspace.fs.stat(childUri);

            if (stat.size > 2 * 1024 * 1024 || isCancelled()) return;

            const contentBytes = await vscode.workspace.fs.readFile(childUri);

            if (isCancelled() || this.isLikelyBinaryContent(contentBytes)) return;

            const content = Buffer.from(contentBytes).toString('utf8');
            const lines = content.split(/\r?\n/);
            const matches: Array<{ line: number; text: string; count: number }> = [];
            let fileMatchCount = 0;

            for (let index = 0; index < lines.length && matchCount < maxMatches; index++) {
              const line = lines[index];
              const occurrences = this.countOccurrences(line.toLowerCase(), lowerQuery);

              if (occurrences === 0) continue;

              const acceptedCount = Math.min(occurrences, maxMatches - matchCount);

              matches.push({
                line: index + 1,
                text: line.trim().slice(0, 300),
                count: acceptedCount,
              });

              fileMatchCount += acceptedCount;
              matchCount += acceptedCount;
            }

            if (matches.length > 0) {
              const relativePath = path.posix.relative(uri.path, childUri.path);

              pendingBatch.push({
                file: relativePath,
                fullPath: childUri.toString(),
                matches,
                matchCount: fileMatchCount,
                diagnostics: this.getDiagnostics(childUri),
              });

              if (pendingBatch.length >= 6 || Date.now() - lastFlushAt >= 80) {
                flush();
              }
            }
          } catch {
            // 忽略不可读取文件
          }

          if (pendingBatch.length > 0 && Date.now() - lastFlushAt >= 80) {
            flush();
          }
        },
        isCancelled,
      );

      if (Date.now() - lastFlushAt >= 80) {
        flush();
      }
    }

    if (!isCancelled()) {
      flush(true);
    }
  }

  private async getGitFileLocation(fsPath: string): Promise<
    | {
        uri: vscode.Uri;
        nativePath: string;
        gitRoot: string;
        relativePath: string;
      }
    | undefined
  > {
    const uri = this.toUri(fsPath);

    if (!uri || uri.scheme !== 'file') return undefined;

    const nativePath = uri.fsPath;
    const gitRoot = await this.getGitRoot(path.dirname(nativePath));

    if (!gitRoot) return undefined;

    const relativePath = path.relative(gitRoot, nativePath).replace(/\\/g, '/');

    if (!relativePath || relativePath.startsWith('..')) return undefined;

    return {
      uri,
      nativePath,
      gitRoot,
      relativePath,
    };
  }

  private async discardFileChanges(fsPath: string, status?: string): Promise<void> {
    const location = await this.getGitFileLocation(fsPath);

    if (!location) {
      vscode.window.showWarningMessage('该文件不在本地 Git 仓库中，无法取消变更。');
      return;
    }

    const fileName = path.basename(location.nativePath);
    const statusKey = this.normalizeGitStatusKey(status);
    const isUntracked = statusKey === 'U' || statusKey === '?' || statusKey === 'A';

    const confirmText = isUntracked ? '删除未提交文件' : '取消变更';
    const message = isUntracked ? `确定要删除未提交的新文件 “${fileName}” 吗？该操作不可恢复。` : `确定要取消 “${fileName}” 的所有未提交变更吗？该操作不可恢复。`;

    const picked = await vscode.window.showWarningMessage(message, { modal: true }, confirmText);

    if (picked !== confirmText) return;

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `正在${confirmText} ${fileName}...`,
          cancellable: false,
        },
        async () => {
          if (isUntracked) {
            await vscode.workspace.fs.delete(location.uri, {
              recursive: true,
              useTrash: false,
            });
          } else {
            await execFileAsync('git', ['reset', '--', location.relativePath], {
              cwd: location.gitRoot,
            });

            await execFileAsync('git', ['checkout', '--', location.relativePath], {
              cwd: location.gitRoot,
            });
          }
        },
      );

      vscode.window.showInformationMessage(`已取消 ${fileName} 的变更`);
      this.refreshTreeAfterFileChange();
    } catch (error) {
      vscode.window.showErrorMessage(`取消变更失败：${this.toErrorMessage(error)}`);
    }
  }

  private async compareWithOldCode(fsPath: string, projectName: string, status?: string): Promise<void> {
    const location = await this.getGitFileLocation(fsPath);

    if (!location) {
      vscode.window.showWarningMessage('该文件不在本地 Git 仓库中，无法与旧代码对比。');
      return;
    }

    try {
      const statusKey = this.normalizeGitStatusKey(status);
      const isNewFile = statusKey === 'U' || statusKey === '?' || statusKey === 'A';
      const isDeletedFile = statusKey === 'D';
      const oldContent = isNewFile ? '' : await this.getFileContentFromGit(location.gitRoot, 'HEAD', location.relativePath);
      const timestamp = `${Date.now()}_${Math.random().toString(16).slice(2)}`;
      const fileName = path.basename(location.nativePath);
      const oldKey = `old_${timestamp}`;

      this.gitVirtualContentProvider.setContent(oldKey, oldContent);

      const oldUri = this.createGitVirtualUri('旧代码', fileName, oldKey, location.gitRoot, location.relativePath);

      let workingUri = location.uri;

      if (isDeletedFile) {
        const currentKey = `current_${timestamp}`;

        this.gitVirtualContentProvider.setContent(currentKey, '');
        workingUri = this.createGitVirtualUri('当前代码', fileName, currentKey, location.gitRoot, location.relativePath);
      }

      await vscode.commands.executeCommand('vscode.diff', oldUri, workingUri, `${projectName}: ${fileName} · 旧代码 ↔ 当前代码`, {
        preview: true,
        viewColumn: vscode.ViewColumn.Active,
      });
    } catch (error) {
      vscode.window.showErrorMessage(`打开旧代码对比失败：${this.toErrorMessage(error)}`);
    }
  }

  private async getFileContentFromGit(gitRoot: string, ref: string, relativePath: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync('git', ['show', `${ref}:${relativePath}`], {
        cwd: gitRoot,
        maxBuffer: 1024 * 1024 * 20,
      });

      return String(stdout);
    } catch {
      return '';
    }
  }

  private refreshTreeAfterFileChange(): void {
    this.invalidateDirCache();
    this.refresh(false);
    this.requestVisibleMetadataSync();

    setTimeout(() => {
      this.postMessage({
        type: 'refreshExpandedDirs',
        forceRefresh: true,
        activePath: this.currentActivePath,
        lastOpenedPath: this.currentActivePath,
        activeFilePath: this.currentActivePath,
      });
    }, 200);
  }

  private syncTreeWatchers(paths: unknown[]): void {
    const expandedDirs = new Map<string, vscode.Uri>();

    paths.forEach((item) => {
      if (typeof item !== 'string' || !item.trim()) return;

      const uri = this.toUri(item);

      if (!uri || uri.scheme !== 'file') return;
      if (this.shouldIgnoreWatchedTreePath(uri.fsPath)) return;

      const key = this.normalizeComparePath(uri.toString());

      if (!key) return;

      expandedDirs.set(key, uri);
    });

    this.watchedExpandedDirs.clear();
    expandedDirs.forEach((uri, key) => {
      this.watchedExpandedDirs.set(key, uri);
    });

    const watchRoots = this.minimizeWatchedTreePaths(expandedDirs);
    this.desiredWatchRootKeys = new Set(watchRoots.keys());

    for (const [key, subscription] of Array.from(this.treeWatchers.entries())) {
      if (this.desiredWatchRootKeys.has(key)) continue;

      this.treeWatchers.delete(key);
      void subscription.unsubscribe().catch((error) => {
        console.warn('[RecentProjectsProvider] parcel watcher unsubscribe failed:', error);
      });
    }

    const session = ++this.treeWatchSession;

    watchRoots.forEach((uri, key) => {
      if (this.treeWatchers.has(key)) return;

      void this.subscribeTreeWatcher(key, uri, session);
    });
  }

  /**
   * 只监听最外层已展开目录。
   * @parcel/watcher 会递归收到子目录事件，嵌套目录不需要再单独订阅。
   */
  private minimizeWatchedTreePaths(paths: Map<string, vscode.Uri>): Map<string, vscode.Uri> {
    const result = new Map<string, vscode.Uri>();
    const entries = Array.from(paths.entries()).sort((left, right) => left[0].length - right[0].length);

    entries.forEach(([key, uri]) => {
      const covered = Array.from(result.keys()).some((parentKey) => {
        return key === parentKey || key.startsWith(`${parentKey}/`);
      });

      if (!covered) {
        result.set(key, uri);
      }
    });

    return result;
  }

  private async subscribeTreeWatcher(key: string, uri: vscode.Uri, session: number): Promise<void> {
    try {
      const parcelWatcher = require('@parcel/watcher') as {
        subscribe: (
          dir: string,
          callback: (error: Error | null, events: ParcelWatchEvent[]) => void,
          options?: { ignore?: string[] },
        ) => Promise<ParcelWatchSubscription>;
      };

      const subscription = await parcelWatcher.subscribe(
        uri.fsPath,
        (error, events) => {
          if (error) {
            console.warn('[RecentProjectsProvider] parcel watcher error:', error);
            return;
          }

          events.forEach((event) => {
            this.handleWatchedTreeFileChanged(event.path);
          });
        },
        {
          ignore: PARCEL_WATCH_IGNORE,
        },
      );

      if (session !== this.treeWatchSession || !this.desiredWatchRootKeys.has(key) || this.treeWatchers.has(key)) {
        await subscription.unsubscribe();
        return;
      }

      this.treeWatchers.set(key, subscription);
    } catch (error) {
      console.warn('[RecentProjectsProvider] parcel watcher subscribe failed:', uri.fsPath, error);
    }
  }

  private handleWatchedTreeFileChanged(targetPath: string): void {
    const uri = vscode.Uri.file(targetPath);

    if (uri.scheme !== 'file') return;
    if (this.shouldIgnoreWatchedTreePath(uri.fsPath)) return;

    const changedKey = this.normalizeComparePath(uri.toString());
    const parentPath = vscode.Uri.file(path.dirname(uri.fsPath)).toString();
    const parentKey = this.normalizeComparePath(parentPath);

    /**
     * 文件新增、删除、内容变化都刷新它所在的已展开目录。
     * 系统有时只上报目录本身，所以目录路径命中已展开节点时也要刷新。
     */
    if (this.watchedExpandedDirs.has(changedKey)) {
      this.queueWatchedTreeRefresh(uri.toString());
    }

    if (parentKey && this.watchedExpandedDirs.has(parentKey)) {
      this.queueWatchedTreeRefresh(parentPath);
    }
  }

  private queueWatchedTreeRefresh(dirPath: string): void {
    this.pendingWatchedTreeRefreshDirs.add(dirPath);

    if (this.watchedTreeRefreshTimer) {
      clearTimeout(this.watchedTreeRefreshTimer);
    }

    this.watchedTreeRefreshTimer = setTimeout(() => {
      this.watchedTreeRefreshTimer = undefined;
      void this.flushWatchedTreeRefreshDirs();
    }, 120);
  }

  private async flushWatchedTreeRefreshDirs(): Promise<void> {
    const dirs = Array.from(this.pendingWatchedTreeRefreshDirs);

    this.pendingWatchedTreeRefreshDirs.clear();

    await Promise.all(
      dirs.map(async (dirPath) => {
        this.invalidateDirCache(dirPath);

        const focusOnly = this.watchedTreeFocusMode && !!this.watchedTreeFocusRootPath && this.isInsidePath(dirPath, this.watchedTreeFocusRootPath);

        await this.handleReadDir(dirPath, undefined, focusOnly, true);
      }),
    );

    this.requestVisibleMetadataSync();
  }

  private disposeTreeWatchers(): void {
    this.treeWatchSession += 1;
    this.desiredWatchRootKeys.clear();
    this.watchedExpandedDirs.clear();

    const subscriptions = Array.from(this.treeWatchers.values());
    this.treeWatchers.clear();

    subscriptions.forEach((subscription) => {
      void subscription.unsubscribe().catch((error) => {
        console.warn('[RecentProjectsProvider] parcel watcher unsubscribe failed:', error);
      });
    });
  }

  private shouldIgnoreWatchedTreePath(fsPath: string): boolean {
    const normalizedPath = fsPath.replace(/\\/g, '/');
    const parts = normalizedPath.split('/').filter(Boolean);
    const ignoredFolderNames = new Set([
      '.git',
      '.svn',
      '.hg',
      'node_modules',
      'bower_components',
      '.yarn',
      '.pnpm-store',
      'coverage',
      '.next',
      '.nuxt',
      '.output',
      '.cache',
      '.turbo',
    ]);

    return parts.some((part) => this.shouldIgnoreName(part) || ignoredFolderNames.has(part.toLowerCase()));
  }

  private buildParentPaths(targetPath: string, rootPath: string): string[] {
    const parentPaths: string[] = [];

    const targetUri = this.toUri(targetPath);
    const rootUri = this.toUri(rootPath);

    if (!targetUri || !rootUri) {
      parentPaths.push(rootPath);
      return parentPaths;
    }

    let currentPath = targetUri.path;
    const rootUriPath = rootUri.path;

    while (currentPath.length > rootUriPath.length && currentPath !== '/') {
      currentPath = path.posix.dirname(currentPath);
      parentPaths.push(targetUri.with({ path: currentPath }).toString());
    }

    parentPaths.push(rootPath);

    return Array.from(new Set(parentPaths));
  }

  private getCurrentWorkspaceProject(projects: RecentProjectItem[]): RecentProjectItem | null {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];

    if (!workspaceFolder) return null;

    const workspaceUriStr = workspaceFolder.uri.toString();

    const existed = projects.find((project) => {
      return this.normalizeProjectPath(project.fsPath) === this.normalizeProjectPath(workspaceUriStr);
    });

    if (existed) return existed;

    const now = Date.now();

    return {
      id: 'current-workspace',
      name: path.basename(workspaceFolder.uri.fsPath) || '当前工作区',
      fsPath: workspaceUriStr,
      platform: 'local',
      createdAt: now,
      lastOpenedAt: now,
    } as RecentProjectItem;
  }

  private getDiagnostics(uri: vscode.Uri): { errors: number; warnings: number } {
    const diagnostics = vscode.languages.getDiagnostics(uri);

    return {
      errors: diagnostics.filter((item) => {
        return item.severity === vscode.DiagnosticSeverity.Error;
      }).length,
      warnings: diagnostics.filter((item) => {
        return item.severity === vscode.DiagnosticSeverity.Warning;
      }).length,
    };
  }

  public collapseAllFolders(clearChildren = true): void {
    this.postMessage({
      type: 'collapseAllDirs',
      clearChildren,
    });
  }

  public invalidateDirCache(fsPath?: string): void {
    this.gitMetadataCache.clear();

    if (!fsPath) {
      this.directoryCache.clear();
      this.loadedDirChildren.clear();
      return;
    }

    const normalized = this.normalizeComparePath(fsPath);

    for (const key of Array.from(this.directoryCache.keys())) {
      if (this.normalizeComparePath(key).includes(normalized)) {
        this.directoryCache.delete(key);
      }
    }

    for (const key of Array.from(this.loadedDirChildren.keys())) {
      if (this.isInsidePath(key, fsPath) || this.isInsidePath(fsPath, key)) {
        this.loadedDirChildren.delete(key);
      }
    }
  }

  public async updateSingleBranch(fsPath: string, silent = false): Promise<void> {
    const project = this.findProjectByPath(fsPath);
    const displayName = project?.customName || project?.name || '当前项目';

    const task = async () => {
      const branch = await this.recentProjectsService.updateSingleBranch(fsPath);

      this.postMessage({
        type: 'updateBranchTag',
        fsPath,
        branch,
      });

      this.refresh(false);
    };

    if (silent) {
      await task();
      return;
    }

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Window,
        title: `Quick Ops: 正在更新 [${displayName}] 的分支信息...`,
      },
      task,
    );

    vscode.window.showInformationMessage(`🎉 项目 [${displayName}] 的分支更新成功！`);
  }

  public notifySearchContentChanged(target: vscode.Uri | string, delay = 260): void {
    const uriStr = typeof target === 'string' ? target : target.toString();

    if (!uriStr) return;

    this.pendingSearchContentChangedPaths.add(uriStr);

    if (this.searchContentChangedTimer) {
      clearTimeout(this.searchContentChangedTimer);
    }

    this.searchContentChangedTimer = setTimeout(() => {
      this.searchContentChangedTimer = undefined;

      const paths = Array.from(this.pendingSearchContentChangedPaths);

      this.pendingSearchContentChangedPaths.clear();

      if (paths.length === 0) return;

      this.postMessage({
        type: 'searchContentChanged',
        paths,
      });
    }, delay);
  }

  public requestPathMetadataSync(paths: string | vscode.Uri | Array<string | vscode.Uri>, delay = 120): void {
    const list = Array.isArray(paths) ? paths : [paths];

    list.forEach((item) => {
      const resolved = this.resolveMetadataTargetPath(item);

      if (resolved) {
        this.pendingMetadataPaths.add(resolved);
        this.addRelatedVisibleMetadataPaths(resolved, this.pendingMetadataPaths);
      }
    });

    if (this.pendingMetadataPaths.size === 0) return;

    if (this.pathStatusSyncTimer) {
      clearTimeout(this.pathStatusSyncTimer);
    }

    this.pathStatusSyncTimer = setTimeout(() => {
      this.pathStatusSyncTimer = undefined;

      const targets = Array.from(this.pendingMetadataPaths);
      this.pendingMetadataPaths.clear();

      void this.syncMetadataForPaths(targets);
    }, delay);
  }

  public requestSavedDocumentMetadataSync(document: vscode.TextDocument | vscode.Uri | string, delay = 80): void {
    const value = typeof document === 'string' || document instanceof vscode.Uri ? document : document.uri;
    const target = this.resolveMetadataTargetPath(value);

    if (!target) return;

    this.gitMetadataCache.clear();
    this.pendingDirtyMetadataPaths.delete(target);
    this.requestPathMetadataSync(target, delay);
  }

  public requestDirtyDocumentMetadataSync(document: vscode.TextDocument, delay = 90): void {
    const target = this.resolveMetadataTargetPath(document.uri);

    if (!target) return;

    if (!document.isDirty) {
      this.pendingDirtyMetadataPaths.delete(target);
      this.requestPathMetadataSync(target, delay);
      return;
    }

    this.pendingDirtyMetadataPaths.add(target);

    if (this.dirtyStatusSyncTimer) {
      clearTimeout(this.dirtyStatusSyncTimer);
    }

    this.dirtyStatusSyncTimer = setTimeout(() => {
      this.dirtyStatusSyncTimer = undefined;

      const targets = Array.from(this.pendingDirtyMetadataPaths);

      void this.syncDirtyMetadataForPaths(targets);
    }, delay);
  }

  private async syncVisibleMetadata(): Promise<void> {
    if (!this.view) return;

    this.gitMetadataCache.clear();

    const paths = new Map<string, boolean>();

    this.getRecentProjects().forEach((project) => {
      paths.set(project.fsPath, true);
    });

    for (const [dirPath, children] of this.loadedDirChildren) {
      paths.set(dirPath, true);

      children.forEach((child) => {
        paths.set(child.path, child.isFolder);
      });
    }

    const items = await this.createMetadataPatches(paths);

    if (items.length > 0) {
      this.applyMetadataPatches(items);
      this.postMessage({
        type: 'metadataPatch',
        items,
      });
    }
  }

  private async syncMetadataForPaths(targets: string[]): Promise<void> {
    if (!this.view || targets.length === 0) return;

    this.gitMetadataCache.clear();

    const normalizedTargets = targets.map((item) => this.resolveMetadataTargetPath(item)).filter(Boolean);
    const paths = new Map<string, boolean>();

    normalizedTargets.forEach((target) => {
      paths.set(target, false);
      this.addAncestorMetadataPaths(target, paths);
    });

    this.getRecentProjects().forEach((project) => {
      if (
        normalizedTargets.some((target) => {
          return this.isInsidePath(target, project.fsPath) || this.isInsidePath(project.fsPath, target);
        })
      ) {
        paths.set(project.fsPath, true);
      }
    });

    for (const [dirPath, children] of this.loadedDirChildren) {
      const dirMatched = normalizedTargets.some((target) => {
        return this.isInsidePath(target, dirPath) || this.isInsidePath(dirPath, target);
      });

      if (dirMatched) {
        paths.set(dirPath, true);
      }

      children.forEach((child) => {
        const matched = normalizedTargets.some((target) => {
          return this.isInsidePath(target, child.path) || (child.isFolder && this.isInsidePath(child.path, target));
        });

        if (matched) {
          paths.set(child.path, child.isFolder);
        }
      });
    }

    const items = await this.createMetadataPatches(paths);

    if (items.length === 0) return;

    this.applyMetadataPatches(items);
    this.postMessage({
      type: 'metadataPatch',
      items,
    });
  }

  private addRelatedVisibleMetadataPaths(targetPath: string, paths: Set<string>): void {
    if (!targetPath) return;

    const ancestorPaths = new Map<string, boolean>();
    this.addAncestorMetadataPaths(targetPath, ancestorPaths);

    ancestorPaths.forEach((_, ancestorPath) => {
      paths.add(ancestorPath);
    });

    this.getRecentProjects().forEach((project) => {
      if (this.isInsidePath(targetPath, project.fsPath) || this.isInsidePath(project.fsPath, targetPath)) {
        paths.add(project.fsPath);
      }
    });

    for (const [dirPath, children] of this.loadedDirChildren) {
      if (this.isInsidePath(targetPath, dirPath) || this.isInsidePath(dirPath, targetPath)) {
        paths.add(dirPath);
      }

      children.forEach((child) => {
        const matched = this.normalizeComparePath(targetPath) === this.normalizeComparePath(child.path) || (child.isFolder && this.isInsidePath(targetPath, child.path));

        if (matched) {
          paths.add(child.path);
        }
      });
    }
  }

  private addAncestorMetadataPaths(targetPath: string, paths: Map<string, boolean>): void {
    const uri = this.toUri(targetPath);

    if (!uri || uri.scheme !== 'file') return;

    const metadataRootUri = this.getMetadataRootUri(targetPath);

    if (!metadataRootUri || metadataRootUri.scheme !== 'file') return;

    const rootPath = this.normalizeComparePath(metadataRootUri.toString());
    let currentFsPath = path.dirname(uri.fsPath);
    const visited = new Set<string>();

    while (currentFsPath && currentFsPath !== path.dirname(currentFsPath)) {
      const currentUri = vscode.Uri.file(currentFsPath);
      const currentPath = this.normalizeComparePath(currentUri.toString());

      if (!currentPath || visited.has(currentPath)) {
        break;
      }

      visited.add(currentPath);

      if (!this.isInsidePath(currentUri.toString(), metadataRootUri.toString())) {
        break;
      }

      paths.set(currentUri.toString(), true);

      if (currentPath === rootPath) {
        break;
      }

      currentFsPath = path.dirname(currentFsPath);
    }
  }

  private async syncDirtyMetadataForPaths(targets: string[]): Promise<void> {
    if (!this.view || targets.length === 0) return;

    const patchMap = new Map<string, MetadataPatchItem>();

    const pushPatch = (targetPath: string, isFolder: boolean, previousStatus?: string) => {
      const key = this.normalizeComparePath(targetPath);

      if (!key) return;

      const status = isFolder && previousStatus === 'D' ? 'M' : previousStatus || 'M';

      patchMap.set(key, {
        path: targetPath,
        status,
        diagnostics: this.getDiagnosticsByPath(targetPath, isFolder),
      });
    };

    targets.forEach((target) => {
      pushPatch(target, false);

      const ancestorPaths = new Map<string, boolean>();
      this.addAncestorMetadataPaths(target, ancestorPaths);

      ancestorPaths.forEach((isFolder, ancestorPath) => {
        pushPatch(ancestorPath, isFolder);
      });
    });

    this.getRecentProjects().forEach((project) => {
      if (targets.some((target) => this.isInsidePath(target, project.fsPath))) {
        pushPatch(project.fsPath, true, project.status);
      }
    });

    for (const children of this.loadedDirChildren.values()) {
      children.forEach((child) => {
        const matched = targets.some((target) => {
          return this.normalizeComparePath(target) === this.normalizeComparePath(child.path) || (child.isFolder && this.isInsidePath(target, child.path));
        });

        if (matched) {
          pushPatch(child.path, child.isFolder, child.status);
        }
      });
    }

    const items = Array.from(patchMap.values());

    this.applyMetadataPatches(items);
    this.postMessage({
      type: 'metadataPatch',
      items,
    });
  }

  private async createMetadataPatches(paths: Map<string, boolean>): Promise<MetadataPatchItem[]> {
    const contextCache = new Map<string, Promise<GitMetadataContext>>();
    const entries = Array.from(paths.entries()).map(([targetPath, isFolder], index) => {
      return {
        targetPath,
        isFolder,
        index,
      };
    });
    const results: Array<MetadataPatchItem | undefined> = new Array(entries.length);

    /**
     * 限制 stat 并发，避免老机器在大量可见节点时瞬间打满磁盘。
     * 同一个项目的 Git 上下文用 Promise 去重，只执行一次 rev-parse / status。
     */
    await this.runWithConcurrency(entries, 4, async (entry) => {
      results[entry.index] = await this.createMetadataPatch(entry.targetPath, entry.isFolder, contextCache);
    });

    return results.filter((item): item is MetadataPatchItem => Boolean(item));
  }

  private async createMetadataPatch(targetPath: string, isFolder: boolean, contextCache: Map<string, Promise<GitMetadataContext>>): Promise<MetadataPatchItem> {
    const uri = this.toUri(targetPath);
    let status: string | undefined;

    if (uri?.scheme === 'file') {
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        const actualIsFolder = (stat.type & vscode.FileType.Directory) !== 0;
        const metadataRootUri = this.getMetadataRootUri(targetPath) || (actualIsFolder ? uri : vscode.Uri.file(path.dirname(uri.fsPath)));
        const contextKey = metadataRootUri.fsPath;
        let contextTask = contextCache.get(contextKey);

        if (!contextTask) {
          contextTask = this.getGitMetadataContext(metadataRootUri.fsPath);
          contextCache.set(contextKey, contextTask);
        }

        const context = await contextTask;

        if (context.gitRoot) {
          const relativePath = path.relative(context.gitRoot, uri.fsPath).replace(/\\/g, '/');

          status = relativePath ? this.getChildGitStatus(relativePath, actualIsFolder, context.statusMap) : this.pickFolderStatus(Array.from(context.statusMap.values()));
        }

        isFolder = actualIsFolder;
      } catch {
        // 文件删除后由结构刷新移除节点。
      }
    }

    return {
      path: targetPath,
      status,
      diagnostics: this.getDiagnosticsByPath(targetPath, isFolder),
    };
  }

  private applyMetadataPatches(items: MetadataPatchItem[]): void {
    const patchMap = new Map(items.map((item) => [this.normalizeComparePath(item.path), item]));

    for (const [dirPath, children] of this.loadedDirChildren) {
      let changed = false;

      const nextChildren = children.map((child) => {
        const patch = patchMap.get(this.normalizeComparePath(child.path));

        if (!patch) return child;

        changed = true;

        return {
          ...child,
          status: patch.status,
          diagnostics: patch.diagnostics,
        };
      });

      if (changed) {
        this.loadedDirChildren.set(dirPath, nextChildren);
      }
    }

    for (const [cacheKey, cached] of this.directoryCache) {
      let changed = false;
      const nextChildren = cached.children.map((child) => {
        const patch = patchMap.get(this.normalizeComparePath(child.path));

        if (!patch) return child;

        changed = true;

        return {
          ...child,
          status: patch.status,
          diagnostics: patch.diagnostics,
        };
      });

      if (changed) {
        this.directoryCache.set(cacheKey, {
          ...cached,
          children: nextChildren,
        });
      }
    }
  }

  private resolveMetadataTargetPath(value: string | vscode.Uri): string {
    const rawValue = typeof value === 'string' ? value : value.toString();

    if (!rawValue) return '';

    try {
      const uri = typeof value === 'string' ? (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(rawValue) ? vscode.Uri.parse(rawValue) : vscode.Uri.file(rawValue)) : value;

      if (uri.scheme === 'quickops-ro') {
        const target = new URLSearchParams(uri.query).get('target');

        return target ? vscode.Uri.parse(target).toString() : '';
      }

      return uri.scheme === 'file' ? uri.toString() : '';
    } catch {
      return '';
    }
  }

  private getDiagnosticsByPath(targetPath: string, isFolder: boolean): DiagnosticSummary {
    const uri = this.toUri(targetPath);

    if (!uri || uri.scheme !== 'file') {
      return {
        errors: 0,
        warnings: 0,
      };
    }

    if (!isFolder) {
      return this.getDiagnostics(uri);
    }

    const normalizedFolder = this.normalizeComparePath(uri.toString());
    let errors = 0;
    let warnings = 0;

    vscode.languages.getDiagnostics().forEach(([diagnosticUri, list]) => {
      if (!this.isInsidePath(diagnosticUri.toString(), normalizedFolder)) {
        return;
      }

      list.forEach((item) => {
        if (item.severity === vscode.DiagnosticSeverity.Error) {
          errors++;
        }

        if (item.severity === vscode.DiagnosticSeverity.Warning) {
          warnings++;
        }
      });
    });

    return {
      errors,
      warnings,
    };
  }

  private getMetadataRootUri(targetPath: string): vscode.Uri | undefined {
    const project = this.getRecentProjects().find((item) => {
      return this.isInsidePath(targetPath, item.fsPath);
    });

    if (project) {
      const uri = this.toUri(project.fsPath);

      if (uri?.scheme === 'file') return uri;
    }

    const workspaceFolder = vscode.workspace.workspaceFolders?.find((folder) => {
      return this.isInsidePath(targetPath, folder.uri.toString());
    });

    return workspaceFolder?.uri;
  }

  private getFocusLockPayload(
    currentUriStr: string,
    currentName: string,
  ): {
    enabled: boolean;
    active: boolean;
    fsPath?: string;
    name?: string;
  } {
    const lockState = this.extensionContextProvider.getContext().workspaceState.get<FocusLockState>(this.focusLockStateKey);

    if (!lockState?.enabled || !currentUriStr) {
      return {
        enabled: false,
        active: false,
      };
    }

    const lockPath = String(lockState.fsPath || currentUriStr).trim();
    const active = this.normalizeComparePath(lockPath) === this.normalizeComparePath(currentUriStr);

    return {
      enabled: true,
      active,
      fsPath: lockPath,
      name: lockState.name || currentName,
    };
  }

  private async switchRemoteBranch(fsPath: string): Promise<void> {
    const project = this.findProjectByPath(fsPath);

    if (!project) return;

    try {
      const branches = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `正在查询 ${project.customName || project.name} 的远程分支...`,
          cancellable: false,
        },
        async () => {
          return this.recentProjectsService.getRemoteBranches(project);
        },
      );

      if (branches.length === 0) {
        vscode.window.showInformationMessage('未能查找到任何远程分支。');
        return;
      }

      const selected = await vscode.window.showQuickPick(
        branches.map((branch) => ({
          label: `$(git-branch) ${branch}`,
          branch,
        })),
        {
          placeHolder: '请选择要切换的远程分支',
        },
      );

      if (!selected) return;

      const choice = await vscode.window.showInformationMessage(
        `已选中分支 [ ${selected.branch} ]，请选择后续操作：`,
        { modal: true },
        '在当前窗口打开',
        '在新窗口打开',
        '仅切换标签不打开',
      );

      if (!choice) return;

      await this.recentProjectsService.updateProject(fsPath, {
        branch: selected.branch,
      });

      this.postMessage({
        type: 'updateBranchTag',
        fsPath,
        branch: selected.branch,
      });

      this.refresh(false);
      this.postMessage({
        type: 'refreshExpandedDirs',
        forceRefresh: true,
        activePath: this.currentActivePath || '',
        lastOpenedPath: this.currentActivePath || '',
        activeFilePath: this.currentActivePath || '',
      });

      if (choice !== '仅切换标签不打开') {
        await this.openProject(fsPath, choice === '在新窗口打开');
      }
    } catch (error) {
      vscode.window.showErrorMessage(`获取分支失败：${this.toErrorMessage(error)}`);
    }
  }

  private getReadOnlyUri(fsPath: string, projectName: string): vscode.Uri | undefined {
    const originalUri = this.toUri(fsPath);

    if (!originalUri) return undefined;

    const fileName = originalUri.path.split(/[\\/]/).pop() || 'unknown';

    return vscode.Uri.from({
      scheme: 'quickops-ro',
      path: `/${projectName}: ${fileName}`,
      query: `target=${encodeURIComponent(originalUri.toString())}`,
    });
  }

  private async openFileReadOnly(fsPath: string, projectName: string, viewColumn = vscode.ViewColumn.Active, preview = true): Promise<void> {
    if (this.isDocFile(fsPath)) {
      await this.openDocPanel(fsPath, projectName, viewColumn);
      return;
    }

    const readOnlyUri = this.getReadOnlyUri(fsPath, projectName);

    if (!readOnlyUri) return;

    try {
      const document = await vscode.workspace.openTextDocument(readOnlyUri);

      await vscode.window.showTextDocument(document, {
        preview,
        viewColumn,
      });
    } catch (error) {
      vscode.window.showErrorMessage(`无法打开该文件预览：${this.toErrorMessage(error)}`);
    }
  }

  /**
   * @description 获取 Recent Projects 预览面板的 Workflow key
   *
   * 增加模块前缀，避免和 FileNavigation 等模块中相同文件路径的
   * WebviewPanel 发生 key 冲突。
   */
  private getPreviewWorkflowKey(panelKey: string): string {
    return `recent-projects:${panelKey}`;
  }

  private async closeExistingPreviews(fsPath: string): Promise<void> {
    const workflowKey = this.getPreviewWorkflowKey(fsPath);
    const panel = this.activePanels.get(fsPath);

    if (this.webviewWorkflow.hasPanel(workflowKey)) {
      await this.webviewWorkflow.disposePanel(workflowKey);
    } else if (panel) {
      panel.dispose();
    }

    this.activePanels.delete(fsPath);

    const tabsToClose: vscode.Tab[] = [];

    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        if (tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath === fsPath) {
          tabsToClose.push(tab);
        }
      }
    }

    if (tabsToClose.length > 0) {
      await vscode.window.tabGroups.close(tabsToClose);
    }
  }

  private async openVditorPanel(fsPath: string, projectName: string, type: 'read' | 'edit'): Promise<void> {
    try {
      const uri = this.toUri(fsPath);

      if (!uri) return;

      const context = this.extensionContextProvider.getContext();
      const fileName = path.basename(uri.path);
      const panelKey = uri.scheme === 'file' ? uri.fsPath : uri.toString();
      const workflowKey = this.getPreviewWorkflowKey(panelKey);

      await this.closeExistingPreviews(panelKey);

      const contentBytes = await vscode.workspace.fs.readFile(uri);
      const content = Buffer.from(contentBytes).toString('utf8');
      const mdDir = path.dirname(uri.fsPath);
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';

      let markdownResult: Awaited<ReturnType<MarkdownWorkflow['setupMarkdown']>> | undefined;

      const panel = await this.webviewWorkflow.createWebview<Record<string, any>>({
        key: workflowKey,
        viewType: 'vditorPreviewReact',
        title: `${projectName}: ${fileName}`,
        column: vscode.ViewColumn.Active,
        iconPath: vscode.Uri.joinPath(context.extensionUri, 'resources', 'favicon', 'markdown.svg'),
        options: {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [context.extensionUri, vscode.Uri.file(mdDir), ...(workspaceRoot ? [vscode.Uri.file(workspaceRoot)] : [])],
        },
        htmlFactory: async (webview) => {
          markdownResult = await this.markdownWorkflow.setupMarkdown({
            content,
            fsPath: uri.fsPath,
            workspaceRoot,
            webview,
          });

          this.markdownImageAssets.set(panelKey, markdownResult.assets);

          return this.reactWebviewHtmlWorkflow.createReactWebviewHtml({
            extensionUri: context.extensionUri,
            webview,
            routeName: `/Vditor?type=${type}`,
          });
        },
        onDidReceiveMessage: async (message, currentPanel) => {
          if (message.command === 'webviewLoaded') {
            if (!markdownResult) return;

            await currentPanel.webview.postMessage({
              type: 'initVditorData',
              content: markdownResult.content,
              mode: type,
              fsPath,
            });

            return;
          }

          if (message.command === 'saveMarkdown' && type === 'edit') {
            const assets = this.markdownImageAssets.get(panelKey) || {};

            const saveContent = await this.markdownWorkflow.restoreMarkdown({
              content: message.content || '',
              assets,
            });

            await vscode.workspace.fs.writeFile(uri, Buffer.from(saveContent, 'utf8'));

            return;
          }

          if (message.command === 'openExternal' && message.url) {
            await vscode.env.openExternal(vscode.Uri.parse(message.url));

            return;
          }

          if (message.command === 'copyToClipboard' && message.text) {
            await vscode.env.clipboard.writeText(String(message.text));
          }
        },
        onDidDispose: () => {
          if (this.activePanels.get(panelKey) === panel) {
            this.activePanels.delete(panelKey);
          }

          this.markdownImageAssets.delete(panelKey);
        },
      });

      this.activePanels.set(panelKey, panel);
      this.bindPreviewPanel(panel, fsPath);
    } catch (error) {
      vscode.window.showErrorMessage(`无法读取文件进行 Vditor 预览：${this.toErrorMessage(error)}`);
    }
  }

  private async openExcelPanel(fsPath: string, projectName: string, viewColumn: vscode.ViewColumn): Promise<void> {
    try {
      const uri = this.toUri(fsPath);

      if (!uri) return;

      const context = this.extensionContextProvider.getContext();
      const fileName = path.basename(uri.path);
      const panelKey = uri.scheme === 'file' ? uri.fsPath : uri.toString();
      const workflowKey = this.getPreviewWorkflowKey(panelKey);

      await this.closeExistingPreviews(panelKey);

      const contentBytes = await vscode.workspace.fs.readFile(uri);
      const contentBase64 = Buffer.from(contentBytes).toString('base64');

      const panel = await this.webviewWorkflow.createWebview<Record<string, any>>({
        key: workflowKey,
        viewType: 'excelPreviewReact',
        title: `${projectName}: ${fileName}`,
        column: viewColumn,
        iconPath: vscode.Uri.joinPath(context.extensionUri, 'resources', 'favicon', 'table.svg'),
        options: {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [context.extensionUri],
        },
        htmlFactory: (webview) => {
          return this.reactWebviewHtmlWorkflow.createReactWebviewHtml({
            extensionUri: context.extensionUri,
            webview,
            routeName: '/xls?type=read',
          });
        },
        onDidReceiveMessage: async (message, currentPanel) => {
          if (message.command !== 'webviewLoaded') return;

          await currentPanel.webview.postMessage({
            type: 'initExcelData',
            fsPath,
            fileName,
            contentBase64,
          });
        },
        onDidDispose: () => {
          if (this.activePanels.get(panelKey) === panel) {
            this.activePanels.delete(panelKey);
          }
        },
      });

      this.activePanels.set(panelKey, panel);
      this.bindPreviewPanel(panel, fsPath);
    } catch (error) {
      vscode.window.showErrorMessage(`无法读取文件进行 Excel 预览：${this.toErrorMessage(error)}`);
    }
  }

  private async openPdfPanel(fsPath: string, projectName: string, viewColumn: vscode.ViewColumn): Promise<void> {
    try {
      const uri = this.toUri(fsPath);

      if (!uri) return;

      const context = this.extensionContextProvider.getContext();
      const fileName = path.basename(uri.path);
      const panelKey = uri.scheme === 'file' ? uri.fsPath : uri.toString();
      const workflowKey = this.getPreviewWorkflowKey(panelKey);

      await this.closeExistingPreviews(panelKey);

      const panel = await this.webviewWorkflow.createWebview<Record<string, any>>({
        key: workflowKey,
        viewType: 'pdfPreviewReact',
        title: `${projectName}: ${fileName}`,
        column: viewColumn,
        iconPath: vscode.Uri.joinPath(context.extensionUri, 'resources', 'favicon', 'pdf.svg'),
        options: {
          enableScripts: true,
          localResourceRoots: [context.extensionUri],
        },
        htmlFactory: (webview) => {
          return this.reactWebviewHtmlWorkflow.createReactWebviewHtml({
            extensionUri: context.extensionUri,
            webview,
            routeName: '/pdf?type=read',
          });
        },
        onDidReceiveMessage: async (message, currentPanel) => {
          if (message.command !== 'webviewLoaded') return;

          const contentBytes = await vscode.workspace.fs.readFile(uri);

          await currentPanel.webview.postMessage({
            type: 'initPdfData',
            contentBase64: Buffer.from(contentBytes).toString('base64'),
          });
        },
        onDidDispose: () => {
          if (this.activePanels.get(panelKey) === panel) {
            this.activePanels.delete(panelKey);
          }
        },
      });

      this.activePanels.set(panelKey, panel);
      this.bindPreviewPanel(panel, fsPath);
    } catch (error) {
      vscode.window.showErrorMessage(`无法读取文件进行 PDF 预览：${this.toErrorMessage(error)}`);
    }
  }

  private async openDocPanel(fsPath: string, projectName: string, viewColumn: vscode.ViewColumn): Promise<void> {
    try {
      const uri = this.toUri(fsPath);

      if (!uri) return;

      const context = this.extensionContextProvider.getContext();
      const fileName = path.basename(uri.path);
      const extension = path.extname(uri.fsPath || uri.path).toLowerCase();
      const panelKey = uri.scheme === 'file' ? uri.fsPath : uri.toString();
      const workflowKey = this.getPreviewWorkflowKey(panelKey);

      await this.closeExistingPreviews(panelKey);

      const panel = await this.webviewWorkflow.createWebview<Record<string, any>>({
        key: workflowKey,
        viewType: 'docPreviewReact',
        title: `${projectName}: ${fileName}`,
        column: viewColumn,
        iconPath: vscode.Uri.joinPath(context.extensionUri, 'resources', 'favicon', 'word.svg'),
        options: {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [context.extensionUri],
        },
        htmlFactory: (webview) => {
          return this.reactWebviewHtmlWorkflow.createReactWebviewHtml({
            extensionUri: context.extensionUri,
            webview,
            routeName: '/doc?type=read',
          });
        },
        onDidReceiveMessage: async (message, currentPanel) => {
          if (message.command !== 'webviewLoaded') return;

          if (extension === '.doc') {
            await currentPanel.webview.postMessage({
              type: 'initDocError',
              message: '当前预览器暂不支持旧版 .doc 格式，请转换为 .docx 后再预览。',
            });

            return;
          }

          try {
            const contentBytes = await vscode.workspace.fs.readFile(uri);

            await currentPanel.webview.postMessage({
              type: 'initDocData',
              fsPath,
              fileName,
              extension,
              contentBase64: Buffer.from(contentBytes).toString('base64'),
            });
          } catch (error) {
            await currentPanel.webview.postMessage({
              type: 'initDocError',
              message: this.toErrorMessage(error),
            });
          }
        },
        onDidDispose: () => {
          if (this.activePanels.get(panelKey) === panel) {
            this.activePanels.delete(panelKey);
          }
        },
      });

      this.activePanels.set(panelKey, panel);
      this.bindPreviewPanel(panel, fsPath);
    } catch (error) {
      vscode.window.showErrorMessage(`无法读取文件进行 Word 预览：${this.toErrorMessage(error)}`);
    }
  }

  private async openHtmlPreviewPanel(fsPath: string, projectName: string, viewColumn: vscode.ViewColumn): Promise<void> {
    try {
      const uri = this.toUri(fsPath);

      if (!uri) return;

      const context = this.extensionContextProvider.getContext();
      const fileName = path.basename(uri.path);
      const panelKey = uri.scheme === 'file' ? uri.fsPath : uri.toString();
      const workflowKey = this.getPreviewWorkflowKey(panelKey);
      const localRoots = [context.extensionUri];

      if (uri.scheme === 'file') {
        localRoots.push(vscode.Uri.file(path.dirname(uri.fsPath)));
      }

      await this.closeExistingPreviews(panelKey);

      const panel = await this.webviewWorkflow.createWebview<Record<string, any>>({
        key: workflowKey,
        viewType: 'htmlPreviewReact',
        title: `${projectName}: ${fileName}`,
        column: viewColumn,
        iconPath: vscode.Uri.joinPath(context.extensionUri, 'resources', 'favicon', 'html.svg'),
        options: {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: localRoots,
        },
        htmlFactory: (webview) => {
          return this.reactWebviewHtmlWorkflow.createReactWebviewHtml({
            extensionUri: context.extensionUri,
            webview,
            routeName: '/html-preview',
          });
        },
        onDidReceiveMessage: async (message, currentPanel) => {
          if (message.command === 'webviewLoaded') {
            await currentPanel.webview.postMessage({
              type: 'initHtmlPreviewPath',
              fsPath,
            });
          }

          if (message.type === 'loadLocalHtmlFile') {
            const targetPath = message.fsPath || fsPath;
            const targetUri = this.toUri(targetPath);

            if (!targetUri) return;

            try {
              const contentBytes = await vscode.workspace.fs.readFile(targetUri);

              await currentPanel.webview.postMessage({
                type: 'initHtmlData',
                fsPath: targetPath,
                content: Buffer.from(contentBytes).toString('utf8'),
              });
            } catch (error) {
              await currentPanel.webview.postMessage({
                type: 'initLocalFileError',
                fsPath: targetPath,
                message: this.toErrorMessage(error),
              });
            }
          }

          if (message.command === 'openExternal' && message.url) {
            await vscode.env.openExternal(vscode.Uri.parse(message.url));
          }
        },
        onDidDispose: () => {
          if (this.activePanels.get(panelKey) === panel) {
            this.activePanels.delete(panelKey);
          }
        },
      });

      this.activePanels.set(panelKey, panel);
      this.bindPreviewPanel(panel, fsPath);
    } catch (error) {
      vscode.window.showErrorMessage(`无法打开 HTML 预览：${this.toErrorMessage(error)}`);
    }
  }

  /**
   * @description 绑定预览面板激活状态
   *
   * 面板销毁统一交给 WebviewWorkflow 的 onDidDispose 处理。
   */
  private bindPreviewPanel(panel: vscode.WebviewPanel, fsPath: string): void {
    panel.onDidChangeViewState(({ webviewPanel }) => {
      if (webviewPanel.active) {
        this.setActivePath(fsPath);
      }
    });
  }

  private async handleOpenWith(fsPath: string, projectName: string): Promise<void> {
    const uri = this.toUri(fsPath);

    if (!uri) return;

    const extension = path.extname(uri.fsPath || uri.path).toLowerCase();
    const isDoc = extension === '.docx' || extension === '.doc';
    const isSvg = extension === '.svg';
    const isSvga = extension === '.svga';
    const textOption: vscode.QuickPickItem = {
      label: '$(code) 文本编辑器',
      description: '以纯文本代码形式打开',
    };
    const previewOption: vscode.QuickPickItem = {
      label: '$(preview) 解析编辑器',
      description: isDoc ? '预览 Word 文档' : isSvg ? '使用 VS Code 内置图像预览' : '渲染并预览页面 / 图像',
    };
    const selected = await vscode.window.showQuickPick(isDoc || isSvg || isSvga ? [previewOption, textOption] : [textOption, previewOption], {
      placeHolder: `选择 ${path.basename(uri.path)} 的打开方式...`,
    });

    if (!selected) return;

    await this.closeExistingPreviews(uri.scheme === 'file' ? uri.fsPath : uri.toString());

    if (selected.label.includes('文本编辑器')) {
      await this.openFile(fsPath, false, false);
      return;
    }

    if (isDoc) {
      await this.openDocPanel(fsPath, projectName, vscode.ViewColumn.Active);
      return;
    }

    if (isSvg) {
      await vscode.commands.executeCommand('vscode.openWith', uri, 'imagePreview.previewEditor', {
        viewColumn: vscode.ViewColumn.Active,
        preview: false,
      });
      return;
    }

    await this.openHtmlPreviewPanel(fsPath, projectName, vscode.ViewColumn.Active);
  }

  private async copyFileEntity(fsPath: string): Promise<void> {
    try {
      const uri = this.toUri(fsPath);

      if (!uri || uri.scheme !== 'file') {
        vscode.window.showWarningMessage('当前只支持复制本地文件。');
        return;
      }

      const stat = await vscode.workspace.fs.stat(uri);

      if ((stat.type & vscode.FileType.Directory) !== 0) {
        vscode.window.showWarningMessage('当前只支持复制文件。');
        return;
      }

      this.copiedFileUri = uri;

      this.postMessage({
        type: 'copyFileEntityResult',
        fsPath: uri.toString(),
        name: path.basename(uri.fsPath),
      });

      vscode.window.showInformationMessage(`已复制 ${path.basename(uri.fsPath)}，请在目标文件夹右键选择“粘贴”。`);
    } catch (error) {
      vscode.window.showErrorMessage(`复制文件失败：${this.toErrorMessage(error)}`);
    }
  }

  private async copyEntityPath(fsPath: string, pathType: 'absolute' | 'relative'): Promise<void> {
    const uri = this.toUri(fsPath);

    if (!uri) return;

    if (pathType === 'absolute') {
      await vscode.env.clipboard.writeText(uri.scheme === 'file' ? uri.fsPath : uri.path);
      return;
    }

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    const projectRootUri = workspaceFolder?.uri || this.getProjectRootUriForPath(uri);
    let relativePath = '';

    if (workspaceFolder) {
      relativePath = vscode.workspace.asRelativePath(uri, false).replace(/\\/g, '/');
    } else if (projectRootUri) {
      relativePath = uri.scheme === 'file' ? path.relative(projectRootUri.fsPath, uri.fsPath).replace(/\\/g, '/') : path.posix.relative(projectRootUri.path, uri.path);
    }

    await vscode.env.clipboard.writeText(relativePath || (projectRootUri ? '.' : path.basename(uri.path)));
  }

  private getProjectRootUriForPath(targetUri: vscode.Uri): vscode.Uri | undefined {
    const candidateUris = [
      ...(vscode.workspace.workspaceFolders || []).map((folder) => folder.uri),
      ...this.getRecentProjects()
        .map((project) => this.toUri(project.fsPath))
        .filter((uri): uri is vscode.Uri => !!uri),
    ];
    const seenUris = new Set<string>();

    return candidateUris
      .filter((candidateUri) => {
        const key = candidateUri.toString();

        if (seenUris.has(key)) return false;

        seenUris.add(key);

        return candidateUri.scheme === targetUri.scheme && candidateUri.authority === targetUri.authority && this.isInsidePath(targetUri.toString(), candidateUri.toString());
      })
      .sort((leftUri, rightUri) => this.normalizeComparePath(rightUri.toString()).length - this.normalizeComparePath(leftUri.toString()).length)[0];
  }

  private async pasteFileEntity(targetFolderPath: string): Promise<void> {
    const sourceUri = this.copiedFileUri;

    if (!sourceUri) {
      vscode.window.showWarningMessage('请先复制一个文件。');
      return;
    }

    const targetFolderUri = this.toWritableLocalFolderUri(targetFolderPath);

    if (!targetFolderUri) return;

    try {
      const sourceStat = await vscode.workspace.fs.stat(sourceUri);
      const targetFolderStat = await vscode.workspace.fs.stat(targetFolderUri);

      if ((sourceStat.type & vscode.FileType.Directory) !== 0) {
        vscode.window.showWarningMessage('当前只支持粘贴文件。');
        return;
      }

      if ((targetFolderStat.type & vscode.FileType.Directory) === 0) {
        vscode.window.showWarningMessage('只能粘贴到文件夹中。');
        return;
      }

      const { targetUri, fileName } = await this.getAvailablePastedFileUri(sourceUri, targetFolderUri);

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `正在粘贴 ${fileName}...`,
          cancellable: false,
        },
        async () => {
          await vscode.workspace.fs.copy(sourceUri, targetUri, {
            overwrite: false,
          });
        },
      );

      this.postMessage({
        type: 'pasteFileEntityResult',
        fsPath: targetUri.toString(),
        targetFolderPath: targetFolderUri.toString(),
        name: fileName,
      });

      vscode.window.showInformationMessage(`文件已粘贴为：${fileName}`);
      this.refreshTreeAfterFileChange();
    } catch (error) {
      if (!(await this.pathExists(sourceUri))) {
        this.copiedFileUri = undefined;
        this.postMessage({
          type: 'copyFileEntityResult',
          fsPath: '',
        });
        vscode.window.showWarningMessage('复制的源文件已不存在，请重新复制。');
        return;
      }

      vscode.window.showErrorMessage(`粘贴文件失败：${this.toErrorMessage(error)}`);
    }
  }

  private async getAvailablePastedFileUri(sourceUri: vscode.Uri, targetFolderUri: vscode.Uri): Promise<{ targetUri: vscode.Uri; fileName: string }> {
    const sourceName = path.basename(sourceUri.fsPath);
    const parsedName = path.parse(sourceName);
    let counter = 0;
    let fileName = sourceName;
    let targetUri = vscode.Uri.joinPath(targetFolderUri, fileName);

    while ((await this.hasExactChildName(targetFolderUri, fileName)) || (await this.pathExists(targetUri))) {
      counter++;
      fileName = counter === 1 ? `${parsedName.name} copy${parsedName.ext}` : `${parsedName.name} copy ${counter}${parsedName.ext}`;
      targetUri = vscode.Uri.joinPath(targetFolderUri, fileName);
    }

    return {
      targetUri,
      fileName,
    };
  }

  private async openFileAtLine(fsPath: string, line: number, projectName: string, isActiveProject: boolean): Promise<void> {
    const uri = isActiveProject ? this.toUri(fsPath) : this.getReadOnlyUri(fsPath, projectName);

    if (!uri) return;

    try {
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document, {
        preview: true,
      });
      const position = new vscode.Position(Math.max(0, line - 1), 0);

      editor.selection = new vscode.Selection(position, position);

      const isVisible = editor.visibleRanges.some((range) => range.start.line <= position.line && position.line <= range.end.line);

      if (!isVisible) {
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
      }

      const highlightDecoration = vscode.window.createTextEditorDecorationType({
        backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
        isWholeLine: true,
      });

      editor.setDecorations(highlightDecoration, [new vscode.Range(position, position)]);

      setTimeout(() => {
        highlightDecoration.dispose();
      }, 1000);
    } catch (error) {
      vscode.window.showErrorMessage(`打开文件失败：${this.toErrorMessage(error)}`);
    }
  }

  private isDocFile(fsPath: string): boolean {
    const extension = path.extname(fsPath).toLowerCase();

    return extension === '.docx' || extension === '.doc';
  }

  /**
   * @description 创建 RecentProjects“与旧代码对比”使用的虚拟文档 URI。
   *
   * 除虚拟内容 `key` 外，同时写入 Git 仓库根目录和相对文件路径，使 Git Push
   * 成功后能够准确找到并关闭该文件的 Diff 标签页。元数据直接保存在 URI 查询参数中，
   * 不会改变 GitVirtualContentProvider 通过 `key` 获取文本内容的现有逻辑。
   *
   * @param label 虚拟文档显示目录，例如“旧代码”或“当前代码”。
   * @param fileName 文件显示名称。
   * @param key GitVirtualContentProvider 中对应的虚拟内容键。
   * @param cwd 文件所属 Git 仓库根目录。
   * @param file 文件相对于 Git 仓库根目录的路径。
   */
  private createGitVirtualUri(label: string, fileName: string, key: string, cwd?: string, file?: string): vscode.Uri {
    const query = new URLSearchParams({ key });

    if (cwd && file) {
      query.set('cwd', cwd);
      query.set('file', file.replace(/\\/g, '/'));
      query.set('diffKind', 'recent-projects-old-code');
    }

    return vscode.Uri.from({
      scheme: 'quickops-git-virtual',
      path: `/${label}/${fileName}`,
      query: query.toString(),
    });
  }

  private getRequestId(message: RecentProjectsWebviewMessage & Record<string, any>): WebviewRequestId | undefined {
    const requestId = message.requestId;

    if (typeof requestId === 'string' || typeof requestId === 'number') {
      return requestId;
    }

    return undefined;
  }

  private findProjectByPath(fsPath: string): RecentProjectItem | undefined {
    const normalizedPath = this.normalizeProjectPath(fsPath);

    return this.getRecentProjects().find((project) => {
      return this.normalizeProjectPath(project.fsPath) === normalizedPath;
    });
  }

  private resolveProjectAddress(value: string):
    | {
        fsPath: string;
        platform: any;
        customDomain?: string;
        name?: string;
        defaultName: string;
      }
    | undefined {
    if (!value.trim()) return undefined;

    const trimmedValue = value.trim();

    if (/^(https?:\/\/|git@|vscode-vfs:\/\/)/i.test(trimmedValue) || /^([^/]+\/[^/]+)$/.test(trimmedValue)) {
      const parsed = this.parseRemoteUrlInput(trimmedValue);

      if (!parsed) return undefined;

      return {
        fsPath: parsed.targetUriStr,
        platform: parsed.platform,
        customDomain: parsed.customDomain,
        defaultName: parsed.repoFullName.split('/').pop() || parsed.repoFullName,
      };
    }

    const uri = vscode.Uri.file(trimmedValue);

    return {
      fsPath: uri.toString(),
      platform: 'local',
      defaultName: path.basename(uri.fsPath) || '本地项目',
    };
  }

  private getMessagePath(message: Record<string, any>): string {
    return message.fsPath || message.path || message.uri || message.targetPath || message.filePath || '';
  }

  private toUri(value: string): vscode.Uri | undefined {
    return this.recentProjectsService.toUri(value);
  }

  private normalizeProjectPath(value: string): string {
    return this.recentProjectsService.normalizeProjectPath(value);
  }

  private normalizeComparePath(value: string): string {
    if (!value) return '';

    let targetValue = value;

    if (targetValue.startsWith('quickops-ro:')) {
      const match = targetValue.match(/target=([^&]+)/);

      if (match) {
        targetValue = decodeURIComponent(match[1]);
      }
    }

    try {
      const uri = targetValue.includes('://') || targetValue.startsWith('file:') ? vscode.Uri.parse(targetValue) : vscode.Uri.file(targetValue);

      if (uri.scheme === 'file') {
        return uri.fsPath.replace(/\\/g, '/').replace(/\/+$/, '');
      }

      return uri.toString().split('?')[0].replace(/\\/g, '/').replace(/\/+$/, '');
    } catch {
      return targetValue.split('?')[0].replace(/\\/g, '/').replace(/\/+$/, '');
    }
  }

  private isInsidePath(child: string, parent: string): boolean {
    const childBase = this.normalizeComparePath(child);
    const parentBase = this.normalizeComparePath(parent);

    if (!childBase || !parentBase) return false;

    const normalizedParent = parentBase.endsWith('/') ? parentBase : `${parentBase}/`;

    return childBase === parentBase || childBase.startsWith(normalizedParent);
  }

  private toWritableLocalFolderUri(value: string): vscode.Uri | undefined {
    const uri = this.toUri(value);

    if (!uri || uri.scheme !== 'file') {
      vscode.window.showWarningMessage('当前只支持在本地文件夹中新建文件或文件夹。');
      return undefined;
    }

    return uri;
  }

  private normalizeEntityName(name: string): string {
    const value = name.trim().replace(/\\/g, '/');

    if (!value) {
      vscode.window.showWarningMessage('名称不能为空');
      return '';
    }

    if (value.startsWith('/') || value.endsWith('/')) {
      vscode.window.showWarningMessage('名称不能以 / 开头或结尾。');
      return '';
    }

    const parts = value.split('/').map((item) => item.trim());

    if (parts.some((item) => !item || item === '.' || item === '..')) {
      vscode.window.showWarningMessage('名称中不能包含空路径、. 或 ..。');
      return '';
    }

    const invalidPart = parts.find((item) => /[<>:"|?*]/.test(item));

    if (invalidPart) {
      vscode.window.showWarningMessage(`名称包含非法字符: ${invalidPart}`);
      return '';
    }

    return value;
  }

  private toPathParts(value: string): string[] {
    return value.replace(/\\/g, '/').split('/').filter(Boolean);
  }

  private async hasExactChildName(parentUri: vscode.Uri, childName: string, ignoredName?: string): Promise<boolean> {
    try {
      const entries = await vscode.workspace.fs.readDirectory(parentUri);

      return entries.some(([name]) => {
        return name === childName && name !== ignoredName;
      });
    } catch {
      return false;
    }
  }

  private async confirmAndRemoveNameConflict(targetUri: vscode.Uri, actionLabel: string): Promise<boolean> {
    const targetName = path.basename(targetUri.fsPath);
    let targetType = '项目';

    try {
      const stat = await vscode.workspace.fs.stat(targetUri);

      targetType = (stat.type & vscode.FileType.Directory) !== 0 ? '文件夹' : '文件';
    } catch {
      // 目标可能在弹窗前被其他操作移除，仍按通用项目处理。
    }

    const picked = await vscode.window.showWarningMessage(
      `目标位置已存在同名${targetType}“${targetName}”，确认覆盖后才能继续${actionLabel}。`,
      {
        modal: true,
        detail: `确认后，现有${targetType}会移到废纸篓。`,
      },
      '确认覆盖',
    );

    if (picked !== '确认覆盖') return false;

    try {
      await vscode.workspace.fs.delete(targetUri, {
        recursive: true,
        useTrash: true,
      });
    } catch (error) {
      if (await this.pathExists(targetUri)) throw error;
    }

    return true;
  }

  private async pathExists(uri: vscode.Uri): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(uri);
      return true;
    } catch {
      return false;
    }
  }

  private isFileExistsError(error: any): boolean {
    const code = String(error?.code || '');
    const message = String(error?.message || '');

    return code === 'FileExists' || /(?:file|entry).*exists/i.test(message) || message.includes('FileExists');
  }

  private async writeFileWithoutOverwrite(targetUri: vscode.Uri, content: Uint8Array): Promise<void> {
    const temporaryUri = vscode.Uri.joinPath(vscode.Uri.file(path.dirname(targetUri.fsPath)), `.quick-ops-import-${Date.now()}-${Math.random().toString(16).slice(2)}`);

    await vscode.workspace.fs.writeFile(temporaryUri, content);

    try {
      await vscode.workspace.fs.rename(temporaryUri, targetUri, {
        overwrite: false,
      });
    } catch (error) {
      try {
        await vscode.workspace.fs.delete(temporaryUri, {
          recursive: false,
          useTrash: false,
        });
      } catch {
        // 临时文件可能已经被文件系统清理，无需再次处理。
      }

      throw error;
    }
  }

  private async renameWithCaseHandling(sourceUri: vscode.Uri, targetUri: vscode.Uri): Promise<void> {
    try {
      await vscode.workspace.fs.rename(sourceUri, targetUri, {
        overwrite: false,
      });
      return;
    } catch (error: any) {
      const isFileExists = this.isFileExistsError(error);
      const isSameParent = path.dirname(sourceUri.fsPath) === path.dirname(targetUri.fsPath);
      const isDifferentName = path.basename(sourceUri.fsPath) !== path.basename(targetUri.fsPath);

      if (!isFileExists || !isSameParent || !isDifferentName) {
        throw error;
      }

      const temporaryUri = vscode.Uri.joinPath(vscode.Uri.file(path.dirname(sourceUri.fsPath)), `.quick-ops-rename-${Date.now()}-${Math.random().toString(16).slice(2)}`);

      await vscode.workspace.fs.rename(sourceUri, temporaryUri, {
        overwrite: false,
      });

      try {
        await vscode.workspace.fs.rename(temporaryUri, targetUri, {
          overwrite: false,
        });
      } catch (temporaryRenameError) {
        await vscode.workspace.fs.rename(temporaryUri, sourceUri, {
          overwrite: false,
        });
        throw temporaryRenameError;
      }
    }
  }

  private async ensureParentDirectory(fileUri: vscode.Uri): Promise<void> {
    const parentUri = vscode.Uri.file(path.dirname(fileUri.fsPath));

    await vscode.workspace.fs.createDirectory(parentUri);
  }

  private cancelActiveSearch(): void {
    this.searchRunId++;
  }

  private async runWithConcurrency<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>, isCancelled?: () => boolean): Promise<void> {
    if (items.length === 0) return;

    let nextIndex = 0;
    const workerCount = Math.min(Math.max(1, concurrency), items.length);

    const runWorker = async () => {
      while (nextIndex < items.length && !isCancelled?.()) {
        const currentIndex = nextIndex;

        nextIndex++;
        await worker(items[currentIndex]);
      }
    };

    await Promise.all(
      Array.from({ length: workerCount }, () => {
        return runWorker();
      }),
    );
  }

  private shouldIgnoreName(name: string): boolean {
    return ['.git', '.svn', '.hg', '.DS_Store', 'Thumbs.db'].includes(name);
  }

  private shouldIgnoreSearchEntry(name: string, isFolder: boolean): boolean {
    if (this.shouldIgnoreName(name)) return true;
    if (!isFolder) return false;

    return ['node_modules', 'bower_components', '.yarn', '.pnpm-store', '.next', '.nuxt', '.output', 'coverage', '.cache', '.turbo'].includes(name.toLowerCase());
  }

  private isLikelyBinaryContent(content: Uint8Array): boolean {
    const sampleLength = Math.min(content.length, 8192);

    for (let index = 0; index < sampleLength; index++) {
      if (content[index] === 0) return true;
    }

    return false;
  }

  private countOccurrences(text: string, query: string): number {
    if (!query) return 0;

    const regex = this.tryCreateSearchRegex(query, true);
    if (regex) {
      const matches = text.match(regex);
      return matches ? matches.length : 0;
    }

    let count = 0;
    let fromIndex = 0;

    while (fromIndex < text.length) {
      const matchIndex = text.indexOf(query, fromIndex);

      if (matchIndex === -1) break;

      count++;
      fromIndex = matchIndex + Math.max(1, query.length);
    }

    return count;
  }

  private isBinaryLikeFile(name: string): boolean {
    const ext = path.extname(name).toLowerCase();

    return [
      '.png',
      '.jpg',
      '.jpeg',
      '.gif',
      '.ico',
      '.svg',
      '.webp',
      '.bmp',
      '.pdf',
      '.zip',
      '.tar',
      '.gz',
      '.7z',
      '.rar',
      '.exe',
      '.dll',
      '.so',
      '.dylib',
      '.woff',
      '.woff2',
      '.ttf',
      '.eot',
      '.otf',
      '.mp4',
      '.mp3',
      '.mov',
      '.avi',
      '.xlsx',
      '.xls',
      '.docx',
      '.doc',
      '.pptx',
      '.ppt',
    ].includes(ext);
  }

  private postMessage(message: Record<string, any>): void {
    this.view?.webview.postMessage(message);
  }

  private toErrorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;

    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
}
