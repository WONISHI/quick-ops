import * as vscode from 'vscode';
import type { ReactWebviewHtmlCreateOptions } from '@workflow/react-webview-html/type';

import type { ETIRuntime, ETIRuntimeProvide } from '@core/eti/eti.type';

/**
 * @description React Webview HTML 工作流
 *
 * 用途：
 * - 统一读取 React Webview 构建后的 index.html
 * - 统一转换静态资源路径为 webview 可访问 URI
 * - 统一注入 React 路由变量
 *
 * 注意：
 * - 不使用 Node fs/path 模块
 * - 只使用 vscode.workspace.fs
 * - 独立于 WebviewWorkflow，不负责创建 WebviewPanel
 */
export default class ReactWebviewHtmlWorkflow implements ETIRuntime {
  /**
   * @description ReactWebviewHtmlWorkflow 单例实例
   *
   * 兼容外部多次 new ReactWebviewHtmlWorkflow()
   */
  private static instance: ReactWebviewHtmlWorkflow | null = null;

  public readonly runtimeId = 'reactWebviewHtml';

  private events: Record<string, Function[]> = {};

  constructor() {
    if (ReactWebviewHtmlWorkflow.instance) {
      return ReactWebviewHtmlWorkflow.instance;
    }

    ReactWebviewHtmlWorkflow.instance = this;
  }

  /**
   * @description 注册 Runtime
   *
   * 当前工作流只提供通用方法，不注册插件事件。
   * 保留 provide 是为了兼容 ETI Runtime 统一结构。
   */
  public provide(): ETIRuntimeProvide {
    return {
      runtimeId: this.runtimeId,
      register: [],
    };
  }

  /**
   * @description ETI 注入 Plugin 监听事件
   *
   * 当前工作流暂不使用 events，但保留以符合 Runtime 规范。
   */
  public inject(events: Record<string, Function[]>): void {
    this.events = events;
  }

  /**
   * @description 把 React 页面挂到侧栏 Webview。
   *
   * 打开项目时 VS Code 可能连续 resolve 同一个视图，前一次的 CancellationToken 会被取消。
   * 取消之后再写 webview.html，资源 URI 已经失效，资源管理器和 Git 视图会一起变成白屏。
   */
  public async setWebviewViewHtml(options: {
    webviewView: vscode.WebviewView;
    token?: vscode.CancellationToken;
    extensionUri: vscode.Uri;
    routeName: string;
    isStale?: () => boolean;
  }): Promise<boolean> {
    const { webviewView, token, extensionUri, routeName, isStale } = options;

    if (token?.isCancellationRequested || isStale?.()) {
      return false;
    }

    let html: string;

    try {
      html = await this.createReactWebviewHtml({
        extensionUri,
        webview: webviewView.webview,
        routeName,
      });
    } catch (error) {
      html = this.createFailureHtml(error);
    }

    if (token?.isCancellationRequested || isStale?.()) {
      return false;
    }

    webviewView.webview.html = html;
    return true;
  }

  /**
   * @description 创建 React Webview HTML
   */
  public async createReactWebviewHtml(options: ReactWebviewHtmlCreateOptions): Promise<string> {
    const { extensionUri, webview, routeName, distDir = ['webview-ui', 'dist'], indexFileName = 'index.html' } = options;

    const indexUri = vscode.Uri.joinPath(extensionUri, ...distDir, indexFileName);

    const exists = await this.exists(indexUri);

    if (!exists) {
      return this.createFailureHtml('React UI build not found. Please run npm run build:ui in webview-ui folder');
    }

    let html = await this.readTextFileWithRetry(indexUri);

    html = this.rewriteResourcePaths({
      html,
      extensionUri,
      webview,
      distDir,
    });

    html = this.injectRoute(html, routeName);
    html = this.applyWebviewSecurityPolicy(html, webview);

    return html;
  }

  /**
   * @description 将普通资源路径转换成 Webview 可访问路径
   */
  public toWebviewUri(options: { extensionUri: vscode.Uri; webview: vscode.Webview; relativePath: string; distDir?: string[] }): string {
    const { extensionUri, webview, relativePath, distDir = ['webview-ui', 'dist'] } = options;

    const sanitizedPath = relativePath.startsWith('/') ? relativePath.slice(1) : relativePath;
    const localUri = vscode.Uri.joinPath(extensionUri, ...distDir, sanitizedPath);

    return webview.asWebviewUri(localUri).toString();
  }

  /**
   * @description 判断 Uri 是否存在
   */
  private async exists(uri: vscode.Uri): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(uri);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * @description 读取文本文件
   */
  private async readTextFile(uri: vscode.Uri): Promise<string> {
    const fileBuffer = await vscode.workspace.fs.readFile(uri);

    return new TextDecoder('utf-8').decode(fileBuffer);
  }

  /**
   * 打开工作区的瞬间，扩展目录的文件读取可能短暂失败。
   * 失败就让 resolveWebviewView 抛掉的话，侧栏 HTML 不会被写入，视图保持白屏。
   */
  private async readTextFileWithRetry(uri: vscode.Uri): Promise<string> {
    let lastError: unknown;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.readTextFile(uri);
      } catch (error) {
        lastError = error;

        if (attempt < 2) {
          await new Promise((resolve) => {
            setTimeout(resolve, 120 * (attempt + 1));
          });
        }
      }
    }

    throw lastError;
  }

  /**
   * @description 重写 html 里面的 href/src 路径
   */
  private rewriteResourcePaths(options: { html: string; extensionUri: vscode.Uri; webview: vscode.Webview; distDir: string[] }): string {
    const { html, extensionUri, webview, distDir } = options;

    return html.replace(/(href|src)="([^"]*)"/g, (match, attrName: string, attrValue: string) => {
      if (this.shouldSkipResourceRewrite(attrValue)) {
        return match;
      }

      const webviewUri = this.toWebviewUri({
        extensionUri,
        webview,
        relativePath: attrValue,
        distDir,
      });

      return `${attrName}="${webviewUri}"`;
    });
  }

  /**
   * @description 注入 React Webview 路由，以及启动失败兜底提示
   */
  private injectRoute(html: string, routeName: string): string {
    const scriptInjection = `
<script>
window.__ROUTE__ = ${JSON.stringify(routeName)};
window.__QUICK_OPS_BOOTED__ = false;
window.addEventListener('error', function (event) {
  if (event && event.target && event.target.tagName === 'SCRIPT') {
    window.__QUICK_OPS_BOOT_ERROR__ = '脚本加载失败';
  }
});
window.addEventListener('unhandledrejection', function () {
  window.__QUICK_OPS_BOOT_ERROR__ = window.__QUICK_OPS_BOOT_ERROR__ || '模块初始化失败';
});
setTimeout(function () {
  var root = document.getElementById('root');
  if (!root || root.childNodes.length > 0 || window.__QUICK_OPS_BOOTED__) {
    return;
  }

  root.innerHTML = ''
    + '<div style="padding:16px;color:var(--vscode-foreground);font-family:var(--vscode-font-family);font-size:13px;line-height:1.5;">'
    + '<p style="margin:0 0 8px;">界面未能启动。</p>'
    + '<p style="margin:0;opacity:.75;">请执行“开发人员: 重新加载窗口”，或切换一次侧栏视图后再试。</p>'
    + (window.__QUICK_OPS_BOOT_ERROR__ ? '<p style="margin:8px 0 0;opacity:.75;word-break:break-word;">' + window.__QUICK_OPS_BOOT_ERROR__ + '</p>' : '')
    + '</div>';
}, 4000);
</script>`;

    if (html.includes('</head>')) {
      return html.replace('</head>', `${scriptInjection}\n</head>`);
    }

    return `${scriptInjection}\n${html}`;
  }

  /**
   * 依赖已本地打包，CSP 以扩展资源为主。
   * 仍放行少量 CDN，供 PDF worker / Vditor 资源使用。
   */
  private applyWebviewSecurityPolicy(html: string, webview: vscode.Webview): string {
    const nonce = this.createNonce();
    let securedHtml = html.split('__QUICK_OPS_NONCE__').join(nonce);

    securedHtml = securedHtml.replace(/<script\b([^>]*)>/gi, (match, attrs: string) => {
      if (/\snonce\s*=/.test(attrs)) {
        return match;
      }

      return `<script${attrs} nonce="${nonce}">`;
    });

    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} https: data: blob:`,
      `media-src ${webview.cspSource} https: data: blob:`,
      `font-src ${webview.cspSource} https: data:`,
      `style-src ${webview.cspSource} 'unsafe-inline' https:`,
      `script-src 'nonce-${nonce}' ${webview.cspSource} https://cdn.jsdelivr.net`,
      `connect-src ${webview.cspSource} https: ws: wss:`,
      `worker-src ${webview.cspSource} blob: https://cdn.jsdelivr.net`,
      'frame-src http: https: data: blob:',
    ].join('; ');

    const meta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;

    if (securedHtml.includes('<head>')) {
      return securedHtml.replace('<head>', `<head>${meta}`);
    }

    return `${meta}${securedHtml}`;
  }

  private createNonce(): string {
    return Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  }

  private createFailureHtml(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error || '未知错误');
    const escapedMessage = message.replace(/[&<>"']/g, (char) => {
      switch (char) {
        case '&':
          return '&amp;';
        case '<':
          return '&lt;';
        case '>':
          return '&gt;';
        case '"':
          return '&quot;';
        default:
          return '&#39;';
      }
    });

    return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
  </head>
  <body style="margin:0;padding:16px;color:var(--vscode-foreground);background:var(--vscode-editor-background);font-family:var(--vscode-font-family);font-size:13px;">
    <p>界面加载失败，请重新打开该视图或重载窗口。</p>
    <p style="opacity:.75;word-break:break-word;">${escapedMessage}</p>
  </body>
</html>`;
  }

  /**
   * @description 判断资源路径是否需要跳过重写
   */
  private shouldSkipResourceRewrite(resource: string): boolean {
    return (
      !resource ||
      resource.startsWith('http://') ||
      resource.startsWith('https://') ||
      resource.startsWith('data:') ||
      resource.startsWith('blob:') ||
      resource.startsWith('vscode-resource:') ||
      resource.startsWith('vscode-webview-resource:') ||
      resource.startsWith('#') ||
      resource.startsWith('mailto:') ||
      resource.startsWith('tel:')
    );
  }
}
